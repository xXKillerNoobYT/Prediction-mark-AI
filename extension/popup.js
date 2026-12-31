'use strict';

if (globalThis.chrome?.storage) {
  let state = {};
  let companion = null;
  let companionReachability = 'checking';
  let companionCheckedAt = null;
  const companionStartupMessages={HOST_NOT_INSTALLED:'Install the reviewed companion launcher.',HOST_PERMISSION_REQUIRED:'The companion launcher permission is required.',
    HOST_ORIGIN_REJECTED:'The launcher does not match this extension.',HOST_PROTOCOL_REJECTED:'The launcher request was rejected.',HOST_CONFIG_UNVERIFIED:'The launcher configuration is unverified.',
    SOURCE_MISMATCH:'The installed app source changed. Update the launcher installation.',NODE_MISMATCH:'The configured Node runtime changed.',WINDOWS_USER_MISMATCH:'The launcher belongs to another Windows profile.',
    PORT_OWNER_UNVERIFIED:'Windows could not verify the companion listener. Start Observer checks it again.',MULTIPLE_COMPANIONS:'Multiple companion processes need reconciliation.',STARTUP_BUSY:'Companion startup is in progress.',
    STARTUP_TIMEOUT:'Companion startup was not confirmed.',STARTUP_BUDGET_EXHAUSTED:'Automatic startup retries are exhausted. Use Retry companion startup in Settings.',
    MAINTENANCE_HOLD:'Companion startup is held for maintenance.',HOST_DISCONNECTED:'The companion launcher disconnected.',HOST_RESPONSE_UNVERIFIED:'The launcher response is unverified.',
    HOST_STATE_UNAVAILABLE:'Companion startup state is unavailable.',HOST_TRANSPORT_UNAVAILABLE:'The companion launcher is unavailable.',COMPANION_READY:'The companion launcher is ready.',
    HOST_REQUEST_EXPIRED:'The launcher request expired.',HOST_UNAVAILABLE:'The native launcher could not verify readiness.',COMPANION_IDENTITY_UNVERIFIED:'The companion identity is unverified.',
    NEW_COMPANION_NOT_STOPPED:'The new companion did not start in its required stopped state.',STARTUP_FAILED:'The companion process did not start.',
    LAUNCH_RECONCILIATION_REQUIRED:'A prior launch has not been verified. Reconcile the companion before retrying.'};
  function companionStartupView(){const value=state.companionStartup;return value&&['unavailable','starting','blocked','ready_preserved','ready_started'].includes(value.state)
    &&Object.hasOwn(companionStartupMessages,value.code)?value:null;}
  function companionStartupMessage(){const value=companionStartupView();return value&&!['ready_preserved','ready_started'].includes(value.state)
    ?`Companion ${value.state} · ${value.code}. ${companionStartupMessages[value.code]}`:null;}
  function companionRetryAvailable(){const value=companionStartupView();return value?.state==='blocked'||value?.state==='unavailable';}
  let companionRetrying=false;
  async function retryCompanionStartup(){
    if(companionRetrying||!companionRetryAvailable())return;
    companionRetrying=true;
    const generation=workflowGeneration;
    autoConfirmation=null;setText('workflowControlResult','Checking the companion launcher. This does not start Jev or Auto.');
    render();
    try{
      try{const value=await chrome.runtime.sendMessage({type:'COMPANION_ENSURE',retry:true});if(value)state.companionStartup=value;}
      catch{state.companionStartup={state:'blocked',code:'HOST_TRANSPORT_UNAVAILABLE'};}
      await refreshCompanion();
      if(generation===workflowGeneration)setText('workflowControlResult',companionStartupMessage()||
        (companionStartupView()?.code==='COMPANION_READY'?'Companion launcher verified. Press Start again when ready.':'Companion launcher readiness was not verified.'));
    }finally{companionRetrying=false;render();}
  }
  let shadowStatus=null,shadowCheckedAt=-Infinity,shadowBusy=false;
  let researchStatus=null,researchCheckedAt=-Infinity,researchBusy=false,researchFreezeBusy=false;
  let researchBudgetCache=null,researchBudgetKey=null,researchBudgetHistoryAt=-Infinity,researchTableKey=null;
  let refreshing = false;
  let activating = false;
  let exporting = false;
  let activationGeneration = 0;
  let lastCommandId = 0;
  let providerStatus = null;
  let providerReachable = false;
  let providerCheckedAt = -Infinity;
  const providerFailureLabels={provider_authentication_required:'Provider authentication needs review',provider_payment_required:'Provider payment or budget needs review',
    provider_access_denied:'Provider access was denied',provider_request_rejected:'Provider rejected the request',provider_rate_limited:'Provider rate limit',
    provider_server_unavailable:'Provider temporarily unavailable',provider_network_unavailable:'Provider connection unavailable',provider_timeout:'Provider request timed out',
    provider_response_invalid:'Provider response could not be verified',archive_append_failed:'Forecast archive write failed',forecast_processing_failed:'Forecast processing failed'};
  function providerFailureView(){
    if(!providerStatus?.lastError||providerStatus.running!==true)return null;
    const value=providerStatus.lastError,known=Object.hasOwn(providerFailureLabels,value.code),manual=value.recovery==='manual';
    const valid=known&&['manual','retry','cooldown'].includes(value.recovery)&&Number.isSafeInteger(value.consecutiveFailures)&&value.consecutiveFailures>0
      &&Number.isFinite(Date.parse(value.at))&&Number.isFinite(Date.parse(value.firstAt))
      &&(manual?value.retryAt===null:Number.isFinite(Date.parse(value.retryAt)));
    if(!valid)return {manual:false,title:'Provider failure unverified',detail:'Provider failure details are unverified. Refresh the companion status.'};
    const title=`${providerStatus.requestInFlight===true?'Retrying':manual?'Needs attention':'Waiting'} · ${value.code}`;
    return {manual,title,detail:`${providerFailureLabels[value.code]} · ${value.code}. Last failure ${new Date(value.at).toISOString()} · ${value.consecutiveFailures} consecutive.`
      +(manual?' Requests are held. Review the cause, then explicitly retry Jev.':` Retry no earlier than ${new Date(value.retryAt).toISOString()}, while this run and fresh inputs remain valid.`)};
  }
  let entryStatus = null,entryStatusRead = null;
  let entryGeneration=0,entryChange=null,entryAuthority=null;
  let providerGeneration = 0;
  let providerReadSequence=0,acceptedProviderRead=0;
  let panelBusy = false;
  let providerBusy = false;
  let lastProviderRoundKey = null;
  let captureStatus = '';
  let observationAction = null;
  let observationError = '';
  let observationActionId = 0;
  let jevControlError = '';
  let pendingJevAction = null;
  let activationTask = null;
  let activationTaskGeneration = null;
  let observationStopGeneration = 0;
  let stateLoaded = false;
  let dependencyStopping = false;
  let stopRequested = false;
  let stopUnconfirmed = false;
  let workflowStopUnconfirmed = false;
  const providerOff=value=>value?.running===false&&value.requestInFlight===false
    &&value.analysisResumePending===false&&value.forecastRefreshPending===false;
  let panelBridgeWarning = '';
  let keyBusy = false;
  let privateSnapshot=null,privateSnapshotContext=null,executionBook=null,ownPoolBusy=false,privateStatus={kind:'OFF',reason:'Select a proposal to arm Live Sync'},selectedIntent=null,privateRead=null,privateMutation=null,privateUiGeneration=0,privateSequence=0;
  let manualStatus={kind:'IDLE'};
  let receiptBookReadAt=null;
  let lastOwnPoolBudget=null,ownPoolSaveResult='',shownOwnPoolCap=null,unverifiedBudgetCap=null;
  let workingBudgetBook=null,budgetReadGeneration=0,budgetReadPending=false,budgetRetryAt=Infinity,budgetBookReadAt=null;
  function verifiedBudget(budget){
    return budget?.kind==='user-declared'&&budget.declaredCapCents>0
      &&[budget.declaredCapCents,budget.reservedCents,budget.debitedCents,budget.availableDeclaredCents].every(cents=>Number.isSafeInteger(cents)&&cents>=0)
      &&budget.availableDeclaredCents===Math.max(0,budget.declaredCapCents-budget.reservedCents-budget.debitedCents);
  }
  function acceptBudgetBook(book){
    const last=lastOwnPoolBudget;
    if(last?.ledgerId&&book?.ledgerId===last.ledgerId&&Number.isSafeInteger(book.revision)
      &&Number.isSafeInteger(last.revision)&&book.revision<last.revision){
      budgetRetryAt=Date.now()+5000;
      return false;
    }
    if(book?.budget&&!verifiedBudget(book.budget))book={scope:'app-owned-entry',state:'blocked',reason:'own_ledger_unavailable'};
    workingBudgetBook=book;
    budgetBookReadAt=Date.now();
    if(book?.budget?.kind==='user-declared')lastOwnPoolBudget={budget:book.budget,ledgerId:book.ledgerId,revision:book.revision};
    budgetRetryAt=!book||book.reason==='own_ledger_unavailable'?Date.now()+5000:Infinity;
    if(unverifiedBudgetCap!==null&&book?.budget?.kind==='user-declared'){
      ownPoolSaveResult=book.budget.declaredCapCents===unverifiedBudgetCap?'Working budget verified.':'Saved cap verified. Your requested change was not confirmed.';
      unverifiedBudgetCap=null;
    }
    return true;
  }
  function acceptExecutionBook(book){
    if(book?.ledgerId&&book.ledgerId===executionBook?.ledgerId&&Number.isSafeInteger(book.revision)
      &&Number.isSafeInteger(executionBook.revision)&&book.revision<executionBook.revision)return;
    executionBook=book;
    if(book?.budget?.kind==='user-declared'){budgetReadGeneration++;acceptBudgetBook(book);}
    // A timestamp that was in the future when the book arrived never becomes historical evidence.
    receiptBookReadAt=book?.receiptEvidence?Date.now():null;
  }
  let manualUiView=null,manualUiSequence=0,manualUiReport=null,manualUiAttempted=0,manualUiPublishing=false;
  let retainedPosition=null;
  let entryRatingDisplay=null;
  const entryRatingDisplayMs=60000;
  let executionAttempt=null,executionSafetyReported=null;
  let lastBuyCheck=null;
  const displayedBuys=new Map();
  const unconfirmedReceiptText=new Map([
    ['review_quantity_error','Robinhood reported a quantity error.'],
    ['review_still_visible','Review remained visible after the click. No broker acknowledgment was verified.'],
    ['review_gone','Original review disappeared before a receipt could be verified.'],
    ['receipt_id_unverified','Original review showed no verified new order ID.'],
    ['receipt_fields_unverified','The receipt details could not be verified.']
  ]);
  const completionDiagnosticText=new Map([
    ['completion_recorded','Robinhood showed a completed purchase. The app saved the details but could not confirm Done. The order reference is pending. Costs stay reserved. Do not repeat this order.'],
    ['completion_dismissed','Robinhood showed a completed purchase. The app saved the details and dismissed Done. The order reference is pending. Costs stay reserved. Do not repeat this order.']
  ]);
  function unconfirmedReceiptMessage(code){
    const text=unconfirmedReceiptText.get(code);
    return text?text+' Submission is unconfirmed. Do not submit again. Check the order in Robinhood.':undefined;
  }
  const isOwnSubmissionUnknown=order=>order?.kind==='UNKNOWN'&&order.reason==='own_submission_unresolved';
  let automaticStatus={state:'unknown',reason:'status_not_checked',canArm:false},automaticCheckedAt=-Infinity;
  let workflowStatus={state:'unknown',mode:null,cycleLimit:null,remainingCycles:null,reason:'status_not_checked'},workflowCheckedAt=-Infinity,workflowBusy=false,startingMode=null,workflowReadBusy=false,workflowGeneration=0,autoConfirmation=null,countdownSaving=false;
  const workflowStartReceiptKey='panelWorkflowStartReceipt';
  let ownedWorkflowStartId=null;
  function workflowStartBlocked(){
    const receipt=state[workflowStartReceiptKey];
    return !!receipt&&(receipt.id!==ownedWorkflowStartId||receipt.stopId!==undefined);
  }
  const workflowStartUnconfirmedText='Start outcome unconfirmed. Use Stop to verify the run before trying again.';
  const isPanel = document.body.dataset?.surface === 'panel';
  const isSettings = document.body.dataset?.surface === 'settings';
  const dirtyInputs = new Set();
  const byId = id => document.getElementById(id);
  const on = (id, event, handler) => byId(id)?.addEventListener(event, handler);
  const EV_INPUTS=['manualSessionRating','autoSessionRating'];
  const LIMIT_INPUTS=['autoSessionBudget','autoRunLoss','autoSessionContracts','autoMaxPrice',...EV_INPUTS,'autoRunningCost'];
  let limitsSaving=false;
  const storageError=error=>String(error?.message||'storage unavailable').slice(0,120);
  const cancelCapture = () => {void chrome.runtime.sendMessage({type:'cancelCapture'}).catch(()=>{});};
  function acceptProviderStatus(value) {
    if(value?.safety?.state==='paused'&&value.safety.incidentId&&value.safety.incidentId!==providerStatus?.safety?.incidentId){
      privateUiGeneration++;privateStatus={kind:'PAUSED',reason:'safety_incident'};
      if(!['UNKNOWN','SUBMITTING','AWAITING_RECEIPT','PENDING','PARTIALLY_FILLED'].includes(manualStatus.kind))manualStatus={kind:'PAUSED',reason:'safety_incident'};
      const pause=value.manualRatingsPause;
      const executionIncident=pause?.ratingsIncidentId===value.safety.incidentId
        &&Array.isArray(value.safety.reasons)&&value.safety.reasons.includes('execution_uncertain');
      if(globalThis.Proposals)void privateRequest('PAUSE',undefined,executionIncident
        ?{origin:'execution_incident',pausedRoundKey:pause.roundKey,pausedDeadline:pause.deadline}:{});
    }
    if(value?.analysisSession?.phase==='completed'&&providerStatus?.analysisSession?.phase!=='completed'&&globalThis.Proposals){
      privateUiGeneration++;privateStatus={kind:'PAUSED',reason:'analysis_session_complete'};void privateRequest('PAUSE');
    }
    if(providerStatus?.settings?.intervalSeconds!==value?.settings?.intervalSeconds)clearIntervalReceipt();
    providerStatus=value;providerReachable=true;providerCheckedAt=Date.now();
    if(stopUnconfirmed&&providerOff(value)){stopUnconfirmed=false;jevControlError='';}
  }
  async function reconcileDependency() {
    if (!stateLoaded || dependencyStopping || state.enabled===true || !providerStatus?.running || pendingJevAction) return;
    dependencyStopping=true;
    try {await providerControl('stop','collector_dependency');} finally {dependencyStopping=false;}
  }
  function commandId() {
    lastCommandId = Math.max(Date.now(), lastCommandId, state.collectorCommandId || 0) + 1;
    return lastCommandId;
  }

  function setText(id, value) { const element = byId(id); if (element) element.textContent = value; }
  function renderShadow(){
    if(!byId('shadowStatus'))return;
    const fresh=shadowStatus?.version===1&&shadowStatus.mode==='shadow'
      &&['recording','completed','waiting','closed'].includes(shadowStatus.status)
      &&Date.now()>=shadowCheckedAt&&Date.now()-shadowCheckedAt<15000;
    const s=fresh?shadowStatus:null,p=s?.policy,m=s?.metrics;
    const money=value=>Number.isFinite(value)?`${value<0?'-':''}$${(Math.abs(value)/100).toFixed(2)}`:'Unknown';
    const simulations=byId('simulatedIntervals'),rows=s?.simulatedIntervals;
    if(simulations){
      const elapsed=seconds=>Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
      if(!Array.isArray(rows))simulations.textContent='Simulation unavailable.';
      else if(!rows.length)simulations.textContent='No matching simulated fills in completed markets.';
      else simulations.replaceChildren(...rows.map(row=>{
        const line=document.createElement('p'),start=row.index*30;
        line.className='detail-copy';
        line.textContent=elapsed(start)+' – '+elapsed(start+30)+' · '+row.wins+' wins · '+row.losses+' losses · '
          +row.unknown+' unknown · simulated net '+money(row.netCents);
        return line;
      }));
    }
    const count=value=>Number.isSafeInteger(value)&&value>=0?String(value):'Unknown';
    const cents=value=>Number.isFinite(value)&&value>=0?`${value}¢`:'Unknown';
    setText('shadowStatus',!s?'Shadow status unavailable · no result claim':s.status==='waiting'
      ?'Shadow waiting for a running analysis session · no recorded result yet':s.status==='completed'
      ?'Shadow session completed · simulated results only':s.status==='closed'
      ?'Shadow record closed · historical simulation only':'Shadow research recording · no real orders');
    setText('shadowPolicy',p?`${typeof p.label==='string'?p.label.slice(0,160):'Reference shadow policy'} · ${count(p.quantity)} contract · minimum rating ${count(p.minRating)}/10. This is a declared simulation policy, not verified live eligibility.`:'Reference policy not verified.');
    setText('shadowCosts',p?`Assumed entry/exit fees ${cents(p.entryFeeCents)} / ${cents(p.exitFeeCents)}; running cost per 15-minute window ${cents(p.runningCostPerRoundCents)}; settlement fee ${cents(p.settlementFeeCents)}. Skipped windows still incur running cost.`:'Fee and running-cost assumptions unknown.');
    setText('shadowNet',`Simulated net after all costs: ${money(m?.netAfterAllCostsCents)}. Gross P/L: ${money(m?.grossPnlCents)}; fees: ${money(m?.feesCents)}; running costs: ${money(m?.runningCostCents)}.`);
    setText('shadowResults',`Settlement wins/losses: ${count(m?.settlementWins)} / ${count(m?.settlementLosses)}. Simulated profitable rounds: ${count(m?.profitableRounds)}. Unknown rounds: ${count(m?.unknownRounds)}.`);
    const coverage=s?.coverageComplete===true?'Observed coverage complete for these windows':s?.coverageComplete===false?'Coverage incomplete or not yet established':'Coverage unknown';
    const accounting=s?.tenRoundComplete===true&&s?.coverageComplete===true&&m?.completedRounds===10&&Number.isFinite(m?.netAfterAllCostsCents)
      ?'Ten-window simulation accounting complete':'Ten-window simulation accounting not complete';
    setText('shadowCoverage',`Completed windows in the ten-consecutive-window comparison: ${count(m?.completedRounds)} / 10. ${coverage}. ${accounting}. Missing costs, fills or settlement evidence prevent a verified all-expense result.`);
  }
  async function refreshShadow(){
    if(!byId('shadowStatus')||shadowBusy||document.visibilityState!=='visible'||Date.now()>=shadowCheckedAt&&Date.now()-shadowCheckedAt<5000)return;
    shadowBusy=true;
    try{
      const response=await fetch('http://127.0.0.1:8765/shadow',{method:'GET',cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
      if(!response.ok)throw Error('unavailable');
      const value=await response.json();
      shadowStatus=value?.version===1&&value.mode==='shadow'?value:null;
      if(value?.research!==undefined)acceptResearch(value.research);else await refreshResearch();
    }catch{shadowStatus=null;researchStatus=null;researchCheckedAt=Date.now();}
    finally{shadowCheckedAt=Date.now();shadowBusy=false;renderShadow();renderResearch();}
  }
  const researchMoney=value=>Number.isFinite(value)&&Math.abs(value)<=1e12?`${value<0?'-':''}$${(Math.abs(value)/100).toFixed(2)}`:'Unknown';
  const researchCount=value=>Number.isSafeInteger(value)&&value>=0&&value<=1e9?String(value):'Unknown';
  const researchCents=value=>Number.isFinite(value)&&Math.abs(value)<=1e9?`${Number(value.toFixed(4))}¢`:'Unknown';
  function researchPreferences(value=state.researchPreferences){
    const number=x=>Number.isFinite(x)&&x>=0&&x<=100?x:null;
    return {feeMode:['unknown','non_gold_kalshi','gold_kalshi','declared'].includes(value?.feeMode)?value.feeMode:'unknown',
      openingFeeCents:number(value?.openingFeeCents),closingFeeCents:number(value?.closingFeeCents),settlementFeeCents:number(value?.settlementFeeCents),
      side:['YES','NO'].includes(value?.side)?value.side:'YES',targetPriceCents:number(value?.targetPriceCents),stopPriceCents:number(value?.stopPriceCents)};
  }
  function researchFeeScenario(preferences){
    if(preferences.feeMode==='unknown')return null;
    const fees={settlementFeeCentsPerContract:preferences.settlementFeeCents};
    if(preferences.feeMode==='declared')Object.assign(fees,{openingFeeCentsPerContract:preferences.openingFeeCents,closingFeeCentsPerContract:preferences.closingFeeCents});
    else fees.schedule={tier:preferences.feeMode==='gold_kalshi'?'gold':'non_gold',venue:'kalshi'};
    return fees;
  }
  function researchFresh(){
    const age=Date.now()-Date.parse(researchStatus?.asOf);
    return researchStatus?.schemaVersion==='research-panel/v1'&&researchStatus.status==='ready'
      &&Number.isFinite(age)&&age>=0&&age<15000&&Date.now()>=researchCheckedAt&&Date.now()-researchCheckedAt<15000;
  }
  function acceptResearch(value){
    researchStatus=value?.schemaVersion==='research-panel/v1'&&['ready','unavailable'].includes(value.status)?value:null;
    researchCheckedAt=Date.now();
  }
  async function refreshResearch(){
    if(!byId('researchStatus')||researchBusy||Date.now()>=researchCheckedAt&&Date.now()-researchCheckedAt<5000)return;
    researchBusy=true;
    try{const response=await fetch('http://127.0.0.1:8765/research',{method:'GET',cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
      if(!response.ok)throw Error();acceptResearch(await response.json());
    }catch{researchStatus=null;researchCheckedAt=Date.now();}
    finally{researchBusy=false;renderResearch();}
  }
  function researchEvaluation(){
    const value=researchFresh()?researchStatus.evaluation:null;
    return value?.schemaVersion==='research-evaluation/v1'&&value.mode==='shadow-research'&&value.profitabilityVerified===false
      &&['recording','completed','closed'].includes(value.basis?.sourceStatus)?value:null;
  }
  function researchBudgetResult(evaluation,fees){
    if(evaluation?.coverage?.tenAllInCycleComplete!==true||!evaluation.budgetHistory||!fees||!globalThis.ResearchReview)return null;
    const h=evaluation.budgetHistory,at=Date.parse(h.asOf);
    if(!Number.isFinite(at)||at>Date.now()||!Array.isArray(h.cycles)||h.cycles.length>100)return null;
    // History and explicit public fee assumptions only; no native/account data.
    const key=JSON.stringify({schemaVersion:h.schemaVersion,sourceMode:h.sourceMode,minimumCycles:h.minimumCycles,
      actualExecutionVerified:h.actualExecutionVerified,feeScenario:fees,cycles:h.cycles});
    if(key===researchBudgetKey&&researchBudgetCache&&at>=researchBudgetHistoryAt)return researchBudgetCache;
    try{const result=ResearchReview.budgetComparison({history:h,feeScenario:fees},Date.now());
      researchBudgetKey=key;researchBudgetCache=result;researchBudgetHistoryAt=at;return result;
    }catch{researchBudgetKey=null;researchBudgetCache=null;researchBudgetHistoryAt=-Infinity;return null;}
  }
  function renderResearchBudget(result,available){
    const valid=available&&result?.status==='conditional_replay'&&result.profitabilityVerified===false
      &&Array.isArray(result.perRoundBudgets)&&result.perRoundBudgets.length===100;
    setText('researchBudgetStatus',valid?'Conditional per-round entry-stake replay at the selected fees. The starting pool is separate. Larger fills, prices and payout timing are not verified.'
      :'Unavailable: ten complete consecutive cycles and an explicit quantity-aware fee scenario are required. Eight cycles are a functional test only.');
    setText('researchBudgetMinimum',valid&&Number.isFinite(result.minimumPerRoundBudgetCoverJevCents)
      ?`Lowest tested per-round entry budget covering planned Jev expense: ${researchMoney(result.minimumPerRoundBudgetCoverJevCents)}. Conditional starting pool ${researchMoney(result.minimumPerRoundStartingPoolCoverJevCents)}; without reusing earlier credits ${researchMoney(result.minimumPerRoundNoCreditReusePoolCoverJevCents)}. Cash timing is unverified. This is not a safe bankroll.`
      :valid?'No tested per-round level covers the planned Jev expense with positive trading profit.':'Minimum per-round stake and starting pool unknown. Live order limits are separate.');
    const table=byId('researchBudgetRows');if(!table?.replaceChildren)return;
    const key=valid?JSON.stringify(result.perRoundBudgets):'unavailable';if(key===researchTableKey)return;researchTableKey=key;
    table.replaceChildren();
    for(let i=0;i<100;i++){
      const row=valid?result.perRoundBudgets[i]:null,verified=row?.budgetCents===(i+1)*100&&row.status==='conditional_replay';
      const range=row?.quantityRange,knownRange=Number.isSafeInteger(range?.minimum)&&range.minimum>=0
        &&Number.isSafeInteger(range.maximum)&&range.maximum>=range.minimum&&range.maximum<=1000000;
      const contracts=knownRange?(range.minimum===range.maximum?researchCount(range.minimum):`${range.minimum}–${range.maximum}`):'—';
      const tr=document.createElement('tr');
      for(const value of [researchMoney((i+1)*100),verified?contracts:'—',
        verified?researchMoney(row.netTradingPnlCents):'Unknown',verified?researchMoney(row.netAfterJevCents):'Unknown',
        verified?researchMoney(row.minimumStartingTradingCapitalCents):'Unknown',verified?researchMoney(row.noCreditReuseCapitalCents):'Unknown']){
        const td=document.createElement('td');td.textContent=value;tr.appendChild(td);
      }table.appendChild(tr);
    }
  }
  function researchBillingText(billing){
    const unavailable='Provider billing comparison unavailable. Planned development expense is separate from an actual provider bill.';
    if(billing?.schemaVersion!=='key-cost-study/v1')return unavailable;
    const unknown='Current run cost: Unknown. Planned development expense is separate from an actual provider bill.';
    if(billing.state==='invalidated')return `Previous cost study invalidated${billing.reason==='key_changed'?' after a key change':''}. ${unknown}`;
    const progress={idle:'Provider cost study has not started',capturing_start:'Provider billing baseline pending',
      recording:billing.reason==='baseline_unavailable'?'Provider cost study recording; baseline unavailable':'Provider cost study recording',
      capturing_end:'Provider billing end comparison pending'};
    if(progress[billing.state])return `${progress[billing.state]}; billing evidence is incomplete. ${unknown}`;
    if(billing.state!=='completed')return unavailable;
    if(billing.chargesMayBePending!==false||billing.reason==='charges_may_be_pending')return `Cost study completed with incomplete billing; charges may be pending. ${unknown}`;
    const amount=value=>Number.isFinite(value)&&value>=0&&value<1e6;
    let missing=null;
    if(billing.start?.status!=='known'||!amount(billing.start.usageDollars))missing='baseline unavailable';
    else if(billing.end?.status!=='known'||!amount(billing.end.usageDollars))missing='end usage unavailable';
    else if(!Number.isSafeInteger(billing.requestDelta)||billing.requestDelta<0)missing='request totals unavailable';
    else if(!amount(billing.reportedCostDeltaDollars))missing='provider cost totals unavailable';
    else if(billing.keyUsageDeltaObserved!==true||!amount(billing.keyUsageDeltaDollars)
      ||Math.abs(billing.end.usageDollars-billing.start.usageDollars-billing.keyUsageDeltaDollars)>=.000001)missing='whole-key usage change unverified';
    if(missing)return `Cost study completed with incomplete billing; ${missing}. ${unknown}`;
    const dollars=value=>'$'+value.toFixed(6);
    const reconciled=billing.reconciled===true&&Math.abs(billing.keyUsageDeltaDollars-billing.reportedCostDeltaDollars)<.000001;
    return `Completed cost-study observations. Provider-reported development spend: ${dollars(billing.reportedCostDeltaDollars)}; requests ${researchCount(billing.requestDelta)}. Whole-key usage change ${dollars(billing.keyUsageDeltaDollars)} (observed). Start ${dollars(billing.start.usageDollars)}; end ${dollars(billing.end.usageDollars)}. ${reconciled?'Reported spend matches the observed whole-key change; attribution remains unverified.':'Reported spend and whole-key change are not reconciled.'} Key-wide usage is unattributed and can include other calls. Billing is not verified.`;
  }
  function renderResearch(){
    if(!byId('researchStatus'))return;
    const current=researchFresh(),evaluation=researchEvaluation(),performance=evaluation?.performance,coverage=evaluation?.coverage;
    setText('researchStatus',!current?'Research unavailable or stale · no current result claim':!evaluation?'Research ready · complete evaluation history unavailable'
      :coverage?.tenTradingCycleComplete===true?'Ten-cycle trading-fee accounting complete · simulation only':'Research sample incomplete · simulation only');
    setText('researchTradingNet',`Trading profit after fees: ${researchMoney(performance?.trading?.netCents)}`);
    setText('researchJevExpense',`Jev development expense (planned): ${researchMoney(performance?.jev?.planningExpenseCents)}`);
    setText('researchAllInNet',`Combined result after planned Jev: ${researchMoney(performance?.allIn?.netCents)}`);
    const preferences=researchPreferences(),fees=researchFeeScenario(preferences);
    for(const [id,value]of [['researchScenarioSide',preferences.side],['researchFeeMode',preferences.feeMode],['researchOpenFee',preferences.openingFeeCents??''],
      ['researchCloseFee',preferences.closingFeeCents??''],['researchSettlementFee',preferences.settlementFeeCents??''],['researchTarget',preferences.targetPriceCents??''],['researchStop',preferences.stopPriceCents??'']])hydrate(id,value);
    for(const id of ['researchOpenFee','researchCloseFee'])if(byId(id))byId(id).disabled=preferences.feeMode!=='declared';
    let plan=null;
    if(current&&globalThis.ResearchReview&&providerReachable&&Date.now()>=providerCheckedAt&&Date.now()-providerCheckedAt<3000){
      const cost=providerStatus?.runningCostEstimate,start=state.observation?.window?.start,
        value=Number.isFinite(cost?.value)&&cost.value>=0&&['assumed','calculated'].includes(cost.status)
          &&cost.roundStart===start&&Date.parse(cost.asOf)>=Date.parse(start)&&Date.parse(cost.asOf)<=Date.now()?cost.value:null;
      try{plan=ResearchReview.buildReview({observation:state.observation,spot:state.spot,forecast:providerStatus?.lastForecast,
        decisionMath:providerStatus?.decisionMath,proposals:actionProposals(),privateFacts:privateSnapshot,
        assumptions:{fees:fees||{},jevExpenseCents:value,sides:{[preferences.side]:{targetPriceCents:preferences.targetPriceCents,stopPriceCents:preferences.stopPriceCents}}}},Date.now());
        if(plan.status!=='ready_for_review')plan=null;
      }catch{plan=null;}
    }
    const side=plan?.sides?.[preferences.side];
    const feeLabel={verified_native_review:'verified current Robinhood review',official_schedule_explicit_tier_and_venue:'chosen tier/venue schedule',declared_per_contract_assumption:'declared assumption',unknown:'unknown'};
    setText('researchEntryPlan',side?`${preferences.side}: proposed bid ${researchCents(side.entryPriceCents)} × ${researchCount(side.quantity)}. Entry cash ${researchMoney(side.risk?.minimumEntryCapitalCents)}. Fee basis: ${feeLabel[side.holdToSettlement?.entryFee?.source]||'unknown'}. Conditional hold-to-settlement trading value ${researchMoney(side.holdToSettlement?.netTradingPnlCents)}.`:'Current entry plan unavailable. Fresh paired prices and the current Jev forecast are required.');
    setText('researchExitPlan',side?`Current bid close comparison ${researchCents(side.currentClose?.priceCents)}; trading result ${researchMoney(side.currentClose?.netTradingPnlCents)}. Proposed target ${researchCents(side.executedTarget?.priceCents)} (${researchMoney(side.executedTarget?.netTradingPnlCents)}); stop ${researchCents(side.executedStop?.priceCents)} (${researchMoney(side.executedStop?.netTradingPnlCents)}). Neither exit executing leaves settlement exposure. Fill and path probabilities are unknown.`:'Future exit execution and settlement economics unknown.');
    setText('researchRisk',side?`Planned stop loss ${researchMoney(side.risk?.plannedStopLossCents)}. Maximum settlement loss ${researchMoney(side.risk?.maximumSettlementLossCents)}; configured-path loss ${researchMoney(side.risk?.maximumConfiguredPlanLossCents)}. Exit-fee reserve ${researchMoney(side.risk?.exitFeeReserveCents)}. Loss bounds depend on the stated fees; stops are not guaranteed.`:'Planned loss, maximum loss and exit-fee reserve unknown.');
    setText('researchInvalidation',plan?`Plan expires ${plan.expiresAt}. A changed contract, price, forecast, fee basis or stale source invalidates it. The horizon ends at ${plan.binding?.window?.end}.`:'Entry horizon and invalidation await current evidence.');
    const fact=plan?.challenge?.items?.find(row=>row.code==='time_and_swing')?.fact;
    setText('researchChallenge',plan?`Deterministic opposing case: the other side can win; a cheap bid can fill after the outlook worsens or never fill. BTC context differs from the settlement average. ${fact?`Time remaining ${researchCount(Number.isFinite(fact.secondsToCutoff)?Math.floor(fact.secondsToCutoff):null)}s; movement coverage ${researchCount(Number.isFinite(fact.coveredSeconds)?Math.floor(fact.coveredSeconds):null)}s.`:'Measured swing coverage unknown.'} WAIT remains an option. This is a factual stress review, not another independent model opinion.`:'Opposing-case and movement review unavailable. WAIT remains an option.');
    const counts=performance?.counts,trading=performance?.trading;
    setText('researchMetrics',`Cycles ${researchCount(coverage?.calendarCycles)}; completed hypothetical trades ${researchCount(counts?.completedTrades)}; losing trades ${researchCount(trading?.losingTrades)}; unfilled ${researchCount(counts?.unfilledCycles)}; skipped ${researchCount(counts?.skippedCycles)}; unknown ${researchCount(counts?.unknownTradingCycles)}. Missing cycles ${researchCount(counts?.missingCycles)}; rejected data ${researchCount(evaluation?.rejected?.rounds)}. Drawdown ${researchMoney(trading?.maxDrawdownCents)}; profit standard deviation ${researchMoney(trading?.profitStdDevCentsPerCycle)} per cycle.`);
    const excursions=Array.isArray(evaluation?.excursions)?evaluation.excursions.slice(0,128):[],adverse=excursions.map(row=>row?.maximumAdverseCents).filter(Number.isFinite),favorable=excursions.map(row=>row?.maximumFavorableCents).filter(Number.isFinite);
    setText('researchExcursions',`Observed bid excursion bounds: adverse ${researchCents(adverse.length?Math.max(...adverse):null)}, favorable ${researchCents(favorable.length?Math.max(...favorable):null)}. Sampled bounds are not continuous coverage or verified fills.`);
    setText('researchBenchmarks',`Same-original-entry hold comparison ${researchMoney(evaluation?.comparators?.holdSameOriginalEntry?.netCents)}; no-trade with the same planned Jev expense ${researchMoney(evaluation?.comparators?.noTradeSameJevCost?.netCents)}. These comparison totals include planned development expense; neither proves incremental Jev skill.`);
    const retention=current?researchStatus.markRetention:null;
    setText('researchMarkRetention',`Retained public marks ${researchCount(retention?.count)} / ${researchCount(retention?.limit)}; trimmed ${researchCount(retention?.trimmed)}. Continuous market coverage is not established by a retained mark count.`);
    const study=current?researchStatus.study:null,manifest=study?.record?.manifest,protocolChanged=study?.status==='protocol_changed',
      studyCoverage=protocolChanged?null:study?.evaluation?.coverage;
    const studyLabels={not_frozen:'No frozen study',waiting:'Frozen study waiting for the next quarter',collecting:'Frozen study collecting evidence',completed:'Declared study clock completed',
      protocol_changed:study?.reason==='frozen_protocol_does_not_match_current_runtime'?'Frozen study no longer matches current runtime or cost assumptions':'Frozen study protocol changed',unavailable:'Study unavailable'};
    setText('researchStudyStatus',`${studyLabels[study?.status]||'Study status unknown'}.${typeof manifest?.evaluationStart==='string'&&typeof manifest?.evaluationEnd==='string'?` Window ${manifest.evaluationStart.slice(0,40)} to ${manifest.evaluationEnd.slice(0,40)}.`:''} ${protocolChanged?'Original protocol retained; evaluation unavailable.':studyCoverage?.tenTradingCycleComplete===true?'Ten complete trading-fee cycles recorded.':'Complete ten-cycle evidence is not established.'} Calibration and profitability remain unverified.`);
    if(byId('researchFreezeStudy'))byId('researchFreezeStudy').disabled=researchFreezeBusy||!current;
    const billing=providerReachable&&Date.now()>=providerCheckedAt&&Date.now()-providerCheckedAt<3000?providerStatus?.costStudy:null;
    setText('researchBillingStudy',researchBillingText(billing));
    renderResearchBudget(researchBudgetResult(evaluation,fees),current);
  }
  async function applyResearchScenario(){
    const number=id=>{const text=String(byId(id)?.value??'').trim();if(!text)return null;const value=Number(text);if(!Number.isFinite(value)||value<0||value>100)throw Error();return value;};
    try{const draft={feeMode:byId('researchFeeMode')?.value,side:byId('researchScenarioSide')?.value,
      openingFeeCents:number('researchOpenFee'),closingFeeCents:number('researchCloseFee'),settlementFeeCents:number('researchSettlementFee'),
      targetPriceCents:number('researchTarget'),stopPriceCents:number('researchStop')};
      const preferences=researchPreferences(draft);
      await chrome.storage.local.set({researchPreferences:preferences});
      for(const id of ['researchFeeMode','researchScenarioSide','researchOpenFee','researchCloseFee','researchSettlementFee','researchTarget','researchStop'])dirtyInputs.delete(id);
      setText('researchScenarioStatus','Research scenario applied. Unknown values remain unknown.');renderResearch();
    }catch{setText('researchScenarioStatus','Use a blank value or a number from 0 to 100 cents.');}
  }
  async function freezeResearchStudy(){
    if(researchFreezeBusy||!researchFresh())return;researchFreezeBusy=true;renderResearch();
    setText('researchStudyResult','Freezing the next ten-cycle comparison…');
    try{const response=await fetch('http://127.0.0.1:8765/research/study',{method:'POST',cache:'no-store',credentials:'omit',redirect:'error',
      headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify({action:'freeze'}),signal:AbortSignal.timeout(3000)});
      if(!response.ok)throw Error();const value=await response.json();if(!['frozen','already_frozen'].includes(value.status)||value.research?.schemaVersion!=='research-panel/v1')throw Error();
      acceptResearch(value.research);setText('researchStudyResult',value.status==='already_frozen'?'The existing study remains frozen.':'Study frozen for the next ten quarter-hour cycles. Jev and trading were not started.');
    }catch{researchStatus=null;researchCheckedAt=Date.now();setText('researchStudyResult','Study freeze unconfirmed. Refresh research before trying again.');}
    finally{researchFreezeBusy=false;renderResearch();}
  }
  function hydrate(id, value, checkbox = false) {
    const element = byId(id);
    if (!element || element === document.activeElement || dirtyInputs.has(id)) return;
    element[checkbox ? 'checked' : 'value'] = value;
  }
  function clearIntervalReceipt(){
    if(byId('saveProviderInterval')?.disabled)return;
    setText('providerIntervalStatus','');
    setText('providerSettingsStatus','');
  }
  function renderProviderIntervalHint(){
    const hint=byId('providerIntervalHint'),seconds=Number(byId('providerInterval')?.value);
    const active=providerStatus?.settings?.intervalSeconds;
    const reported=Number.isInteger(active)?`Last reported interval: ${active} seconds.`:'Jev interval unknown.';
    const valid=Number.isInteger(seconds)&&seconds>=1&&seconds<=60;
    const pending=valid&&active!==seconds&&dirtyInputs.has('providerInterval');
    let text=reported;
    if(providerStatus?.persistence?.available===false)text+=' Storage unconfirmed.';
    if(!valid)text+=' Enter a whole number from 1 to 60.';
    if(pending)text+=` ${seconds} seconds unapplied. Choose Apply Jev interval.`;
    if(valid&&seconds>=30)text+=' At 30 seconds or longer, forecasts expire before the next result. Try 24 seconds to leave time for a reply.';
    if(pending||seconds>=30)text+=' Shorter intervals can increase Jev usage.';
    if(hint&&hint.textContent!==text)hint.textContent=text;
  }
  function savedObservationInterval(){return state.intervalSeconds===undefined?1:state.intervalSeconds;}
  function editedObservationInterval(){
    const value=byId('interval')?.value;
    return /^\d+$/.test(value??'')?Number(value):null;
  }
  function renderObservationIntervalHint(){
    const age=PublicRecords.observationFreshnessMs(editedObservationInterval());
    const savedValid=PublicRecords.observationFreshnessMs(savedObservationInterval())!==null;
    const message=age===null?'Enter a whole number from 1 to 15 seconds.'
      :`At this interval, market data is usable for up to ${age/1000} seconds. When it expires, Observer waits for the next valid observation.`;
    setText('observationIntervalHint',(savedValid?'':'The saved interval is invalid. Apply a whole number from 1 to 15 seconds to resume. ')+message);
  }
  function hydrateSettings() {
    const interval=savedObservationInterval();
    hydrate('interval',PublicRecords.observationFreshnessMs(interval)===null?'':interval);
    renderObservationIntervalHint();
    hydrate('liveSyncEnabled',state.liveSyncEnabled===true,true);
    const sizing=globalThis.OrderSizing?.normalize(state.orderSizing);
    hydrate('sizingMode',sizing?.mode||'manual');
    hydrate('manualContracts',sizing?.manualContracts??1);
    hydrate('autoBudget',sizing?.autoBudgetCents==null?'':(sizing.autoBudgetCents/100).toFixed(2));
    hydrate('autoMaxContracts',sizing?.autoMaxContracts??'');
    const preferences=workflowPreferences(),activeLimits=workflowOwnsRun()?workflowStatus.limits:null;
    const limits=activeLimits||preferences.limits;
    hydrate('autoSessionBudget',(limits.maxSpendCents/100).toFixed(2));
    const loss=activeLimits&&workflowStatus.mode==='auto'?activeLimits.maxLossCents??activeLimits.maxSpendCents:preferences.autoMaxLossCents;
    hydrate('autoRunLoss',validAutoLoss(loss)?formatAutoLoss(loss):loss===undefined?'':'Invalid saved limit');
    hydrate('autoSessionContracts',limits.maxContractsPerCycle);
    hydrate('autoMaxPrice',limits.maxPriceCents);
    hydrate('manualSessionRating',entryRating('manual',preferences));
    hydrate('autoSessionRating',entryRating('auto',preferences));
    hydrate('autoRunningCost',limits.runningCostCentsPerOrder);
    if (!providerStatus?.settings) return;
    hydrate('providerInterval', Market.intervalSeconds(providerStatus.settings.intervalSeconds,15));
    renderProviderIntervalHint();
    hydrate('roundLimit',Number.isInteger(providerStatus.settings.roundLimit)?providerStatus.settings.roundLimit:0);
    hydrate('roundRunningCost',providerStatus.settings.decisionCosts?.runningCostPerRoundCents??'');
    hydrate('settlementFee',providerStatus.settings.decisionCosts?.settlementFeeCents??'');
    hydrate('screenshotEnabled', providerStatus.settings.screenshotEnabled === true, true);
    hydrate('missingScanThreshold', providerStatus.settings.missingScanThreshold ?? 2);
  }
  function ageLabel(value) {
    const age = Date.now() - Date.parse(value);
    return Number.isFinite(age) ? `${Math.floor(age / 1000)}s old` : 'age unknown';
  }
  function sourceDisplay(value,now,maxAgeMs) {
    const ages=['lastReadAt','lastSourceUpdateAt'].map(field=>now-Date.parse(value?.[field]));
    const fresh=PublicRecords.sourceFresh(value,now,maxAgeMs??undefined);
    const status=fresh?'fresh'
      :['stale','missing'].includes(value?.sourceStatus)?value.sourceStatus
        :value?.sourceStatus==='fresh'&&ages.every(age=>Number.isFinite(age)&&age>=0)?'stale':'unknown';
    const updated=value?.lastSourceUpdateAt;
    const update=Number.isFinite(ages[1])&&ages[1]>=0?`${ageLabel(updated)} (${updated})`:`unverified${updated?` (${updated})`:''}`;
    return {status,update};
  }
  function currentMarketReady(now=Date.now()) {
    const o=state.observation;
    return state.enabled===true && Number.isSafeInteger(state.collectorCommandId)
      && state.collectorReadyCommandId===state.collectorCommandId
      && /^BTC 15 min · /.test(o?.title || '') && !!o?.terms
      && Date.parse(o.window?.start)<=now && now<Date.parse(o.window?.end);
  }
  function currentObservationBound(observation,now=Date.now()) {
    const binding=state.observationBinding;
    const start=Date.parse(observation?.window?.start),end=Date.parse(observation?.window?.end),captured=Date.parse(observation?.observedAt);
    return state.enabled===true&&Number.isSafeInteger(state.collectorCommandId)&&Number.isInteger(state.eventTabId)
      &&binding?.collectorCommandId===state.collectorCommandId&&binding.eventTabId===state.eventTabId
      &&binding.sourceUrl===observation?.sourceUrl&&binding.roundKey===observation?.roundKey
      &&/^BTC 15 min · /.test(observation?.title||'')&&!!observation?.terms&&!observation.conflicts.length
      &&start<=now&&now<end&&start<=captured&&captured<=now;
  }
  function entryRating(mode,preferences=workflowPreferences()){
    const stored=mode==='auto'?state.workflowPreferences?.autoMinRating:state.workflowPreferences?.limits?.minRating;
    if(validEntryRating(stored)||mode==='manual'&&stored!==undefined)return stored;
    if(workflowOwnsRun()&&workflowStatus.mode===mode){
      const active=mode==='auto'?workflowStatus.automatic?.limits?.minRating??workflowStatus.limits?.minRating:workflowStatus.limits?.minRating;
      if(validEntryRating(active))return active;
    }
    return workflowLimits(preferences,mode).minRating;
  }
  function actionThreshold(){
    const rating=entryRating(workflowMode());
    return validEntryRating(rating)?rating:7;
  }
  function sourceRecoveryWaiting(){return providerStatus?.safety?.acquisitionGrace===true||providerStatus?.analysisResumePending===true||providerStatus?.forecastRefreshPending===true;}
  function ticketIdentityMessage(reason){
    if(reason==='ticket_target_pending')return 'Robinhood still displays $TBD. Waiting for a verified ticket';
    if(reason==='ticket_contract_identity')return 'Could not match the Robinhood ticket to this market';
    return null;
  }
  function ticketCheckText(ticket=privateSnapshot?.ticket){
    if(ticket?.verified!==false)return null;
    if(ticket.reason!=='current_market_not_verified')return ticketIdentityMessage(ticket.reason)||'Check the Robinhood Buy form for this market';
    const messages={
      market_disabled:'Start Observer before checking the order form',
      market_window:'Waiting for the current 15-minute market',
      market_heading:'The Robinhood market heading could not be verified',
      split_direction_only:'Robinhood’s Up or Down selection could not be verified',
      split_action:'Check the selected Buy side on Robinhood',
      split_quote:'The ticket quote does not match the current market',
      split_book:'Waiting for active bid and ask prices on both sides',
      split_fields:'Waiting for the Contracts and Limit Price fields',
      split_units:'Check Buy In, Contracts and Good till date on Robinhood',
      split_form:'Open one Robinhood Buy form for the current market',
      split_target:'The ticket target could not be verified',
      split_about:'The settlement terms could not be verified',
      split_venue:'The order form and market identifiers disagree'
    };
    return Object.hasOwn(messages,ticket.identityReason)?messages[ticket.identityReason]:'The current Robinhood market and order form could not be matched';
  }
  function renderBuyDirection(observation,fingerprint,now){
    const note=byId('buyDirection');
    if(!note)return;
    note.hidden=!(currentMarketReady(now)&&currentObservationBound(observation,now)
      &&Market.settlementFamily({...observation,eventUrl:observation.sourceUrl})==='closing_brti_at_least_target');
    if(note.hidden){note.textContent='';return;}
    // A preview never selects a native control or supplies order identity.
    const b=privateSnapshot?.binding,age=now-Date.parse(privateSnapshot?.observedAt);
    const selected=privateSnapshot?.ticket?.verified===true&&privateSnapshot.ticket.stage==='ENTRY'
      &&b?.mode==='BUY'&&b.tabId===state.eventTabId&&b.collectorCommandId===state.collectorCommandId
      &&b.roundKey===observation.roundKey&&b.sourceUrl===observation.sourceUrl&&fingerprint&&b.contractFingerprint===fingerprint
      &&age>=0&&age<5000?b.side:null;
    note.textContent='YES = Up · NO = Down · '+(['YES','NO'].includes(selected)
      ?'Selected on Robinhood — '+(selected==='YES'?'Up':'Down'):'Up preview by default each cycle');
  }
  function actionBlockText(reason){return reason==='declared_pool_required'?'Set the app working budget in Settings'
    :reason==='review_pending'?'A Review is still open. New buys are blocked'
    :reason==='awaiting_receipt'?'Waiting for broker receipt. Do not repeat the order'
    :reason==='proposal_changed'?'The proposal changed after preparation'
    :reason==='quote_changed'?'The quoted price changed during Review'
    :reason==='proposal_expired'?'The proposal expired during preparation'
    :reason==='review_control_unavailable'?'Robinhood Review could send the order before fees are checked'
    :reason==='review_expired'?'The Review expired'
    :reason==='review_changed'?'The Review no longer matches the prepared order'
    :['review_mapping_unavailable','review_fields_unverified','review_not_verified'].includes(reason)?'The Review summary could not be verified'
    :reason==='reviewed_edge_not_positive'?'Expected value after reviewed fees is zero or negative'
    :reason==='model_action_unverified'&&!providerStatus?.lastForecast
      ?providerStatus?.lastError?.code==='provider_timeout'?'Jev timed out. Waiting for a fresh forecast':'Waiting for a current Jev forecast'
    :reason==='user_stopped'?'Run stopped'
    :reason==='current_market_unverified'?'Verifying the current market. Waiting for a fresh paired reading'
    :reason==='entry_history_unverified'?'Waiting for verified trade results to calculate entry EV'
    :reason==='entry_history_changed'?'Trade results changed. Waiting for a new entry estimate'
    :reason==='fresh_entry_evidence_required'?'Waiting for a fresh matching ticket and order check'
    :reason==='current_entry_already_attempted'?'An entry was observed in this market. Another buy is blocked'
    :reason==='ratings_only'?'Buying is locked while entry checks are pending'
    :reason==='ticket_unverified'?'Waiting for a verified Robinhood Buy ticket'
    :reason==='current_market_not_verified'?'The current Robinhood market and order form could not be matched'
    :reason==='coverage_unverified'?'Could not verify current order and position coverage'
    :reason==='loss_limit_reached'?'Net loss limit reached'
    :reason==='spending_limit_reached'?'Spending limit reached'
    :reason==='automatic_not_ready'?'Waiting for the armed Auto run and current entry checks'
    :reason==='own_submission_unresolved'?'App submission unresolved. Buying is locked'
    :reason==='own_ledger_unavailable'?'App order history needs repair':ticketIdentityMessage(reason)||String(reason).replaceAll('_',' ');}
  function buyReviewControlUnavailable(now=Date.now()){
    const seen=Date.parse(privateSnapshot?.observedAt);
    return privateSnapshot?.ticket?.verified===true&&privateSnapshot.ticket.reviewOnlyUnverified===true
      &&privateSnapshot.binding?.mode==='BUY'&&privateSnapshotContext===privateContextKey()
      &&now>=seen&&now-seen<5000&&seen>=Date.parse(state.observation?.window?.start)
      &&!!receiptDisplayBinding(privateSnapshot.binding);
  }
  function newBuyBlock(){
    if(manualStatus.kind==='AWAITING_RECEIPT')return 'awaiting_receipt';
    if(manualStatus.kind==='REVIEW_READY'||privateSnapshot?.ticket?.stage==='REVIEW'||privateSnapshot?.preparedEntryQuote)return 'review_pending';
    if(isOwnSubmissionUnknown(manualStatus)||['UNKNOWN','SUBMITTING'].includes(manualStatus.kind)&&executionAttempt?.uncertain)return 'own_submission_unresolved';
    return null;
  }
  function autoBuyBlock(proposal,at){
    const auto=workflowStatus.automatic,run=executionBook?.activeRun;
    if(workflowStatus.stopPending||workflowStopUnconfirmed||stopRequested)return 'user_stopped';
    if(workflowStatus.entryRecoveryPending)return workflowStatus.entryDiagnosticReason||workflowStatus.entryHoldReason||'fresh_entry_evidence_required';
    if(auto?.state==='submitting')return 'order_action_in_progress';
    if(auto?.state!=='armed'||!auto.entryClickRunId||auto.entryClickRunId!==run?.runId||run.mode!=='auto'
      ||!privateSnapshot?.binding?.documentId)return 'automatic_not_ready';
    const trigger=auto.limits?.minRating;
    if(!validEntryRating(trigger)||trigger!==actionThreshold())return 'automatic_not_ready';
    const base=Proposals.entryDecision(proposal,trigger,at);
    if(base.blocker)return base.blocker;
    const evaluation=auto.entryEvaluation;
    if(evaluation?.state==='evaluated'&&evaluation.roundKey===proposal.roundKey&&evaluation.contractFingerprint===proposal.contractFingerprint
      &&evaluation.instrumentId===state.observation?.exchangeContractId&&evaluation.minRating===trigger
      &&evaluation.evaluatedAt<=at&&at<evaluation.expiresAt){
      const blocker=evaluation.sides?.[proposal.side]?.blocker;
      if(blocker!==null)return autoEntryReasons.has(blocker)?blocker:'automatic_not_ready';
    }
    return null;
  }
  function actionBlock(proposal,freshPosition=true,owner=null,reviewing=false){
    if(privateMutation&&privateMutation!==owner)return 'order_action_in_progress';
    if(pendingJevAction)return 'jev_control_pending';
    if(state.enabled!==true)return 'observations_stopped';
    if(!workflowFresh())return 'run_status_unverified';
    if(workflowBusy||workflowStartBlocked()||workflowStatus.state==='starting')return 'run_change_in_progress';
    if(workflowRecovering())return 'waiting_for_fresh_data';
    if(workflowStatus.state!=='running')return workflowStatus.reason||'manual_run_'+workflowStatus.state;
    if(manualStatus.kind==='AWAITING_RECEIPT')return 'awaiting_receipt';
    if(!reviewing&&proposal?.action==='BUY'){
      const blocker=newBuyBlock();if(blocker)return blocker;
    }
    if(workflowStatus.purpose==='ratings_only'||providerStatus?.purpose==='ratings_only')return ratingsBuyHold().blocker;
    if(sourceRecoveryWaiting())return 'waiting_for_fresh_data';
    if(providerStatus?.safety?.state==='paused')return 'safety_paused';
    if(!freshPosition)return 'position_needs_verification';
    if(!proposal)return 'proposal_unavailable';
    if(proposal.action==='BUY'){
      if(buyReviewControlUnavailable())return 'review_control_unavailable';
      return workflowStatus.mode==='auto'?autoBuyBlock(proposal,Date.now())
        :Proposals.entryDecision(proposal,entryRating('manual'),Date.now()).blocker;
    }
    if(workflowStatus.mode!=='manual')return 'auto_mode_active';
    return proposal.action==='HOLD'||proposal.eligible?null:proposal.reasons?.[0]||'proposal_unavailable';
  }
  function actionRatingText(proposal){
    const score=proposal?.strength==null?'unavailable':proposal.strength+'/10';
    if(proposal?.action==='BUY'&&workflowMode()==='manual')return `${score} entry EV heuristic · Manual minimum ${actionThreshold()}/10`;
    return ['BUY','BUY_MORE'].includes(proposal?.action)?`${score} entry EV heuristic; entry minimum ${proposal.threshold}/10; Jev strength is informational only`:`${score} ${proposal?.action==='CLOSE'?'exit':'hold'}-value score`;
  }
  function ratingsRun(o){
    const status=providerStatus,safety=status?.safety,binding=workflowStatus.ratingsBinding,session=status?.analysisSession;
    const market=safety?.ratingsOnlyMarket;
    const knownContracts=[o?.exchangeContractId,status?.lastForecast?.inputObservation?.exchangeContractId,market?.exchangeContractId,status?.ratingsOnlyInstrumentId]
      .filter(id=>id!=null);
    return workflowStatus.purpose==='ratings_only'&&workflowFresh()&&workflowStatus.state==='running'
        &&status?.purpose==='ratings_only'&&status.running===true&&status.configured===true&&providerReachable&&Date.now()>=providerCheckedAt&&Date.now()-providerCheckedAt<3000
        &&!stopRequested&&!pendingJevAction&&workflowStatus.stopPending===false&&workflowStatus.recoveryPending===false
        &&safety?.state==='paused'&&safety.ready===false&&safety.ratingsOnlyReady===true&&market?.boundary===false
        &&!!o?.roundKey&&market.roundKey===o.roundKey&&market.start===o.window?.start&&market.end===o.window?.end
        &&knownContracts.every(id=>typeof id==='string'&&id.length>0&&id===knownContracts[0])
        &&!!binding?.ratingsIncidentId&&binding.ratingsIncidentId===safety.incidentId
        &&!!binding.observerGeneration&&binding.observerGeneration===safety.observerGeneration&&o?.acquisition?.generation===binding.observerGeneration
        &&session?.phase==='active'&&session.limit===workflowStatus.cycleLimit&&session.deadline===workflowStatus.deadline
        &&(session.limit===0?session.deadline===null:Date.now()<Date.parse(session.deadline));
  }
  function actionProposals(){
    if(!globalThis.Proposals)return null;
    let o=null;try{if(state.observation)o=PublicRecords.sanitizeObservation(state.observation);}catch{}
    if(workflowStatus.purpose==='ratings_only'||providerStatus?.purpose==='ratings_only'){
      return Proposals.ratings({forecast:providerStatus?.lastForecast,observation:o,spot:PublicRecords.sanitizeSpot(state.spot),
        running:ratingsRun(o)&&currentMarketReady()&&currentObservationBound(o),threshold:actionThreshold(),orderSizing:state.orderSizing,executionBook,
        sessionDeadline:providerStatus?.analysisSession?.deadline,settlementFeeCents:providerStatus?.settings?.decisionCosts?.settlementFeeCents},Date.now());
    }
    const model=Proposals.build({forecast:providerStatus?.lastForecast,observation:o,spot:PublicRecords.sanitizeSpot(state.spot),
      running:currentMarketReady()&&currentObservationBound(o)&&providerStatus?.safety?.state!=='paused',jevRunning:providerStatus?.running&&providerStatus?.configured&&providerReachable&&Date.now()-providerCheckedAt<3000
        &&!stopRequested&&!pendingJevAction&&providerStatus?.safety?.state!=='paused'&&providerStatus?.analysisSession?.phase!=='completed',entry:entryChange&&!entryChange.confirmed?null:entryStatus,privateContext:privateSnapshot,executionBook,
      preparedReview:manualStatus.kind==='REVIEW_READY'?manualStatus.review:null,
      tabId:privateSnapshot?.binding?.tabId,collectorCommandId:state.collectorCommandId,threshold:actionThreshold(),entryMode:workflowMode(),
      orderSizing:state.orderSizing,
      sessionDeadline:typeof providerStatus?.analysisSession?.deadline==='number'?new Date(providerStatus.analysisSession.deadline).toISOString():providerStatus?.analysisSession?.deadline||null,
      runningCostEstimate:providerStatus?.runningCostEstimate,settlementFeeCents:providerStatus?.settings?.decisionCosts?.settlementFeeCents},Date.now());
    return {...model,sides:Object.fromEntries(Object.entries(model.sides).map(([side,values])=>[side,values.map(p=>['BUY','BUY_MORE'].includes(p.action)?{...p,entryAuthority}:p)]))};
  }
  function sameEntryForecast(forecast,observation,fingerprint){
    return !!forecast&&forecast.roundKey===observation.roundKey
      &&(forecast.contractFingerprint||PublicRecords.contractFingerprint(forecast.inputObservation))===fingerprint
      &&(!observation.exchangeContractId||forecast.inputObservation?.exchangeContractId===observation.exchangeContractId);
  }
  function entryRatingScope(at,observation,fingerprint){
    if(!currentMarketReady()||workflowStatus.state!=='running'&&!(workflowStatus.state==='paused'&&workflowStatus.recoveryPending===true)
      ||workflowStatus.stopPending===true||workflowStopUnconfirmed||stopRequested||pendingJevAction
      ||providerStatus?.running!==true||providerStatus.configured!==true||providerStatus.analysisSession?.phase==='completed'
      ||[workflowStatus.deadline,providerStatus.analysisSession?.deadline].some(end=>end!=null&&at>=(typeof end==='number'?end:Date.parse(end))))return null;
    if(!currentObservationBound(observation)||providerStatus.safety?.state==='paused'&&!ratingsRun(observation))return null;
    const forecast=providerStatus.lastForecast,instrument=observation.exchangeContractId;
    if(!instrument||!observation.acquisition?.generation||forecast&&!sameEntryForecast(forecast,observation,fingerprint))return null;
    const run=executionBook?.scope==='app-owned-entry'?executionBook.activeRun:null;
    const diagnostic=workflowStatus.diagnostic;
    return {key:JSON.stringify([state.eventTabId,state.collectorCommandId,fingerprint,workflowGeneration,workflowStatus.mode,workflowStatus.purpose,
      workflowStatus.deadline,providerStatus.analysisSession?.anchorStart,instrument,observation.acquisition.generation]),
      runId:run?.closedAt===null&&typeof run.runId==='string'&&run.runId?run.runId:null,
      startSequence:diagnostic?.operation==='start'&&Number.isSafeInteger(diagnostic.sequence)?diagnostic.sequence:null};
  }
  function renderDecisionMath(){
    const math=providerStatus?.decisionMath,age=Date.now()-Date.parse(math?.asOf);
    let roundKey=null;try{roundKey=PublicRecords.sanitizeObservation(state.observation).roundKey;}catch{}
    const current=providerReachable&&Date.now()-providerCheckedAt<3000&&!!roundKey&&math?.roundKey===roundKey
      &&Number.isFinite(age)&&age>=0&&age<5000&&currentMarketReady();
    if(!current){setText('mathRound','Current market math unavailable; waiting for fresh paired data.');
      for(const id of ['mathMovement','mathEconomics','mathTenRounds'])setText(id,'');return;}
    const usd=value=>Number.isFinite(value)?'$'+value.toFixed(2):'unknown',cash=value=>Number.isFinite(value)?value.toFixed(2)+'¢':'unknown';
    const r=math.round||{},m=math.movement||{},seconds=Number.isFinite(r.secondsToCutoff)?Math.ceil(r.secondsToCutoff):null;
    setText('mathRound',`Target ${usd(r.targetUsd)}; BTC context ${usd(r.contextPriceUsd)}. Gap ${usd(r.gapUsd)} (${r.relation||'unknown'}); ${seconds===null?'unknown time':Math.floor(seconds/60)+'m '+seconds%60+'s'} to cutoff. As of ${math.asOf}.`);
    const speed=m.speed||{},band=m.currentBand?.central95;
    setText('mathMovement',`Observed movement: median ${Number.isFinite(speed.typicalMedian)?speed.typicalMedian.toFixed(4):'unknown'}, 90th percentile ${Number.isFinite(speed.p90)?speed.p90.toFixed(4):'unknown'} USD/s. Average speed needed to reach target ${Number.isFinite(r.minimumAverageSpeedToReachTargetUsdPerSecond)?r.minimumAverageSpeedToReachTargetUsdPerSecond.toFixed(4):'unknown'} USD/s. ${Number.isFinite(m.coverage?.coveredSeconds)?m.coverage.coveredSeconds:'unknown'}s sampled coverage. ${band?'Conditional 95% context-price band '+usd(band.lowUsd)+'–'+usd(band.highUsd):'Remaining-time band unavailable: '+String(m.status||'insufficient coverage').replaceAll('_',' ')}.`);
    const summaries=['YES','NO'].map(side=>{const entry=math.sides?.[side]?.entry;
      return `${side}: ${cash(entry?.netAfterAllCostsCents)} net per contract after all supplied assumptions${entry?.netAfterAllCostsCents==null?' (provided-cost scenario '+cash(entry?.netAfterProvidedCostsCents)+')':''}`;});
    setText('mathEconomics',summaries.join(' · ')+'. Uses observed asks and an uncalibrated context probability, not a verified settlement edge.');
    const totals=['YES','NO'].map(side=>`${side} ${cash(math.sides?.[side]?.tenRoundProjection?.netAfterAllCostsCents)}`);
    const running=math.costs?.runningCostPerRoundCents,settlement=math.costs?.settlementFeeCents;
    setText('mathTenRounds',`Ten-window conditional net: ${totals.join(' · ')}. One contract per entered window at identical price/probability; not realized results. Running cost ${cash(running?.value)} per window (${running?.status||'unknown'}), charged in all ten windows including skips; settlement fee ${cash(settlement?.value)} per contract (${settlement?.status||'unknown'}). Ten skipped windows: ${cash(math.skippedWindowProjection?.netAfterAllCostsCents)}.`);
  }
  function netEdgeText(p){
    // A $1 contract pays 100 cents, so net cents per contract equal percent of possible payouts.
    const edge=p.entryTradingNetCents/p.quantity;
    if(edge!==0&&Math.abs(edge)<.01)return edge>0?'between 0% and +0.01%':'between -0.01% and 0%';
    if(edge>0&&Number(edge.toFixed(2))>edge&&Number(edge.toFixed(2))%10===0)return 'just under +'+edge.toFixed(2)+'%';
    return (edge>0?'+':'')+edge.toFixed(2)+'%';
  }
  function entryValueText(p){
    const limit=p?.valuationLimitCents??p?.limits?.recommendedCents;
    const price=Number.isFinite(limit)&&limit!==p?.askCents?`proposed limit ${limit}¢ (observed ask ${p?.askCents}¢)`:`current ask ${p?.askCents}¢`;
    return p?.publicInputsReady===true&&p.quoteKind==='observed'&&Number.isSafeInteger(p.quantity)&&p.quantity>0&&Number.isFinite(p.entryTradingNetCents)
      ?`${netEdgeText(p)} of possible payouts at ${price} after assumed trading fees (2¢ opening + ${p.exitFeeReserveCents}¢ exit). Operating expense excluded.`
      :'Planning net at current ask unavailable.';
  }
  function renderStrengthGauge(prefix,strength,ratingLabel,historical=false){
    const value=Number.isInteger(strength)&&strength>=1&&strength<=10?strength:null,gauge=byId(prefix+'StrengthGauge');
    setText(prefix+'ActionStrength',value===null?'—':String(value));
    if(value===null){gauge?.removeAttribute?.('aria-valuenow');gauge?.setAttribute('aria-valuetext','Unavailable');}
    else{gauge?.setAttribute('aria-valuenow',String(value));gauge?.setAttribute('aria-valuetext',`${value} out of 10; ${ratingLabel||'Action score, not win probability'}`);}
    byId(prefix+'StrengthArc')?.setAttribute('stroke-dasharray',`${value===null||historical?0:(value-1)/9*157} 157`);
  }
  function captureManualUi(capturedAt,buy,observation){
    try{
      if(isSettings)return;
      manualUiView ||= globalThis.crypto.randomUUID();
      const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
      const complete=(value,keys)=>object(value)&&keys.every(key=>typeof value[key]==='string'&&value[key].trim().length>0);
      const fresh=value=>Number.isFinite(value)&&capturedAt>=value&&capturedAt-value<5000;
      const binding=privateSnapshot?.binding,round=executionBook?.currentRound;
      // Ratings-only cards deliberately omit execution identity. Compare the native read directly
      // with the verified observation from this render, even when no forecast has arrived.
      const current=observation&&currentMarketReady(capturedAt)&&currentObservationBound(observation,capturedAt)
        &&fresh(Date.parse(observation.observedAt))
        &&PublicRecords.snapshot(observation,PublicRecords.sanitizeSpot(state.spot),false,'unknown',capturedAt).liveUsable
        ?{roundKey:observation.roundKey,sourceUrl:observation.sourceUrl,contractFingerprint:PublicRecords.contractFingerprint(observation)}:null;
      const roundKeys=['roundKey','contractFingerprint'],publicKeys=[...roundKeys,'sourceUrl'];
      const ticket=privateSnapshot?.ticket,ticketState=object(ticket)&&ticket.verified===true?'verified':object(ticket)&&ticket.verified===false?'unverified':'unknown';
      const launcher=companionStartupView(),checkedAt=Date.parse(launcher?.checkedAt);
      manualUiReport=PublicRecords.sanitizeManualUiDiagnostic({version:2,view:manualUiView,sequence:++manualUiSequence,capturedAt,
        ...(launcher?{startup:{state:launcher.state,code:launcher.code,
          checkedAt:Number.isSafeInteger(checkedAt)&&checkedAt>=0&&checkedAt<=capturedAt?checkedAt:null}}:{}),
        ...(lastBuyCheck?.stage?{lastBuy:{side:lastBuyCheck.side,stage:lastBuyCheck.stage,reason:lastBuyCheck.reason}}:{}),
        surface:isPanel?'panel':'legacy-popup',buy:Object.fromEntries(Object.entries(buy).map(([side,value])=>[side,value&&{...value,blocker:PublicRecords.manualUiBlocker(value.blocker)}])),
        context:{bookPresent:executionBook!=null,bookTagged:executionBook?.scope==='app-owned-entry',bookReady:executionBook?.state==='ready'&&executionBook.reason===null,
          activeRun:object(executionBook?.activeRun)&&executionBook.activeRun.closedAt===null,nativeBindingPresent:complete(binding,publicKeys),
          verification:{nativeFresh:fresh(typeof privateSnapshot?.observedAt==='string'?Date.parse(privateSnapshot.observedAt):NaN),bookFresh:fresh(executionBook?.validatedAt),
            bookSchema:object(executionBook)&&executionBook.schema==='app-owned-entry/v1'&&executionBook.scope==='app-owned-entry'&&executionBook.authority==='projection-only',
            bookRoundComplete:complete(round,roundKeys),
            nativeMatchesPublic:complete(binding,publicKeys)&&complete(current,publicKeys)&&publicKeys.every(key=>binding[key]===current[key])
              &&binding.tabId===state.eventTabId&&typeof binding.documentId==='string'&&binding.documentId.trim().length>0
              &&Number.isSafeInteger(state.collectorCommandId)&&state.collectorCommandId>0&&binding.collectorCommandId===state.collectorCommandId,
            bookMatchesNative:complete(round,roundKeys)&&complete(binding,roundKeys)&&roundKeys.every(key=>round[key]===binding[key])}},
        ticket:{state:ticketState,reason:ticketState==='verified'?'none':ticketState==='unverified'?PublicRecords.manualUiTicketReason(ticket.reason):'unknown',
          ...(ticketState==='unverified'&&ticket.reason==='current_market_not_verified'&&ticket.identityReason?{identityReason:ticket.identityReason}:{})},
        privateStatus:['OFF','ARMED','SYNCING','PAUSED'].includes(privateStatus.kind)?privateStatus.kind:'unknown'});
    }catch{manualUiReport=null;}
  }
  async function publishManualUi(){
    if(isSettings||document.visibilityState!=='visible'||manualUiPublishing||!manualUiReport||manualUiReport.sequence<=manualUiAttempted)return;
    const report=manualUiReport;manualUiAttempted=report.sequence;manualUiPublishing=true;
    try{await fetch('http://127.0.0.1:8765/collector',{method:'POST',headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
      body:JSON.stringify({manualUiDiagnostic:report}),signal:AbortSignal.timeout(1000)});}catch{}
    finally{manualUiPublishing=false;}
  }
  function heldReceiptNotice(book){
    const unavailable='The app cannot verify which Robinhood order references are saved.';
    if(['own_ledger_unavailable','legacy_own_submission_unresolved'].includes(book?.reason))return unavailable;
    const checkedAt=Number.isSafeInteger(book?.validatedAt)&&book.validatedAt>0&&book.validatedAt<=Date.now()
      &&book.validatedAt<=8640000000000000&&receiptBookReadAt!==null&&book.validatedAt<=receiptBookReadAt;
    const checked=checkedAt&&Date.now()-book.validatedAt>=5000
      ?`Last checked ${new Date(book.validatedAt).toISOString()} (current status unverified). `:'';
    const current=book?.currentRound;
    if(checkedAt&&book.state==='blocked'&&book.reason==='own_submission_unresolved'
      &&book.schema==='app-owned-entry/v1'&&book.scope==='app-owned-entry'&&book.authority==='projection-only'
      &&['mixed','first_receipt_missing'].includes(book.receiptEvidence)
      &&current?.roundKey&&current.contractFingerprint&&Array.isArray(book.observedCompletions)
      &&book.observedCompletions.some(row=>!row?.matched&&row?.roundKey===current.roundKey&&row.contractFingerprint===current.contractFingerprint))
      return checked+'Robinhood showed a completion in this market without a verified order reference. Costs stay reserved while Predict history is checked. Do not repeat this order.';
    const matches=book?.historyFills;
    if(Array.isArray(matches)&&matches.length&&matches.length<=book.unreferencedCount
      &&book.schema==='app-owned-entry/v1'&&book.scope==='app-owned-entry'&&book.authority==='projection-only'
      &&checkedAt
      &&['first_receipt_missing','mixed'].includes(book.receiptEvidence)){
      const last=matches.reduce((a,b)=>Date.parse(b.marketWindow.start)>Date.parse(a.marketWindow.start)?b:a);
      const time=new Date(last.marketWindow.start).toLocaleString('en-US',{timeZone:'America/New_York',
        month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
      return checked+matches.length+' of '+book.unreferencedCount+' attempts without a reference match fills in Predict history. '
        +'Latest market '+time+' · '+last.quantity+' '+last.side+' at '+last.priceCents+'¢ · fees '+last.feeCents+'¢. '
        +(last.completionSeen?'Completion observed':'History only')+'. App ownership unconfirmed. Costs stay reserved.';
    }
    if(book?.state==='blocked'){
      if(book.reason==='own_submission_unresolved'||(book.receiptEvidence&&['own_contract_conflict','own_opposite_positions'].includes(book.reason))){
        if(book.schema!=='app-owned-entry/v1'||book.scope!=='app-owned-entry'||book.authority!=='projection-only'
          ||!checkedAt)return unavailable;
        if(book.receiptEvidence==='first_receipt_missing'&&book.observedCompletions?.length)
          return checked+'Robinhood showed an order completion without an order reference. Costs stay reserved. The observer opens Predict history when needed. Expand a matching order there if the automatic check misses it.';
        switch(book.receiptEvidence){
          case 'known_reference': return checked+'A matching Robinhood order reference was saved for each unresolved attempt. Verify the order status against that reference in its original market.';
          case 'first_receipt_missing': return checked+'The unresolved app attempts had no matched receipt saved. The app needs evidence linking its submission attempt to a specific Robinhood order.';
          case 'mixed': return checked+'Some unresolved attempts had a matching Robinhood order reference. Others had no matched receipt saved and still need evidence linking the attempt to an order.';
          default: return unavailable;
        }
      }
    }
    const executionHeld=workflowStatus.purpose==='ratings_only'||providerStatus?.purpose==='ratings_only'
      ||workflowStatus.startBlocker==='execution_uncertain'||workflowStatus.reason==='execution_uncertain';
    if(book?.historicalAwaitingVerification>0&&book.observedCompletions?.length)
      return 'A previous market showed a completion without an order reference. Costs stay reserved pending verification. The observer opens Predict history when needed. Expand a matching order there if the automatic check misses it.';
    if(isOwnSubmissionUnknown(manualStatus)||executionHeld)return unavailable;
    return Number.isSafeInteger(book?.historicalAwaitingVerification)&&book.historicalAwaitingVerification>0
      ?'Prior app orders are awaiting Robinhood history verification. Their costs remain reserved.':'';

  }
  const autoEntryReasons=new Set(['proposal_unavailable','automatic_action_not_allowed','contract_changed','quote_state_unverified',
    'entry_history_unverified','entry_history_changed',
    'strength_below_entry_threshold','entry_threshold_changed','no_eligible_opportunity','entry_already_attempted','current_entry_already_attempted','entry_limit_reached','retry_cooldown',
    'spending_limit_reached','loss_limit_reached','loss_budget_unverified','review_control_unavailable','private_identity_unverified','position_needs_verification','own_submission_unresolved',
    'execution_uncertain','own_ledger_unavailable','declared_pool_required','own_order_pending','own_run_unavailable',
    'declared_cap_exceeded','own_fees_unknown','position_state_unknown','order_state_unknown','order_submission_pending',
    'order_pending','research_entry_held','previous_round_unresolved','pending_next_cycle','source_recovery_wait','native_pause_pending',
    'market_closed','quote_stale','quote_unavailable','book_inactive','forecast_unavailable','forecast_expired','proposal_changed',
    'unsupported_execution_scope','observations_stopped','jev_or_safety_paused','live_inputs_unavailable',
    'current_market_unverified','successor_ticket_pending','own_quarter_identity_changed','fresh_entry_evidence_required','native_pause_unconfirmed','automatic_not_ready','waiting_for_market','provider_busy',
    'checking_order_proof','prior_order_proof_refused','proof_expired',
    'model_action_unverified','forecast_unavailable_or_changed','fresh_observed_quote_required','opposite_position_held',
    'ask_above_maximum','entry_edge_not_positive','limit_unavailable','sizing_settings_invalid','sizing_quote_unavailable','auto_sizing_not_configured',
    'quantity_outside_budget','sizing_settings_changed','entry_quantity_invalid','entry_quantity_changed','opposite_entry_fill_unresolved']);
  const promotionHoldLabels={
    promotion_superseded:'An earlier-order check was replaced by a newer request',
    promotion_inactive:'The companion could not verify the active ratings session',
    promotion_busy:'Waiting for Jev to finish its current request',
    promotion_session_mismatch:'The companion could not match this run to the earlier-order check',
    promotion_market_unverified:'Waiting for a verified current market',
    promotion_context_unavailable:'The companion could not read current market context',
    promotion_proof_mismatch:'The worker proof does not match the current market',
    promotion_scope_refused:'The companion could not verify the earlier order',
    promotion_scope_incident:'The saved hold could not be matched to an earlier incident',
    promotion_scope_capture:'The companion could not verify the current capture',
    promotion_scope_market:'The market identity in the proof does not match',
    promotion_scope_history:'The app could not match the earlier order to the market recorded when buying was paused',
    promotion_scope_persistence:'The companion could not verify or save the incident record',
    promotion_confirmation_failed:'The companion could not confirm that order checks passed',
  };
  function manualRatingsHold(reason){
    const refusal=PublicRecords.sanitizePromotionRefusal(reason);
    if(refusal)return promotionHoldLabels[refusal];
    switch(reason){
      case 'prior_order_proof_refused':return 'The companion could not confirm that the earlier order belongs to a different market';
      case 'proof_expired':return 'The earlier-order check expired before it could be confirmed';
      case 'checking_order_proof':return 'The app is checking which market the earlier order belongs to';
      case 'private_identity_unverified':return 'The app could not match the order form to the current market';
      case 'current_market_unverified':return 'Waiting for a verified current market';
      case 'private_data_stale':return 'Waiting for a fresh read of the current order form';
      case 'provider_busy':return 'Waiting for Jev to finish its current request';
      default:return null;
    }
  }
  function ratingsBuyHold(status=workflowStatus){
    const reason=status.entryDiagnosticReason??status.entryHoldReason;
    const explicit=manualRatingsHold(reason);
    if(explicit){
      const earlierOrder=PublicRecords.sanitizePromotionRefusal(reason)
        ||['prior_order_proof_refused','proof_expired','checking_order_proof'].includes(reason);
      return {blocker:earlierOrder?'own_submission_unresolved':reason,text:explicit};
    }
    if(reason==='own_submission_unresolved'||isOwnSubmissionUnknown(manualStatus))
      return {blocker:'own_submission_unresolved',text:actionBlockText('own_submission_unresolved')};
    if(['coverage_unverified','spending_limit_reached','own_ledger_unavailable'].includes(reason))
      return {blocker:reason,text:actionBlockText(reason)};
    if(reason==='review_control_unavailable'||buyReviewControlUnavailable())
      return {blocker:'review_control_unavailable',text:actionBlockText('review_control_unavailable')};

    const ticket=privateSnapshot?.ticket,binding=privateSnapshot?.binding;
    const observation=state.observation,now=Date.now(),observedAt=Date.parse(privateSnapshot?.observedAt);
    if(ticket?.verified===false&&ticket.reason==='current_market_not_verified'
      &&privateSnapshotContext===privateContextKey()&&currentMarketReady(now)&&currentObservationBound(observation,now)
      &&observedAt>=Date.parse(observation.window.start)&&now>=observedAt&&now-observedAt<5000){
      const matched=binding?.roundKey===observation.roundKey&&binding.sourceUrl===observation.sourceUrl
        &&binding.contractFingerprint===PublicRecords.contractFingerprint(observation)
        &&binding.tabId===state.eventTabId&&binding.collectorCommandId===state.collectorCommandId&&binding.documentId;
      // A failed native heading check can return an empty binding. The passive read
      // still belongs to the same panel context and must be fresh.
      if(matched||(binding&&typeof binding==='object'&&!Array.isArray(binding)&&Object.keys(binding).length===0))
        return {blocker:ticket.reason,text:ticketCheckText(ticket)};
    }
    const blocker=reason==='ticket_unverified'||reason==='current_market_not_verified'?reason:'ratings_only';
    return {blocker,text:actionBlockText(blocker)};
  }
  function autoEntryReasonText(reason){
    if(!autoEntryReasons.has(reason))return null;
    return reason==='review_control_unavailable'?actionBlockText(reason):reason.replaceAll('_',' ');
  }
  function autoEntryStatus(observation,fingerprint,side,at,waitingFirst){
    if(!workflowOwnsRun()||workflowStatus.mode!=='auto'||workflowStatus.stopPending||workflowStopUnconfirmed||stopRequested||pendingJevAction)return null;
    const automatic=workflowStatus.automatic,evaluation=automatic?.entryEvaluation;
    const trigger=entryRating('auto');
    const prefix=validEntryRating(trigger)?`Auto trigger ${trigger}/10`:'Auto trigger unverified';
    if(workflowStatus.entryRecoveryPending===true){
      const reason=workflowStatus.entryDiagnosticReason??workflowStatus.entryHoldReason;
      const text=promotionHoldLabels[PublicRecords.sanitizePromotionRefusal(reason)]??autoEntryReasonText(reason);
      return `${prefix} · Entry on hold${text?' · '+text:''}.`;
    }
    if(workflowStatus.purpose==='ratings_only')return null;
    const entry=evaluation?.sides?.[side];
    const valid=workflowStatus.state==='running'&&['armed','submitting'].includes(automatic?.state)&&!workflowBusy&&!workflowStartBlocked()
      &&observation&&currentObservationBound(observation)&&evaluation?.state==='evaluated'
      &&evaluation.roundKey===observation.roundKey&&evaluation.contractFingerprint===fingerprint
      &&evaluation.instrumentId===observation.exchangeContractId&&validEntryRating(trigger)
      &&trigger===automatic.limits?.minRating&&trigger===evaluation.minRating
      &&Number.isSafeInteger(evaluation.evaluatedAt)&&Number.isSafeInteger(evaluation.expiresAt)
      &&evaluation.evaluatedAt<=at&&at<evaluation.expiresAt
      &&[null,'YES','NO'].includes(evaluation.selectedSide)&&entry&&(entry.score===null||validEntryRating(entry.score));
    if(valid){
      const blocker=entry.blocker===null?'':autoEntryReasonText(entry.blocker)??'blocker unverified';
      const result=blocker||(evaluation.selectedSide===side?'Selected for review':entry.score===null?'No score available':'Evaluated');
      return `Auto worker EV ${entry.score===null?'—':entry.score+'/10'} · trigger ${trigger}/10 · ${result}.`;
    }
    const reason=trigger===automatic?.limits?.minRating?automatic?.reason:null;
    return `${prefix} · ${waitingFirst?'Waiting for first forecast':autoEntryReasonText(reason)??'Waiting for worker evaluation'}.`;
  }
  function renderActions(renderAt){
    checkReceiptDeadline(renderAt);
    if(lastBuyCheck&&(!currentBuyCheck(lastBuyCheck)
      ||renderAt<lastBuyCheck.at||renderAt-lastBuyCheck.at>=30000||stopRequested||workflowStatus.mode!=='manual'))lastBuyCheck=null;
    refreshReceiptDisplay();
    const buy={YES:null,NO:null};
    const model=actionProposals();
    let observation=null;
    try{observation=PublicRecords.sanitizeObservation(state.observation);}catch{}
    const fingerprint=PublicRecords.contractFingerprint(observation);
    renderBuyDirection(observation,fingerprint,renderAt);
    const scope=entryRatingScope(renderAt,observation,fingerprint);
    const quotes=PublicRecords.quoteStatuses(observation,renderAt,5000);
    if(!scope)entryRatingDisplay=null;
    else if(entryRatingDisplay?.key!==scope.key||['runId','startSequence'].some(key=>scope[key]!=null
      &&entryRatingDisplay[key]!=null&&scope[key]!==entryRatingDisplay[key]))
      entryRatingDisplay={...scope,sides:{}};
    else for(const key of ['runId','startSequence'])if(scope[key]!=null)entryRatingDisplay[key]=scope[key];
    const issued=providerStatus?.lastForecast;
    const matches=observation&&sameEntryForecast(issued,observation,fingerprint);
    const hasForecast=matches||observation&&sameEntryForecast(providerStatus?.lastSuccessfulForecast,observation,fingerprint);
    let forecastMessage=null;
    if(observation&&issued&&providerReachable&&providerStatus.running&&renderAt>=providerCheckedAt&&renderAt-providerCheckedAt<3000){
      if(!matches)forecastMessage='Forecast does not match this contract';
      else if(renderAt>=Date.parse(issued.expiresAt))forecastMessage=providerStatus.requestInFlight===true
        ?'Forecast expired. Jev is refreshing':'Forecast expired. Waiting for the next Jev forecast';
    }
    if(entryRatingDisplay&&hasForecast)entryRatingDisplay.sawForecast=true;
    const waitingFirst=workflowOwnsRun()&&!workflowStopUnconfirmed&&!stopRequested&&!pendingJevAction&&observation&&currentObservationBound(observation)
      &&!hasForecast&&!entryRatingDisplay?.sawForecast;
    setText('liveSyncStatus',`${privateStatus.kind}${privateStatus.reason?' · '+privateStatus.reason.replaceAll('_',' '):''}. In Manual, choosing an eligible card fills and submits its verified limit order.`);
    const ratingsTicketHold=model?.purpose==='ratings_only'?ratingsBuyHold():null;
    setText('ticketDiagnostic',buyReviewControlUnavailable()?actionBlockText('review_control_unavailable')+'.'
      :ratingsTicketHold?.blocker==='current_market_not_verified'?('Form check: '+ratingsTicketHold.text+'.'):privateSnapshot?.ticket?.verified?'Matching ticket verified locally.':`Form check: ${actionBlockText(privateSnapshot?.ticket?.reason||'not checked')}.`);
    const position=model?.position;
    setText('positionStatus',model?.positionScope==='app-owned-entry'?(position?.state==='held'?`This app: ${position.side} · ${position.quantity} confirmed contracts. External positions remain unknown.`
      :position?.state==='none'?'This app has no confirmed position for this market. External positions remain unknown.':'This app’s order state is unconfirmed; entries are held.')
      :position?.state==='held'?`Matching ${position.side} position · ${position.quantity} contracts · available to close ${position.availableCloseQuantity??'unknown'} · actual fees/net profit unknown.`
      :position?.state==='none'?'No matching position reported by the scoped position section.':'Matching position or relevant order state unknown; syncing is blocked.');
    for(const side of ['YES','NO']){
      const prefix=side.toLowerCase(),options=model?.sides[side]||[];
      const action=selectedIntent?.side===side?selectedIntent.action:options.some(p=>p.action==='HOLD')?'HOLD':'BUY';
      const p=options.find(value=>value.action===action)||options[0];
      if(entryRatingDisplay&&workflowFresh()&&p?.action==='BUY'&&p.publicInputsReady===true&&p.quoteKind==='observed'
        &&p.quoteStateVerified!==false&&validEntryRating(p.strength))entryRatingDisplay.sides[side]={score:p.strength,at:renderAt,expiresAt:Date.parse(p.expiresAt),quoteAt:p.currentQuoteObservedAt??p.quoteObservedAt};
      const last=entryRatingDisplay?.sides[side];
      if(last&&(renderAt<last.at||renderAt-last.at>=entryRatingDisplayMs))delete entryRatingDisplay.sides[side];
      const recent=action==='BUY'&&!validEntryRating(p?.strength)?entryRatingDisplay?.sides[side]:null;
      const historical=recent&&renderAt>=recent.expiresAt;
      const advisory=workflowMode()==='auto'&&p?.action==='BUY'&&p.strength!=null;
      renderStrengthGauge(prefix,recent?.score??p?.strength,historical?'Historical entry EV. Forecast expired':recent?'Advisory only. Last rated entry EV; refreshing':advisory?'Advisory entry EV':p?.ratingLabel,historical);
      setText(prefix+'ActionName',historical?'Historical · forecast expired · quote '+ageLabel(recent.quoteAt):recent?'Last rated · refreshing entry EV (advisory only) · quote '+ageLabel(recent.quoteAt):p?.strength==null?waitingFirst?'Waiting for first forecast':'Current action estimate unavailable'
        :p.inactiveAdvisory?'Advisory EV · inactive quote'
        :advisory?'Advisory entry EV'
        :`${p.action.replace('_',' ')} · ${['BUY','BUY_MORE'].includes(p.action)?'entry EV heuristic':p.action==='CLOSE'?'exit-value heuristic':'hold-value heuristic'}`);
      const showValue=['BUY','BUY_MORE'].includes(p?.action)&&p.publicInputsReady===true&&p.quoteKind==='observed'
        &&Number.isFinite(p.probability)&&Number.isFinite(p.entryTradingNetCents)&&Number.isSafeInteger(p.quantity)&&p.quantity>0;
      setText(prefix+'EntryValue',showValue
        ?`Expected wins per 100 · ${Number((100*p.probability).toFixed(4))} · Net edge ${netEdgeText(p)} of possible payouts`:'');
      const prices=model?.purpose==='ratings_only'?p?.advisoryPrices:p?.limits;
      if(model)for(const [field,value]of Object.entries({Minimum:prices?.minimumCents,Recommended:prices?.recommendedCents,Maximum:prices?.maximumCents}))setText(prefix+field,Number.isFinite(value)?`${value}¢`:'—');
      if(p?.action==='HOLD')for(const field of ['Minimum','Recommended','Maximum'])setText(prefix+field,'—');
      const block=actionBlock(p);
      const ticketHold=action==='BUY'&&(block==='own_ledger_unavailable'&&executionBook?.scope==='app-owned-entry'
        &&executionBook?.state==='ready'&&executionBook.reason===null||block==='own_submission_unresolved'&&manualCheckAvailable())
        ?ticketCheckText():null;
      const priceHold=['ask_above_maximum','entry_edge_not_positive'].includes(block)&&Number.isFinite(p?.askCents)&&Number.isFinite(prices?.maximumCents)
        ?'Ask '+p.askCents+'¢ exceeds the '+prices.maximumCents+'¢ maximum for a positive edge after fees':null;
      const forecastHold=action==='BUY'&&block==='forecast_unavailable_or_changed'?forecastMessage:null;
      const ratingsHold=model?.purpose==='ratings_only'?ratingsBuyHold():null;
      const extraChecks=[workflowStatus.diagnostic?.transitionReason,...(ratingsHold?[]:[
        privateSnapshot?.ticket?.verified===false?privateSnapshot.ticket.reason:null,...(p?.reasons||[])])].filter((code,i,all)=>typeof code==='string'&&/^[a-z_]{1,80}$/.test(code)&&code!==block&&all.indexOf(code)===i);
      setText(prefix+'FillState',forecastHold?`Buy blocked · ${forecastHold}.`:p?.action==='HOLD'?`Hold is not a form action.${block?' '+actionBlockText(block)+'.':''}`
        :`${block?'Fill blocked · '+(ticketHold||priceHold||actionBlockText(block)):'Fill eligible'} · ${actionRatingText(p)}.`);
      const manualHold=ratingsHold&&block===ratingsHold.blocker?ratingsHold.text:null;
      const advisoryValue=ratingsHold&&p?.strength!=null
        ?entryValueText(p)+' Quote '+p.quoteObservedAt+'. Forecast expires '+p.expiresAt+'.':null;
      if(manualHold){
        const message=manualHold.startsWith('Buying is locked')?manualHold:'Buying is locked · '+manualHold;
        setText(prefix+'FillState',message+'.'+(advisoryValue?' '+advisoryValue:''));
      }
      const workerStatus=autoEntryStatus(observation,fingerprint,side,renderAt,waitingFirst);
      if(workerStatus)setText(prefix+'FillState',workerStatus);
      if(model?.purpose==='ratings_only'){
        const note={
          fresh_inputs:'Prices need a current forecast and fresh direct quotes.',
          fees:'Prices unavailable until fees are verified.',
          history:'Prices unavailable until entry history is verified.',
          no_positive_limit:'No whole-cent price gives a positive edge after fees.'
        }[p?.advisoryPriceReason];
        const status=byId(prefix+'FillState');
        if(status&&note)status.textContent+=' '+note;
        if(status&&p?.advisoryPrices&&prices.recommendedCents<p.askCents)
          status.textContent+=' Estimate only. The recommended price is below the current ask.';
      }
      if(p?.action==='BUY'&&p.reasons?.includes('declared_cap_exceeded')){
        const gate=Proposals.manualEntryDecision(p,renderAt),status=byId(prefix+'FillState');
        if(status&&gate.shortfallCents>0)status.textContent+=
          ` Working budget needs ${gate.requiredCents}¢${p.feeCents==null?' (estimated fees)':''} · ${gate.availableDeclaredCents}¢ available · short ${gate.shortfallCents}¢.`;
      }
      if(action==='BUY'&&currentMarketReady()&&quotes[side]?.askStatus==='unavailable'){
        const status=byId(prefix+'FillState');
        if(status)status.textContent+=' '+side+' executable ask unavailable.';
      }
      if(action==='BUY'){
        const message=executionAttempt?.side===side&&executionAttempt.receiptDisplay?.text
          ||lastBuyCheck?.side===side&&lastBuyCheck.message;
        const status=byId(prefix+'FillState');
        if(status&&message)status.textContent+=' '+message;
      }
      setText(prefix+'ActionReason',block?`${manualHold||forecastHold||ticketHold||priceHold||actionBlockText(block)}. ${actionRatingText(p)}. Ratings are not fill probabilities.${extraChecks.length?' Also reported: '+extraChecks.map(actionBlockText).join(', ')+'.':''}`
        :p?.action==='CLOSE'?'Close uses verified available contracts and the current bid. Auto also requires current positive hold-versus-exit value; native fees must pass review.'
          :p?`Eligible with ${p.quoteKind} quotes. Actual fees must pass review.`:'No fresh proposal.');
      setText(prefix+'SignalMath',['BUY','BUY_MORE'].includes(p?.action)?`${p.ratingLabel}. ${entryValueText(p)}${p.currentQuoteObservedAt||p.quoteObservedAt?' Quote '+ageLabel(p.currentQuoteObservedAt||p.quoteObservedAt)+'.':''} Jev advisory strength ${p.recommendationStrength??'unavailable'}/10 is informational only; it does not gate entries. Model action confidence ${Number.isFinite(p.actionConfidence)?(p.actionConfidence*100).toFixed(1)+'%':'unavailable'} is separate and uncalibrated. Native fees must pass review.`:p?.strength==null?'Current recommendation strength and price edge unavailable.'
        :`${p.ratingLabel}. Jev recommendation strength ${Number.isInteger(p.recommendationStrength)?p.recommendationStrength+'/10':'unavailable'} ${['BUY','BUY_MORE'].includes(p.action)?'sets the entry score; a cheap quote cannot raise it':'does not set the exit-value score'}. Model action confidence ${Number.isFinite(p.actionConfidence)?(p.actionConfidence*100).toFixed(1)+'%':'unavailable'} is separate and uncalibrated. Conditional action edge ${Number.isFinite(p.scenarioEdgeCents)?p.scenarioEdgeCents.toFixed(2)+'¢ per contract':'unavailable'} uses a hypothetical 2¢ fee, before running and settlement costs. Native fees must pass review.`);
      for(const actionName of ['BUY','BUY_MORE','HOLD','CLOSE']){
        const proposal=options.find(value=>value.action===actionName),button=byId(prefix+'Select'+actionName);
        if(!button)continue;
        const blocker=actionBlock(proposal);
        button.hidden=actionName!=='BUY'&&!proposal;
        button.disabled=blocker!==null;
        if(actionName==='BUY'){
          buy[side]={hidden:button.hidden,disabled:button.disabled,blocker};
          if(!button.disabled)displayedBuys.set(side,buyIntent(proposal));
          else displayedBuys.delete(side);
        }
        else button.textContent=proposal?`${actionName.replace('_',' ')}${actionName==='HOLD'?'':' & submit'} ${proposal.strength??'—'}/10 ${proposal.action==='BUY_MORE'?'EV':''}`:actionName;
      }
      if(action==='BUY'&&workflowMode()==='manual'&&validEntryRating(p?.strength)){
        const recommended=p.strength>=actionThreshold();
        byId(prefix+'EstimateBox')?.setAttribute('data-recommended',String(recommended&&!block));
        setText(prefix+'Candidate',recommended?'Recommended':'Not recommended');
      }else if(state.liveSyncEnabled===true){
        const chosen=selectedIntent?.side===side&&selectedIntent.action===p?.action&&p?.eligible&&['ARMED','SYNCING'].includes(privateStatus.kind);
        byId(prefix+'EstimateBox')?.setAttribute('data-recommended',String(!!chosen));
        setText(prefix+'Candidate',chosen?'Selected eligible action':'Estimate only');
      }
      if(selectedIntent?.side===side&&selectedIntent.action===p?.action){
        const label=p.action.replace('_',' ');
        setText('primarySignalLabel','Selected action');
        setText('recommendationTitle',p.action==='HOLD'?`HOLD ${side}`:p.eligible?`${label} ${side}`:`WAIT · ${label} ${side}`);
        setText('signal',`${label} ${side} · ${p.mode==='CLOSE'?'sell limit':p.mode==='BUY'?'buy limit':'no order limit'} ${Number.isFinite(p.limits?.recommendedCents)?p.limits.recommendedCents+'¢':'—'} · ${p.mode==='BUY'?'entry EV heuristic':p.mode==='CLOSE'?'exit value':'hold value'} ${p.strength??'unknown'}/10 · ${p.eligible?'fill eligible':'fill blocked; see action details'}`);
        setText('strengthNumber','Unrated');
      }
    }
    renderDecisionMath();
    renderManualOrder(model);
    captureManualUi(renderAt,buy,observation);
  }

  function currentEventView(){
    const snapshot=privateSnapshot,at=Date.parse(snapshot?.observedAt),now=Date.now();
    if(!receiptDisplayBinding(snapshot?.binding)||!Number.isFinite(at)||at>now||now-at>=5000
      ||at<Date.parse(state.observation.window.start)||now-Date.parse(state.observation.observedAt)>=5000)return null;
    if(snapshot.orders?.items?.some(row=>row.roundKey&&row.roundKey!==snapshot.binding.roundKey))return null;
    return snapshot;
  }
  function describeEvent(snapshot){
    const orders=snapshot?.orders,position=snapshot?.position;
    if(orders?.state!=='known'||!['held','none'].includes(position?.state))return 'Awaiting current event verification.';
    const parts=[position.state==='held'?'Open '+position.quantity+' '+position.side:orders.filledCloseQuantity?'Closed':'No open position'];
    if(orders.pendingEntryQuantity)parts.push(orders.pendingEntryQuantity+' pending entry');
    if(orders.pendingCloseQuantity)parts.push(orders.pendingCloseQuantity+' pending close');
    if(orders.submissionPendingQuantity)parts.push(orders.submissionPendingQuantity+' awaiting submission confirmation');
    if(orders.items?.some(r=>r.action==='BUY'&&['EXPIRED','CANCELED'].includes(r.status)&&r.filledQuantity===0))
      parts.push('No fill on canceled or expired entry');
    return parts.join(' · ')+'.';
  }
  function renderManualOrder(model){
    const identity=currentMarketReady()?positionIdentity():null,freshHeld=!!identity&&model?.position?.state==='held';
    if(!identity||retainedPosition?.identity!==identity)retainedPosition=null;
    const position=freshHeld?model.position:model?.purpose==='ratings_only'?null:retainedPosition?.position,held=position?.state==='held';
    if(byId('positionChoices'))byId('positionChoices').hidden=!held;
    if(byId('entryChoices'))byId('entryChoices').hidden=held;
    setText('positionModeStatus',freshHeld?`Managing ${position.side} · ${position.quantity} confirmed contracts`:'Position needs verification. Last confirmed holding shown; order actions are paused.');
    if(held&&(!freshHeld||!selectedIntent||selectedIntent.side!==position.side)){
      setText('primarySignalLabel','Position management');
      setText('recommendationTitle',freshHeld?`Manage ${position.side} position`:'Position needs verification');
      setText('signal',freshHeld?'Compare Buy more, Close out and Hold below.':'Waiting for a fresh matching position and order read.');
    }
    const money=value=>Number.isFinite(value)?`$${(value/100).toFixed(2)}`:'unknown';
    const options=freshHeld?model.sides[position.side]||[]:[];
    for(const action of ['BUY_MORE','CLOSE','HOLD']){
      const proposal=options.find(p=>p.action===action),id='held'+action;
      const p=Number.isFinite(proposal?.probability)?proposal.probability:null;
      setText(id+'Rating',proposal?.strength==null?'Rating unavailable':actionRatingText(proposal));
      renderStrengthGauge(id,proposal?.strength,proposal?.ratingLabel);
      const block=actionBlock(proposal,freshHeld);
      setText(id+'Availability',`${block?'Action unavailable · '+block.replaceAll('_',' '):action==='HOLD'?'Hold is available; no order is submitted':'Fill eligible'} · ${actionRatingText(proposal)}.`);
      const q=proposal?.quantity||0,limit=proposal?.limits?.recommendedCents;
      const detail=action==='BUY_MORE'?`Add ${q||'unverified'} contracts at ${money(limit)} each. Resulting exposure ${proposal?.resultingQuantity??'unknown'} contracts. Actual fees and total verified in review.`
        :action==='CLOSE'?`${q} available contracts. Gross proceeds ${money(Number.isFinite(limit)?q*limit:null)}. Estimated net profit/loss if filled: ${money(proposal?.netProfitCents)}. ${Number.isFinite(proposal?.netProfitCents)?'Verified cost basis and fees required.':'Entry basis or actual fees unavailable.'}`
        :`Estimated chance of this side winning: ${p===null?'unknown':(p*100).toFixed(1)+'%'}. Uncalibrated, as of ${providerStatus?.lastForecast?.inputAsOf||'unknown'}. Settlement payout if this side wins: ${money((position?.quantity||0)*100)}.`;
      setText(id+'Values',action==='BUY_MORE'?`${detail} ${entryValueText(proposal)}`:detail);
      const button=byId(id+'Select');if(button){button.disabled=block!==null;button.textContent=action==='HOLD'?'Hold':action==='CLOSE'?'Close & submit':'Buy more & submit';}
    }
    const review=manualStatus.review,ready=manualStatus.kind==='REVIEW_READY'&&!!review;
    if(byId('manualReviewCard'))byId('manualReviewCard').hidden=!review||manualStatus.kind==='AWAITING_RECEIPT';
    refreshReceiptDisplay();
    const receiptDetail=executionAttempt?.receiptDisplay?.text;
    setText('manualOrderStatus',manualStatus.kind==='AWAITING_RECEIPT'?actionBlockText('awaiting_receipt'):
      `Order preparation: ${manualStatus.kind.replaceAll('_',' ')}${manualStatus.reason?' · '+manualStatus.reason.replaceAll('_',' '):''}${receiptDetail?' · '+receiptDetail:''}`);
    const reviewedMarket=review&&state.observation&&review.binding?.roundKey===state.observation.roundKey?`${state.observation.title} · Target $${state.observation.threshold}`:'Previously reviewed market';
    const reviewTotal=review&&Number.isFinite(review.quantity)&&Number.isFinite(review.limitCents)&&Number.isFinite(review.feesCents)
      ?review.quantity*review.limitCents+(review.action==='CLOSE'?-review.feesCents:review.feesCents):null;
    const sizingReview=review?.sizing?`\n${review.sizing.policy.mode==='auto'?'Auto quantity · budget '+money(review.sizing.budgetCents):'Manual quantity'} · ${review.action==='CLOSE'?'Net proceeds':'Total cost'} ${money(reviewTotal)}`:'';
    setText('manualReviewTerms',review?`${reviewedMarket}\n${review.action.replaceAll('_',' ')} ${review.side||''} · ${review.quantity??'—'} contracts\nLimit ${money(review.limitCents)} · Fees ${money(review.feesCents)}${sizingReview}\n${review.timeInForce||'Time in force unknown'} · ${review.expiration||'Expiry unavailable'}`:'No order selected.');
    const eventView=currentEventView();
    setText('previousRoundOrders',describeEvent(eventView)+' '+(privateSnapshot?.previousRounds?.length?`${privateSnapshot.previousRounds.length} previous market(s) have an unresolved order or position. Settlement has not been verified.`:'No retained unresolved previous-market state.'));
    const submit=byId('submitManualOrder');if(submit){submit.disabled=!ready||!!privateMutation||state.enabled!==true||providerStatus?.safety?.state==='paused'||sourceRecoveryWaiting()||!manualWorkflowReady()
      ||review?.action==='BUY'&&!!reviewedBuyBlock(model?.sides?.[review.side]?.find(p=>p.action==='BUY'),review);submit.textContent=review?.action==='CANCEL'?'Confirm cancellation':'Submit order';}
    const orders=eventView?.orders?.state==='known'?eventView.orders.items||[]:[],orderList=byId('openOrderList');
    if(orderList?.replaceChildren){
      orderList.replaceChildren();
      for(const order of orders){
        const row=document.createElement('div'),label=document.createElement('p');
        label.textContent=`${order.side||''} ${order.action||''} · ${order.status} · ${order.quantity??'unknown'} contracts`;
        if(order.status==='PARTIALLY_FILLED')label.textContent+=' · '+order.filledQuantity+' filled · '+order.remainingQuantity+' pending';
        row.appendChild(label);
        if(['PENDING','PARTIALLY_FILLED'].includes(order.status)&&order.id){
          const button=document.createElement('button');button.textContent='Review cancellation';button.disabled=!!privateMutation||manualStatus.kind==='AWAITING_RECEIPT'||workflowStatus.purpose==='ratings_only'||providerStatus?.purpose==='ratings_only';
          button.addEventListener('click',()=>prepareCancellation(order.id));row.appendChild(button);
        }
        orderList.appendChild(row);
      }
    }
  }

  function renderFeedWatch(){
    const rows=byId('lagRows');
    if(!rows?.dataset||typeof rows.replaceChildren!=='function')return;
    const report=companion?.btcComparison,latest=report?.latest,at=Date.now();
    const recent=stamp=>{const age=at-Date.parse(stamp);return age>=0&&age<5000;};
    const priced=value=>Number.isFinite(value)&&value>0;
    const show=report?.status==='observing'&&recent(report.asOf)&&recent(latest?.eventObservedAt)
      &&recent(latest?.spotObservedAt)&&priced(latest.eventUsd)&&priced(latest.spotUsd);
    const reasons={ambiguous:'Multiple chart prices found.',missing:'Waiting for a labeled current price on the event chart.',
      stale:'Waiting for both prices to update.',crossWindow:'Waiting for a pair from one market.',inactive:'Waiting for Observer.'};
    const usd=n=>n.toLocaleString('en-US',{style:'currency',currency:'USD'});
    const local=stamp=>new Date(stamp).toLocaleTimeString();
    setText('feedStatus',show?'Latest paired observations':reasons[report?.reason]||'Waiting for paired prices…');
    byId('feedPrices').hidden=!show;
    setText('eventIndex',show?usd(latest.eventUsd):'');
    setText('indexTime',show?local(latest.eventObservedAt):'');
    setText('spotIndex',show?usd(latest.spotUsd):'');
    setText('spotTime',show?local(latest.spotObservedAt):'');
    const gap=show?Math.round((latest.eventUsd-latest.spotUsd)*100)/100:0;
    setText('feedGap',!show?'':gap===0?'Prices match to the cent.':'Event chart is '+usd(Math.abs(gap))+(gap>0?' above':' below')+' spot.');
    const sample=side=>{
      if(!Number.isSafeInteger(side?.count)||side.count<0)return '—';
      const r=side.correlation;
      return (side.count>=3&&Number.isFinite(r)&&Math.abs(r)<=1?r.toFixed(2):'—')+' ('+side.count+')';
    };
    const table=[0,1,3,5].map(minutes=>{
      const lag=Array.isArray(report?.lags)?report.lags.find(row=>row?.minutes===minutes):null;
      return [minutes?minutes+' min':'Same',sample(lag?.eventLeads),sample(lag?.spotLeads)];
    });
    if(rows.dataset.values!==JSON.stringify(table)){
      rows.replaceChildren(...table.map(values=>{
        const tr=document.createElement('tr');
        for(const value of values){const td=document.createElement('td');td.textContent=value;tr.append(td);}
        return tr;
      }));
      rows.dataset.values=JSON.stringify(table);
    }
    const excluded=report?.excluded;
    setText('excludedPairs',excluded?['missing','ambiguous','stale','crossWindow'].map(key=>
      (Number.isSafeInteger(excluded[key])?excluded[key]:'—')+' '+(key==='crossWindow'?'other window':key)).join(' · '):'');
    const watch=companion?.logWatch;
    const names={manual_start_mismatch:'Manual startup blocked',stale_data:'Data stale',incomplete_data:'Pair incomplete',
      recovery_fault:'Recovery failed',transport_fault:'Connection lost',log_unavailable:'Log unavailable'};
    const last=Array.isArray(watch?.recent)?watch.recent.at(-1):null;
    setText('alertsStatus',!Array.isArray(watch?.active)||!Number.isSafeInteger(watch.pending)?'Alert status unavailable.':watch.persistence!=='durable'?'Alert storage unavailable.':
      (watch.webhookEnabled?'Webhook on':'Local log only')+' · '+watch.active.length+' active · '+watch.pending+' queued');
    setText('alertsRecent',last&&Object.hasOwn(names,last.code)?names[last.code]+' · '+last.state+' · '+local(last.at)+' · '+last.delivery:'');
  }

  let cycleTableKey=null;
  const cycleDateTime=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',year:'numeric',
    hour:'numeric',minute:'2-digit',timeZoneName:'short'});
  function renderCycleChart(stats=companion?.btcCycleStats,checkedAt=companionCheckedAt){
    const plot=byId('cyclePlot');
    if(!plot)return;
    const points=stats?.points;
    const validSample=(percent,count)=>count===672&&Number.isInteger(percent)&&percent>=0&&percent<=100;
    const step=points?.length===169?5:points?.length===29?30:null;
    const valid=step!==null&&Array.isArray(points)
      &&points.every((p,i)=>p?.secondsLeft===870-i*step&&validSample(p.crossPercent,p.crossCount)&&validSample(p.winPercent,p.winCount))
      &&stats.recordedCycles===672;
    plot.hidden=!valid;
    if(!valid){
      setText('cycleStatus',checkedAt?'Observer chart unavailable.':'Waiting for Observer data…');
      return;
    }
    const clock=s=>Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
    const side=['YES','NO'].includes(stats.side)?stats.side:null;
    const index=points.findIndex(p=>p.secondsLeft===stats.checkpointSeconds);
    const live=side!==null&&index>=0;
    const current=points[index<0?Math.floor(points.length/2):index];
    const checkpoint=clock(current.secondsLeft)+' left'+(index<0?' · No active checkpoint':'');
    const readAt=new Date(checkedAt).toLocaleTimeString();
    const label=live?side+' side':(side||'YES')+' preview';
    setText('cycleStatus',label+' · '+checkpoint+' · Read '+readAt);
    const updated=byId('cycleUpdatedAt');
    const cutoff=Date.parse(stats.lastResultCycleEndAt);
    const hasResult=Number.isFinite(cutoff);
    setText('cycleUpdatedLabel',hasResult?'Last updated · Cycle closed ':'Last update time unavailable.');
    setText('cycleUpdatedAt',hasResult?cycleDateTime.format(cutoff):'');
    updated.hidden=!hasResult;
    if(hasResult)updated.dateTime=stats.lastResultCycleEndAt;
    else updated.removeAttribute('datetime');
    setText('cycleCoverage',stats.recordedCycles+' results per checkpoint');
    const exact=stats.plotPoints;
    const validHits=(hits,percent,count)=>Number.isInteger(hits)&&hits>=0&&hits<=count&&Math.round(100*hits/count)===percent;
    const exactPlot=Array.isArray(exact)&&exact.length===points.length&&exact.every((p,i)=>
      validHits(p?.crossHits,points[i].crossPercent,points[i].crossCount)&&validHits(p?.winHits,points[i].winPercent,points[i].winCount));
    const rate=(i,key)=>exactPlot?100*exact[i][key+'Hits']/points[i][key+'Count']:points[i][key+'Percent'];
    const labelRate=(i,key)=>(exactPlot?rate(i,key).toFixed(3):rate(i,key))+'%';
    const y=(i,key)=>Number((110-rate(i,key)).toFixed(6));
    const x=i=>Number((36+280*i/(points.length-1)).toFixed(6));
    byId('cycleMarker').setAttribute('d',live?'M'+x(index)+' 5V115':'');
    for(const key of ['cross','win']){
      const percent=key+'Percent',count=key+'Count';
      setText(percent,labelRate(index<0?Math.floor(points.length/2):index,key));
      setText(count,current[count]+' results');
      const path=points.map((_,i)=>(i?'L':'M')+x(i)+' '+y(i,key)).join('');
      byId(key+'Line').setAttribute('d',path);
      const dot=byId(key+'Dot');
      dot.setAttribute('r',live?4:0);
      if(live){
        dot.setAttribute('cx',x(index));
        dot.setAttribute('cy',y(index,key));
      }
    }
    const rows=byId('cycleRows');
    const tableKey=JSON.stringify([points,exactPlot?exact:null,live?current.secondsLeft:null]);
    if(!rows?.insertRow||cycleTableKey===tableKey)return;
    cycleTableKey=tableKey;
    rows.replaceChildren();
    const sample=(i,key)=>labelRate(i,key)+' ('+points[i][key+'Count']+')';
    for(const [i,p] of points.entries()){
      const row=rows.insertRow();
      if(live&&p===current)row.setAttribute('aria-current','true');
      row.insertCell().textContent=clock(p.secondsLeft);
      row.insertCell().textContent=sample(i,'cross');
      row.insertCell().textContent=sample(i,'win');
    }
  }

  function renderTradeHistory(){
    if(!byId('tradeHistory'))return;
    const book=workingBudgetBook,at=book?.validatedAt,now=Date.now();
    const verified=book?.schema==='app-owned-entry/v1'&&book.scope==='app-owned-entry'&&book.authority==='projection-only'
      &&Number.isSafeInteger(at)&&at>0&&at<=budgetBookReadAt&&budgetBookReadAt<=now;
    const stale=verified&&now-at>=60000;
    const estimate=verified&&!stale?globalThis.AutoPolicy?.estimateEvHistory?.(book.evHistory):null;
    setText('evSample',estimate
      ?estimate.wins+(estimate.wins===1?' win':' wins')+' · '+estimate.losses+(estimate.losses===1?' loss':' losses')
      :'—');
    setText('rollingRate',estimate?'Estimated win rate '+estimate.wins+'%':stale?'History needs refreshing':'History unavailable');
    function outcomes(sample,window){
      if(!sample?.settled)return 'No verified outcomes in the available sample.';
      const losses=sample.losses+(sample.losses===1?' loss':' losses');
      return sample.wins+(sample.wins===1?' win':' wins')+' · '+losses+' · '
        +Number((sample.actualRate*100).toFixed(1))+'% of '+sample.settled+' '+window;
    }
    const accountSample=estimate?book.evHistory:null;
    const checkedAt=accountSample?.checkedAt;
    const accountDate=Number.isSafeInteger(checkedAt)&&checkedAt>0&&checkedAt<=at
      ?' · History read '+new Date(checkedAt).toLocaleString():'';
    setText('evActual',accountSample?outcomes(accountSample,'settled account payouts')+accountDate:'Verified account sample unavailable.');
    setText('evCap',estimate?'Historical EV cap '+Number((estimate.evRate*100).toFixed(1))+'%':'');
    const appSample=verified&&!stale?globalThis.AutoPolicy?.validateEvHistory?.(book.appHistory):null;
    setText('appHistoryActual',appSample?outcomes(appSample,'settled app entries')+' · '+appSample.pending
      +' pending across app history · Latest 100 settled entries at most':'Verified app outcomes unavailable.');
    const latest=verified&&!stale&&book.realizedCycles?.[0];
    const realized=Number.isSafeInteger(latest?.netCents)&&Number.isFinite(Date.parse(latest.start))
      ?'Latest verified app cycle net after fees ('+new Date(latest.start).toLocaleString()+') '+(latest.netCents<0?'−':'')+'$'+(Math.abs(latest.netCents)/100).toFixed(2)+'.'
      :'Verified app-cycle net unavailable.';
    setText('appHistoryNet',realized);
    renderSubmissionIntervals(verified?book.submissionIntervals:null,verified?at:null,stale);
    const count=verified&&!stale?book.appReceiptsPending:null;
    setText('appReceiptStatus',(Number.isSafeInteger(count)&&count>0
      ?count+' app '+(count===1?'order awaits':'orders await')+' receipt verification.':''));
  }

  function renderWorkingBudget(){
    renderTradeHistory();
    const livePool=workingBudgetBook?.budget,pool=livePool||lastOwnPoolBudget?.budget;
    const receiptNotice=heldReceiptNotice(executionBook);
    setText('heldReceiptStatus',receiptNotice);
    if(byId('heldReceiptStatus'))byId('heldReceiptStatus').hidden=!receiptNotice;
    const poolStatus=ownPoolBusy?'Checking the declared app pool…':pool?.kind==='user-declared'
      ?`${livePool?'':'Last verified: '}App working pool $${(pool.declaredCapCents/100).toFixed(2)} · committed $${((pool.reservedCents+pool.debitedCents)/100).toFixed(2)} · available $${(pool.availableDeclaredCents/100).toFixed(2)}${workingBudgetBook?.reason?' · '+workingBudgetBook.reason.replaceAll('_',' '):''}. This is not a broker balance.`
      :workingBudgetBook?.reason==='declared_pool_required'?'Set the app working budget in Settings. This does not verify broker funds.':workingBudgetBook?.reason==='own_ledger_unavailable'?'App order history needs repair. Re-enrollment cannot clear existing commitments.':workingBudgetBook?.reason?`App orders held: ${workingBudgetBook.reason.replaceAll('_',' ')}.`:'App working pool has not been checked.';
    setText('ownPoolStatus',receiptNotice&&!ownPoolBusy?poolStatus+' '+receiptNotice:poolStatus);
    if(byId('ownPoolEnrollment'))byId('ownPoolEnrollment').hidden=!!pool;
    if(byId('ownPoolEnroll'))byId('ownPoolEnroll').disabled=ownPoolBusy||!!pool||workingBudgetBook?.reason!=='declared_pool_required'||workflowOwnsRun();
    if(byId('ownPoolSave')){
      byId('ownPoolSave').hidden=!pool;
      byId('ownPoolSave').disabled=ownPoolBusy||!livePool||!workingBudgetStopped();
    }
    if(pool&&shownOwnPoolCap!==pool.declaredCapCents){
      const input=byId('ownPoolBudget');
      if(input&&!dirtyInputs.has('ownPoolBudget'))input.value=(pool.declaredCapCents/100).toFixed(2);
      shownOwnPoolCap=pool.declaredCapCents;
    }
    const gate=!livePool?'Waiting for a verified working budget.':!workflowFresh()?'Checking whether the countdown has stopped.'
      :!workingBudgetStopped()?'Stop the countdown and wait for any submission to finish before saving.':'';
    const feedback=ownPoolSaveResult||(pool?gate:'');
    setText('ownPoolSaveStatus',feedback);
    if(byId('ownPoolSaveStatus'))byId('ownPoolSaveStatus').hidden=!feedback;
  }
  const marketDate=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',year:'numeric'});
  const observerDiagnosticFreshMs=5000;
  let verifiedObserverPair=null;
  function observerDisplayAgeLimit(connection) {
    const requested=state.intervalSeconds===undefined?1:state.intervalSeconds;
    return connection?.status==='connected'&&connection.generation&&connection.intervalSeconds===requested
      ? PublicRecords.observationFreshnessMs(connection.intervalSeconds) : null;
  }
  function observerReadAfter(value, confirmedAt, now) {
    const at=Date.parse(value);
    return at>confirmedAt&&at<=now;
  }
  function observerDisplayInputs(observation, spot, connection, maxAgeMs, now) {
    if(!connection)return {observation,spot};
    if(maxAgeMs===null)return {observation:null,spot:null};
    const confirmedAt=Date.parse(connection.at);
    const acquisition=observation?.acquisition;
    const currentMarket=acquisition?.generation===connection.generation
      &&[acquisition.capturedAt,acquisition.eventReadAt,observation.observedAt]
        .every(at=>observerReadAfter(at,confirmedAt,now));
    const btc=spot??(currentMarket?observation.spotContext:null);
    // A separate BTC read can arrive before the market book returns.
    const currentSpot=btc&&[btc.observedAt,btc.lastReadAt].every(at=>observerReadAfter(at,confirmedAt,now))
      &&(btc.lastReadAt!==acquisition?.spotReadAt||currentMarket);
    return {observation:currentMarket?{...observation,spotContext:null}:null,spot:currentSpot?btc:null};
  }
  function backgroundQuoteWait(now, sample, receipt) {
    const check=state.collectorDiagnostics||companion?.collectorDiagnostics;
    const cycle=sample?.cycleId??receipt?.cycleId,checked=Date.parse(check?.at);
    const incomplete=sample?sample.status==='incomplete'&&sample.spot?.result==='captured'&&sample.event?.result==='incomplete'
      :receipt?.diagnostics?.pairStatus==='incomplete'&&receipt.diagnostics.spotResult==='captured'
        &&receipt.diagnostics.eventResult==='incomplete';
    if(!incomplete||!Number.isSafeInteger(cycle)||cycle<1||check?.phase!=='title_guard'||check.titleCheck!=='book_unverified'
      ||!(checked<=now&&now-checked<observerDiagnosticFreshMs))return '';
    const issue=check.publicFeedReason==='quote_missing'?'Market is missing a bid or ask.'
      :check.publicFeedReason==='reader_unavailable'?'Waiting for the market feed.':'';
    return issue?'Check '+cycle+' · BTC received. '+issue:'';
  }
  function renderObservationHealth(observation, bound, {status,quotes,eventSource,btcSource,maxAgeMs}, now) {
    const connection=state.observerConnection,remote=companion?.observerConnection;
    const opened=connection?.status==='connected'?Date.parse(connection.at):NaN;
    const sample=state.acquisitionDiagnostics;
    const checked=Date.parse(sample?.at);
    const recentDiagnostic=at=>at<=now&&now-at<observerDiagnosticFreshMs;
    const recent=at=>maxAgeMs!==null&&PublicRecords.observationTimeFresh(at,now,maxAgeMs);
    const currentCheck=checked>opened&&sample?.generation===connection?.generation;
    const freshCheck=currentCheck&&(maxAgeMs===null?recentDiagnostic(checked):recent(checked));
    const receipt=!connection&&remote?.connected===true&&remote.lastReceiptStale!==true
      &&recentDiagnostic(Date.parse(remote.lastReceipt?.at))?remote.lastReceipt:null;
    const pair=status.acquisition;
    const scope=bound&&maxAgeMs!==null&&pair?.generation===connection?.generation&&JSON.stringify([
      state.collectorCommandId,state.eventTabId,state.spotTabId,opened,connection.generation,connection.intervalSeconds,
      observation.exchangeContractId,PublicRecords.contractFingerprint(observation)]);
    if(!scope||verifiedObserverPair?.scope!==scope)verifiedObserverPair=null;

    let transport='No fresh connection',detail='Waiting for Observer connection',healthy=false;
    if(state.enabled!==true){
      transport='Stopped';detail='';
    }else if(connection?.status==='disconnected'||!connection&&remote?.connected===false){
      transport='Disconnected';detail='No live connection';
    }else if(recentDiagnostic(opened)||freshCheck||receipt){
      transport='Connected';
      if(!bound)detail=backgroundQuoteWait(now,freshCheck?sample:null,receipt)||'Finding current market';
      else if(maxAgeMs===null)detail='Waiting for verified Observer cadence';
      else if(!pair)detail='Waiting for a fresh matching pair';
      else if(eventSource.status!=='fresh')detail=eventSource.status==='stale'?'Market data stale':'Market data unavailable';
      else if(btcSource.status!=='fresh')detail=btcSource.status==='stale'?'BTC spot stale':'BTC spot unavailable';
      else if(quotes.YES.status!=='fresh'||quotes.NO.status!=='fresh'){
        detail=['YES','NO'].filter(side=>quotes[side].status!=='fresh')
          .map(side=>`${side} quotes ${quotes[side].status==='stale'?'stale':'incomplete'}`).join(' · ');
      }else{
        const captured=Date.parse(pair?.capturedAt);
        const eventRead=Date.parse(pair?.eventReadAt),spotRead=Date.parse(pair?.spotReadAt);
        const windowStart=Date.parse(observation.window.start);
        // The worker writes diagnostics after the capture. A retained observation cannot renew this proof.
        const accepted=scope&&status.liveUsable&&state.collectorReadyCommandId===state.collectorCommandId&&pair?.cycleId>0
          && freshCheck&&sample.status==='paired'&&sample.generation===pair?.generation&&sample.cycleId===pair?.cycleId
          && captured>=checked&&recent(captured)&&eventRead>=windowStart&&spotRead>=windowStart
          && [quotes.YES,quotes.NO].every(quote=>Date.parse(quote.observedAt)>opened)
          && eventRead>=checked&&spotRead>=checked&&eventRead<=captured&&spotRead<=captured;
        detail='Waiting for a fresh matching pair';
        if(accepted){
          const previous=verifiedObserverPair;
          if(!previous||pair.cycleId>previous.cycleId&&captured>previous.captured&&eventRead>previous.eventRead&&spotRead>previous.spotRead){
            // The prior pair proves progress even when a full sampling interval has elapsed.
            verifiedObserverPair={scope,cycleId:pair.cycleId,captured,eventRead,spotRead,advancing:!!previous,
              spotPrice:status.spotContext.price,yes:`${quotes.YES.bid}¢ bid / ${quotes.YES.ask}¢ ask`,
              no:`${quotes.NO.bid}¢ bid / ${quotes.NO.ask}¢ ask`,eventUpdatedAt:status.sourceHealth.lastSourceUpdateAt,
              spotUpdatedAt:status.spotContext.lastSourceUpdateAt};
          }
          const verified=verifiedObserverPair;
          if(verified.cycleId===pair.cycleId&&verified.captured===captured&&verified.eventRead===eventRead&&verified.spotRead===spotRead){
            if(verified.advancing){
              observationError='';
              healthy=true;
              detail=`Fresh paired prices · ${ageLabel(pair.capturedAt)}`;
            }else detail='Waiting for the next matching pair';
          }
        }
      }
    }
    const retained=!healthy&&verifiedObserverPair?.advancing?verifiedObserverPair:null;
    if(retained)detail+=` · Last verified pair · ${ageLabel(new Date(retained.captured).toISOString())}`;
    setText('observationStatus',transport);
    setText('observationDataStatus',observationError||detail);
    return {healthy,retained:retained&&recent(retained.captured)&&recent(Date.parse(retained.eventUpdatedAt))
      &&recent(Date.parse(retained.spotUpdatedAt))?retained:null};
  }
  function marketCheckLabel(check){
    switch(check){
      case 'heading_missing':return 'Waiting for the BTC market heading.';
      case 'heading_conflict':return 'The market heading does not match the BTC event.';
      case 'heading_ambiguous':return 'Multiple market headings found.';
      case 'about_unverified':return 'Waiting for verified settlement terms.';
      case 'book_unverified':return 'Waiting for fresh market quotes for this contract.';
      case 'split_heading':return 'Market name and time shown separately.';
      case 'tab_title':return 'Market time read from the tab title.';
      default:return '';
    }
  }
  function readPanelObservation(maxAgeMs) {
    try {
      return state.observation?PublicRecords.sanitizeObservation(state.observation,maxAgeMs):null;
    } catch {
      return null;
    }
  }
  function render() {
    renderWorkingBudget();
    renderAutomation();
    renderShadow();
    renderResearch();
    setText('primarySignalLabel','Jev research signal');
    const observation = readPanelObservation();
    const spot = PublicRecords.sanitizeSpot(state.spot);
    let renderAt;
    const status = PublicRecords.snapshot(observation, spot, state.enabled !== true,
      state.logStatus || 'unknown', renderAt=Date.now());
    const displayMaxAgeMs=observerDisplayAgeLimit(state.observerConnection);
    const displayObservation=displayMaxAgeMs===null?observation:readPanelObservation(displayMaxAgeMs);
    const displaySpot=displayMaxAgeMs===null?spot:PublicRecords.sanitizeSpot(state.spot,displayMaxAgeMs);
    const displayInputs=observerDisplayInputs(displayObservation,displaySpot,state.observerConnection,displayMaxAgeMs,renderAt);
    const displayStatus=PublicRecords.snapshot(displayInputs.observation,displayInputs.spot,state.enabled!==true,
      state.logStatus||'unknown',renderAt,displayMaxAgeMs??undefined);
    const eventSource=sourceDisplay(displayStatus.sourceHealth,renderAt,displayMaxAgeMs);
    const btcSource=sourceDisplay(displayStatus.spotContext,renderAt,displayMaxAgeMs);
    const liveQuotes=PublicRecords.quoteStatuses(observation,Date.now(),5000);
    const observedQuotes=PublicRecords.quoteStatuses(displayInputs.observation,renderAt,displayMaxAgeMs??5000,displayMaxAgeMs!==null);
    const issued = providerStatus?.lastForecast;
    const displayIssued = issued || providerStatus?.lastSuccessfulForecast;
    const displayEstimate = globalThis.Estimates?.buildEstimate(displayIssued) || null;
    const displayForecast = displayEstimate ? displayIssued : null;
    const localMatch = issued && issued.roundKey === observation?.roundKey
      && (issued.contractFingerprint||PublicRecords.contractFingerprint(issued.inputObservation)) === PublicRecords.contractFingerprint(observation);
    const marketReady=currentMarketReady(),analysisMarketBound=currentObservationBound(observation);
    const findingMarket=state.enabled===true&&!analysisMarketBound;
    const quoteDisplayBound=currentObservationBound(displayObservation,renderAt);
    const findingDisplayMarket=state.enabled===true&&!quoteDisplayBound;
    const start=Date.parse(displayObservation?.window?.start),end=Date.parse(displayObservation?.window?.end);
    const clockWindow=start<=renderAt&&renderAt<end?displayObservation.window:null;
    const displayEvent=quoteDisplayBound&&clockWindow?displayObservation:null;
    const displayTargetPrice=displayEvent&&displayStatus.threshold?'$'+displayStatus.threshold:null;
    const eventLabel=displayEvent?marketDate.format(start)+' · '+displayEvent.title
      :findingDisplayMarket?'Waiting for the current BTC window':'Current BTC event unavailable';
    if(renderAt>=end)eventSource.status='expired';
    const ratings=ratingsRun(observation);
    const ratingsMode=workflowStatus.mode==='auto'?'Auto':'Manual';
    const valid = !pendingJevAction && !stopRequested && marketReady && analysisMarketBound && providerStatus?.running && providerStatus?.configured
      && providerReachable && Date.now()-providerCheckedAt < 3000 && status.liveUsable
      && (ratings||providerStatus?.safety?.state!=='paused') && localMatch && Date.now() < Date.parse(issued.expiresAt);
    const rec = valid&&!ratings ? providerStatus.recommendation : null;
    const proposedSide=rec?.side || rec?.action?.split(' ')[1];
    const researchEntryOpen=(!entryChange||entryChange.confirmed)&&PublicRecords.researchEntryAllowed(entryStatus,observation?.roundKey,{running:!!valid,now:Date.now()});
    const entryProposal=valid?Object.values(actionProposals()?.sides||{}).flat().filter(p=>p.action==='BUY'&&p.eligible&&Number.isFinite(p.limits?.recommendedCents))
      .sort((a,b)=>b.entryTradingNetCents/b.quantity-a.entryTradingNetCents/a.quantity)[0]:null;
    const belowWarning=entryProposal&&workflowMode()==='manual'&&entryProposal.strength<actionThreshold();
    const entryCandidate=entryProposal?.side||(!globalThis.Proposals&&rec?.action?.startsWith('BUY ')&&researchEntryOpen&&liveQuotes[proposedSide]?.askStatus==='fresh'?proposedSide:null);
    const estimate = globalThis.Estimates?.buildEstimate(issued) || null;
    const side = issued?.recommendation?.side || issued?.inputObservation?.pairs?.[0]?.side || 'YES';
    const target = estimate?.targets?.[side];
    const displaySide = displayForecast?.recommendation?.side || displayForecast?.inputObservation?.pairs?.[0]?.side || 'YES';
    const displayTarget = displayEstimate?.targets?.[displaySide];
    const cents = value => Number.isFinite(value) ? `${Number(value.toFixed(2))}¢` : '—';
    const states=[];
    if (estimate) {
      if (!providerReachable) states.push('provider unavailable');
      else if (!providerStatus?.running) states.push('Jev paused');
      if (state.enabled!==true) states.push('observations stopped');
      if (estimate.roundKey!==observation?.roundKey) states.push('previous round');
      else if (!localMatch) states.push('contract terms changed');
      if (Date.now()>=Date.parse(estimate.expiresAt)) states.push('expired');
      if (!status.liveUsable) states.push('live source evidence incomplete');
      if (issued?.researchOnly) states.push('image research only');
      if(!researchEntryOpen){
        if (entryStatus?.state==='filled') states.push('entry already reported');
        else if (entryStatus?.state!=='none') states.push('entry state unknown');
        if (entryStatus?.hold!==false) states.push('entry held');
      }
      if (target?.observedAskCents==null) states.push('original ask missing');
      else if (target.freshAtInput===false) states.push('original side quote was stale');
      else if (target.maximumCents==null || target.observedAskCents>target.maximumCents) states.push('original ask above maximum');
      if (!rec?.action?.startsWith('BUY') && issued?.recommendation?.action==='WAIT') states.push('model/policy WAIT');
    }
    const currentProvider = providerReachable && (isSettings || Date.now()-providerCheckedAt < 3000);
    const providerFailure=currentProvider?providerFailureView():null;
    const contextWaiting = currentProvider && providerStatus?.running===true && providerStatus.contextStatus?.status==='unavailable';
    const observationAge=Date.now()-Date.parse(observation?.observedAt);
    const headerReady=displayEvent&&displayStatus.spotContext&&analysisMarketBound&&currentMarketReady()
      &&observationAge>=0&&observationAge<5000&&PublicRecords.sourceFresh(status.spotContext,Date.now());
    const price=Number(status.spotContext?.price?.replace(/[$,]/g,'')),threshold=Number(status.threshold?.replace(/,/g,''));
    const relation=headerReady&&Number.isFinite(price)&&Number.isFinite(threshold)?price>threshold?'above':price<threshold?'below':'equal':'unknown';
    setText('headerTarget',displayTargetPrice?'Round target '+displayTargetPrice:'Round target unavailable');
    setText('headerSpotPrice',displayStatus.spotContext?.price||'BTC price unavailable');
    setText('headerRelation',relation==='above'?'↑ Above target':relation==='below'?'↓ Below target':relation==='equal'?'At target':'Comparison unavailable');
    byId('headerPriceComparison')?.setAttribute('data-relation',relation);
    setText('headerPriceAge',displayStatus.spotContext?`Captured ${ageLabel(displayStatus.spotContext.observedAt)} · source ${btcSource.status} · ${displayStatus.spotContext.observedAt} · ${eventLabel}`:'BTC observation unavailable. '+eventLabel);
    const card = byId('recommendationCard');
    if (card) card.style.order = '0';
    const recovering=sourceRecoveryWaiting()||workflowRecovering();
    const stopped = currentProvider && providerStatus?.running===false&&!recovering;
    const pendingLabel=pendingJevAction==='stop'?'Stopping Jev…':pendingJevAction==='disconnect'?'Disconnecting Jev…'
      :pendingJevAction==='start'?'Starting Jev…':null;
    setText('recommendationTitle', pendingLabel ? pendingLabel
      : recovering && !contextWaiting ? 'Paused — recovering data' : stopped ? 'Stopped — waiting for Jev' : stopRequested ? 'Stop not confirmed' : providerFailure ? providerFailure.title : contextWaiting ? 'Waiting for usable input' : findingMarket ? 'Finding current market' : belowWarning ? 'Not recommended' : entryCandidate ? `BUY ${entryCandidate}` : issued ? 'WAIT' : displayForecast ? 'Waiting for next forecast' : 'No prediction');
    const safety=providerStatus?.safety,latched=!!safety?.incidentId&&safety.state==='paused';
    const manualRepair=manualRepairAvailable();
    const startLabel=latched?'Resume Jev after repair':providerFailure?.manual?'Retry Jev recommendations':'Start Jev recommendations';
    setText('toggleJev',pendingJevAction==='stop'?'Pausing Jev recommendations…':stopUnconfirmed?'Retry Jev pause':recovering?'Recovering Jev…':providerFailure?.manual?startLabel:pendingJevAction==='start'||providerStatus?.running ? 'Pause Jev recommendations' : startLabel);
    for(const id of ['toggleJev','startJev','settingsStartJev']){
      if(id!=='toggleJev')setText(id,recovering?'Recovering Jev…':latched?'Resume Jev after repair':'Start Jev');
      if(byId(id))byId(id).disabled=keyBusy||recovering||pendingJevAction==='stop'||pendingJevAction==='disconnect'||latched&&!safety.resumeAvailable&&!manualRepair&&!(id==='toggleJev'&&ratings);
    }
    setText('safetyStatus',workflowStatus.purpose==='ratings_only'&&workflowStatus.state==='running'?ratingsMode+' ratings are running. '+ratingsBuyHold().text+'.':recovering?'Paused — recovering data; this run resumes automatically when fresh inputs are verified.':latched?`Jev auto-paused: ${(safety.reasons||[]).join(', ').replaceAll('_',' ')}. ${manualRepair?'Current inputs are ready. Resume rechecks order eligibility for Manual.':safety.resumeAvailable?'Inputs recovered. Review the status, then Resume when ready.':'Waiting for healthy inputs; no automatic restart.'} Repair handoff: ${safety.incidentDelivery?.state||'not configured'}.`
      :safety?.state==='syncing'?'Waiting for verified current market inputs.':'');
    if(byId('safetyStatus'))byId('safetyStatus').hidden=!recovering&&!latched&&safety?.state!=='syncing';
    setText('toggleObservations',state.enabled===true?'Stop Observer':'Start Observer');
    if(byId('toggleObservations'))byId('toggleObservations').disabled=!stateLoaded||!!observationAction;
    for(const viewSide of ['YES','NO']){
      const prices=estimate?.targets?.[viewSide],prefix=viewSide.toLowerCase();
      setText(prefix+'Minimum',valid?cents(prices?.lowOfferCents):'—');setText(prefix+'Recommended',valid?cents(prices?.preferredCents):'—');setText(prefix+'Maximum',valid?cents(prices?.maximumCents):'—');
      const original = displayEstimate?.targets?.[viewSide];
      setText(prefix+'HistoricalLimits',`Original ${viewSide} targets: low ${cents(original?.lowOfferCents)}, preferred ${cents(original?.preferredCents)}, maximum ${cents(original?.maximumCents)}.`);
      setText(prefix+'EstimateAge',prices?.observedAt?`${prices.quoteKind==='implied'?`Implied from ${prices.sourceSide}; not executable`:'Observed original quote'} · ${prices.sourceProvenance || 'legacy observation'} · ${prices.observedAt}${prices.freshAtInput?'':' · stale/conflicting at input'}`:'Original quote unknown');
      const chosen=entryCandidate===viewSide;
      byId(prefix+'EstimateBox')?.setAttribute('data-recommended',String(chosen));
      setText(prefix+'Candidate',chosen?'Recommended side':'Estimate only');
    }
    const comparable=['YES','NO'].filter(value=>Number.isFinite(displayEstimate?.targets?.[value]?.scenarioNetEdgeCents));
    const best=comparable.length===2 ? displayEstimate.targets.YES.scenarioNetEdgeCents===displayEstimate.targets.NO.scenarioNetEdgeCents ? 'Equal' : displayEstimate.targets.YES.scenarioNetEdgeCents>displayEstimate.targets.NO.scenarioNetEdgeCents?'YES':'NO' : null;
    setText('comparisonStatus',best?`${best==='Equal'?'Equal original scenario value':`${best} has better estimated original scenario value`}. YES ${cents(displayEstimate.targets.YES.scenarioNetEdgeCents)}, NO ${cents(displayEstimate.targets.NO.scenarioNetEdgeCents)}. Observed or labeled implied asks; hypothetical opening fee. This comparison is not an eligible BUY or fill guarantee.`:'Both original scenario values unavailable.');
    const candidateLimit=cents(entryProposal?entryProposal.limits.recommendedCents:estimate?.targets?.[entryCandidate]?.preferredCents);
    setText('proposalLimit',candidateLimit);
    setText('strengthNumber','Unrated');
    const displayStates = issued ? states : ['historical only; not actionable',
      ...(displayEstimate?.roundKey!==observation?.roundKey?['previous round']:[]),
      ...(Date.now()>=Date.parse(displayEstimate?.expiresAt)?['expired']:[])];
    setText('estimateState', displayEstimate ? `Last estimate · ${displayStates.length?displayStates.join(' · '):'current inputs match'} · forecast strength ${displayEstimate.strength}/10 · ${displayEstimate.inputAsOf} · expires ${displayEstimate.expiresAt}` : 'No original estimate available');
    setText('estimateQuote', displayEstimate ? `${displaySide} ${displayTarget?.quoteKind || 'unknown'} original quote ${displayTarget?.observedAt || 'time unknown'}: bid ${cents(displayTarget?.quoteBidCents)}, ask ${cents(displayTarget?.quoteAskCents)}; ${displayTarget?.freshAtInput===false?'stale/conflicting at forecast input; offers unavailable.':`scenario net at that ask ${cents(displayTarget?.scenarioNetEdgeCents)}.`}` : 'Original quote unavailable');
    setText('proposalStatus',entryProposal?`${entryProposal.side} · Current entry candidate at ${candidateLimit}. All gates still apply.`
      :entryCandidate?`${entryCandidate} preferred target from the original estimate. Research only.`
      :estimate?'WAIT · historical analysis only. No eligible current entry.':'No eligible current proposal.');
    setText('jevControlStatus', jevControlError || (!currentProvider&&companionStartupMessage()) || providerFailure?.detail || (contextWaiting ? 'Jev is waiting for usable input. New predictions resume when a valid context is available.' : providerStatus?.running ? 'Jev is running; observations and current-data checks still apply.' : 'Jev is paused or disconnected.'));
    setText('observerControlStatus',state.enabled!==true
      ? !pendingJevAction && !stopUnconfirmed && currentProvider && providerStatus?.running===false ? 'Observations stopped. Jev is stopped too.'
        : 'Observations stopped locally. Jev stop is unconfirmed.'
      : 'Observations can collect history while Jev is stopped.');
    const observerHealth=renderObservationHealth(displayObservation,quoteDisplayBound,{status:displayStatus,quotes:observedQuotes,
      eventSource,btcSource:displaySpot&&displayInputs.spot?btcSource:{status:'missing'},maxAgeMs:displayMaxAgeMs},renderAt);
    setText('jevStatus', !currentProvider ? 'Unavailable' : !providerStatus?.configured ? 'Not connected'
      : `${ratings?'Running · ratings only':recovering&&!contextWaiting?'Paused — recovering':latched?'Auto-paused':providerFailure?providerFailure.title:contextWaiting?'Waiting for usable input':providerStatus.running ? 'Running' : 'Stopped'} · ${Market.intervalSeconds(providerStatus.settings?.intervalSeconds,15)}s`);
    setText('lastSuccess', displayForecast ? `Last forecast ${displayForecast.inputAsOf} · ${ageLabel(displayForecast.inputAsOf)}${!valid?' · historical only':''}` : 'No successful forecast yet');
    setText('providerChecked', Number.isFinite(providerCheckedAt)
      ? `Session last checked ${new Date(providerCheckedAt).toISOString()}` : 'Session has not been verified');
    setText('usageCalls', providerStatus?.calls ?? '—');
    const session=providerStatus?.analysisSession;
    setText('analysisSessionStatus',session?`${session.limit===0?'Unlimited':`${Math.min(session.elapsedWindows||0,session.limit)}/${session.limit}`} elapsed windows · ${session.phase}${session.firstPartial?' · initial window partial':''}. Observations continue independently.`
      :'Round limit requires the updated companion; no automatic session-stop claim.');
    setText('usageCost', providerStatus?.reportedCost == null ? 'Unknown' : new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:6}).format(providerStatus.reportedCost));
    setText('contextSize', providerStatus?.contextBytes == null ? 'Unknown' : `${providerStatus.contextBytes} bytes`);
    setText('sessionState', !currentProvider ? 'Companion unavailable; session state unverified.'
      : providerStatus?.configured ? 'Key configured for this session. Saving a key keeps requests stopped. Disconnect clears this RAM session; forgetting a saved key is separate.'
        : 'No key configured. Saving a key keeps requests stopped.');
    const savedKey=providerStatus?.savedKey,persistenceAvailable=currentProvider && savedKey?.supported===true;
    if(byId('rememberKey'))byId('rememberKey').disabled=keyBusy||!persistenceAvailable;
    if(byId('forgetSavedKey'))byId('forgetSavedKey').disabled=keyBusy||!persistenceAvailable;
    if(byId('saveKey'))byId('saveKey').disabled=keyBusy||!providerReachable||Date.now()<providerCheckedAt||Date.now()-providerCheckedAt>=3000;
    setText('savedKeyStatus',!currentProvider?'Saved-key status unavailable; refresh connection status.'
      :!persistenceAvailable?'Protected key storage unavailable. Update the companion if this option is needed; RAM-only Save remains available.'
      :savedKey.reason==='restore_failed'?'Saved-key restore failed. No usable saved key was loaded. Enter a replacement or forget the saved copy.'
      :savedKey.reason==='save_failed'?'Protected save failed. A previous saved copy may still exist. Refresh before replacing or forgetting it.'
      :savedKey.saved?'A key is saved in protected storage on this computer. Restored sessions start stopped. Forget removes the saved copy; Disconnect clears the current RAM session.'
      :'No usable saved key reported. Forget can remove any saved copy. Remember is optional and off by default.');
    hydrateSettings();
    const recommendedSide = rec?.side || rec?.action?.split(' ')[1];
    const recommendedTarget = entryProposal?.limits?.recommendedCents??estimate?.targets?.[recommendedSide]?.preferredCents;
    const reasonLabels={ask_above_maximum:'the observed ask exceeds the maximum limit',better_scenario_other_side:'the other observed side has better estimated scenario value',
      missing_quotes:'a fresh observed quote is missing',model_wait:'Jev recommends waiting',no_positive_maximum:'no positive limit remains after the fee and margin scenario',
      incomplete:'current inputs are incomplete',strength_watch:'Jev watch signal at advisory strength 6/10. See Buy cards for eligibility.',strength_below_watch:'strength is below the watch threshold',
      entry_already:'an entry is already reported for this round',entry_hold:'research entries are paused',entry_unknown:'the entry state is unknown',image_research:'image research does not establish an executable quote'};
    const policyReasons=[...new Set([...(rec?.reasonCodes || []),...(providerStatus?.estimateValidity?.reasonCodes || [])]
      .map(code=>reasonLabels[code]).filter(Boolean))];
    const waitReason=!providerReachable?'Jev connection unavailable':!providerStatus?.configured?'Jev not connected'
      :state.enabled!==true?'observations stopped':!issued?displayForecast?'waiting for next fresh forecast; previous result is historical only':'waiting for first forecast'
      :!localMatch?'market inputs changed; waiting for next forecast'
      :Date.now()>=Date.parse(issued.expiresAt)?'forecast expired; waiting for next forecast'
      :!status.usable?'current observations incomplete or stale'
      :rec?.action?.startsWith('BUY ')&&liveQuotes[proposedSide]?.askStatus!=='fresh'?'current observed quote exceeds 5s; waiting for a fresh reading'
      :!researchEntryOpen?'research entry is held or unknown'
      :policyReasons.length?policyReasons.join('; ')
      :'Jev/policy recommends waiting; no eligible entry';
    setText('signal', pendingJevAction==='stop' ? 'Stopping Jev; no new requests from this panel.'
      : stopped ? 'Stopped — waiting for Jev'
      : stopRequested ? 'Stop not confirmed; new requests are blocked in this panel.'
      : findingMarket ? 'Finding current market; Jev is waiting for a verified current BTC window.'
      : ratings?`${ratingsMode} research is running. ${ratingsBuyHold().text}.`
      : belowWarning?`${entryCandidate} · ${entryProposal.strength}/10 · Below the Manual minimum.`
      : entryCandidate
      ? `BUY ${entryCandidate} · recommended target ${cents(recommendedTarget)} · ${entryProposal?entryProposal.strength+'/10 entry EV heuristic':'Jev advisory only'}`
      : `WAIT · ${waitReason}`);
    setText('provider', providerStatus?.configured
      ? `Jev ~typesafe/jev-latest ${providerStatus.state} · key configured in companion RAM` : 'Provider not connected · no model prediction');
    const meter = document.getElementById('strengthMeter');
    if (meter) meter.hidden = true;
    setText('strengthLabel','Accuracy confidence: not established. Verified historical forecast accuracy is not integrated.');
    setText('entryGate',entryChange&&!entryChange.confirmed?'Research acknowledgement unconfirmed. Entry actions are blocked. Private position and order checks remain required.':entryStatus?.origin==='default'
      ?`Account state unknown. Research ${researchEntryOpen?'enabled for this running session':'waits for a current running session'}. Private position and order checks remain required.`
      :`Research acknowledgement: ${entryStatus?.state || 'unknown'} · hold ${entryStatus?.hold !== false}. Account position and orders still require private verification.`);
    setText('forecastDetails', displayForecast
      ? `${!valid?'Historical only. ':''}Jev advisory strength ${displayForecast.strength}/10 is informational only. Last issued uncalibrated pYES ${displayForecast.probabilityYes}; action confidence is separate. `
        + `Input asOf ${displayForecast.inputAsOf}; expires ${displayForecast.expiresAt}. `
        + `Forecast scenario: 2¢ fee + 3¢ margin. Actual order fees and your running-cost allowance are checked separately.` : 'No experimental outcome forecast issued.');
    setText('cadenceMode',companion?.observerConnection?.connected
      ?'Background observer connected. Closing this panel does not pause observations or Jev.'
      :'Background connection unavailable. Live actions wait for paired source evidence.');
    const retained=observerHealth.retained;
    const pairedDetail=retained?` Last verified pair · BTC ${retained.spotPrice} · YES ${retained.yes} · NO ${retained.no}`
      +` · Market update ${ageLabel(retained.eventUpdatedAt)} · BTC update ${ageLabel(retained.spotUpdatedAt)}.`:'';
    setText('sourceHealth',`Event source: ${eventSource.status} · BTC source: ${btcSource.status}. ${observerHealth.healthy?'Fresh paired data.'
      :displayStatus.liveMissing?.join(', ')||'Current pair unverified.'}${pairedDetail}`);
    const image = providerStatus?.screenshot;
    setText('screenshotStatus', `About / settlement terms image: ${!currentProvider ? 'availability unverified'
      : image?.available ? 'temporarily available in session memory'
        : image?.optedIn ? image.reason || 'waiting for an eligible visible public region' : 'off'}. `
      + `Incomplete scans ${providerStatus?.incompleteScans?.numerator || 0}/${providerStatus?.incompleteScans?.denominator || 0}. `
      + `${captureStatus} This image does not establish current quotes. Legend ranges remain unavailable.`);
    setText('event', displayEvent?.title || eventLabel);
    setText('eventUrl', displayEvent?.sourceUrl || 'Event URL unavailable');
    if (clockWindow) {
      const seconds = Math.ceil((end-renderAt)/1000);
      setText('countdown', `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`);
      setText('window', `UTC ${clockWindow.start} to ${clockWindow.end} · ${seconds}s remaining`);
    } else {
      setText('countdown', '—');
      setText('window', 'Verified UTC window unavailable');
    }
    const selected = displayStatus.selectedQuote;
    setText('spotPrice', displayStatus.spotContext?.price || 'Unavailable');
    setText('targetPrice', displayTargetPrice || 'Unavailable');
    const displayQuotes={};
    for (const side of ['YES','NO']) {
      const quote=observedQuotes[side],captured=Date.parse(quote?.observedAt);
      const currentQuote=displayMaxAgeMs===null||observerReadAfter(quote?.observedAt,Date.parse(state.observerConnection.at),renderAt);
      const pair=quoteDisplayBound&&currentQuote&&captured>=start&&captured<end&&captured<=renderAt?quote:null;
      if(pair)displayQuotes[side]=pair;
      setText(side.toLowerCase()+'Bid', pair?.bid == null ? '—' : `${pair.bid}¢`);
      setText(side.toLowerCase()+'Ask', pair?.ask == null ? '—' : `${pair.ask}¢`);
      setText(side.toLowerCase()+'QuoteStatus',!quoteDisplayBound?'Refreshing current market; earlier readings remain in history.':pair
        ? `Quote capture ${pair.status} · ${ageLabel(pair.observedAt)} · ${pair.observedAt} · ${pair.provenance==='companion-public-book'?'Robinhood public book · current market verified':pair.provenance==='page-public-feed'?'Robinhood public feed · page corroborated':pair.provenance==='visible-dom'?'observed DOM':'legacy observation'}. Event source ${eventSource.status} · last update ${eventSource.update}.`
        : `No actual ${side} quote captured for this market.`);
    }
    const liveSelected=selected&&displayQuotes[selected.side]?.status==='fresh'?selected:null;
    const diagnostics=state.collectorDiagnostics || companion?.collectorDiagnostics;
    const checkAge=renderAt-Date.parse(diagnostics?.at);
    const titleCheck=marketCheckLabel(diagnostics?.titleCheck);
    const captureIssue=findingDisplayMarket&&checkAge>=0&&checkAge<5000&&['event','title_guard'].includes(diagnostics?.phase)
      &&['heading_missing','heading_conflict','heading_ambiguous','about_unverified','book_unverified'].includes(diagnostics.titleCheck)
      ?titleCheck:'';
    setText('quote', !quoteDisplayBound?captureIssue||'Refreshing current market.':liveSelected
      ? `${selected.side} · Bid ${selected.bid}¢ · Ask ${selected.ask}¢ · Target $${displayStatus.threshold}`
      : displayQuotes.YES?.status==='fresh'&&displayQuotes.NO?.status==='fresh'
        ? 'Both YES and NO quotes observed; no single selected side.'
        : 'No fresh side selected; retained quotes are labeled with their age.');
    setText('quoteContextStatus',companion?.capabilities?.currentQuoteEstimates
      ? 'Jev receives captured sides plus separately labeled live estimates; implied quotes are not executable.'
      :companion?.capabilities?.perSideQuotes?'Jev receives captured sides. Live estimated context requires the updated companion.'
      : 'Both-side history is local. The running companion needs an update for both-side Jev context.');
    const bridge=state.panelBridgeDiagnostics;
    const bridgeLabel=value=>`${value?.result || 'unknown'} (frozen ${typeof value?.frozen==='boolean'?value.frozen:'unknown'}, discarded ${typeof value?.discarded==='boolean'?value.discarded:'unknown'})`;
    setText('bridgeStatus',panelBridgeWarning || (bridge ? `Last tab check ${bridge.at}: event ${bridgeLabel(bridge.event)}, BTC ${bridgeLabel(bridge.spot)}. Sleeping tabs may require waking.` : 'Owned-tab response status unavailable.'));
    setText('collectorDiagnostics',diagnostics ? `Extraction ${diagnostics.phase} at ${diagnostics.at}. ${titleCheck?titleCheck+' ':''}Title ${diagnostics.titleRecognized}, window ${diagnostics.windowVerified}, terms ${diagnostics.termsVerified}. Sides ${diagnostics.observedSideCount}, quotes ${diagnostics.pairedQuoteCount}, current-event controls ${diagnostics.currentControlCount}. Action ${diagnostics.plannedAction}, attempted ${diagnostics.attemptedAction}. Reloads ${diagnostics.recoveryAttemptCount}/3.` : 'Extraction diagnostics unavailable.');
    setText('observed', displayInputs.observation
      ? `Event captured ${displayInputs.observation.observedAt} · ${ageLabel(displayInputs.observation.observedAt)}. Source ${eventSource.status} · last update ${eventSource.update}.`
      : 'Observation unavailable');
    setText('spot', displayStatus.spotContext
      ? `BTC context ${displayStatus.spotContext.price} · captured ${ageLabel(displayStatus.spotContext.observedAt)}. Source ${btcSource.status} · last update ${btcSource.update}.`
      : 'BTC spot context unavailable');
    setText('legendStatus','Legend price/ranges unavailable: safe public DOM provenance unverified. Today is not rolling 24h.');
    setText('missing', `Missing public fields: ${displayStatus.missing.length ? displayStatus.missing.join(', ') : 'none'}`);
    setText('collector', state.enabled !== true ? 'Collector stopped'
      : `Collector ${findingDisplayMarket ? 'Finding current market · ' : ''}${state.collectorStatus || 'waiting'}`);
    setText('log', `Last write report: ${state.logStatus || companion?.logStatus || 'unknown'}`);
    const check=companionStartupView(),connection=companion?.observerConnection;
    const checked=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():'unknown';
    setText('companionState', [companionStartupMessage(),`Companion ${companionReachability}`
      + (companionCheckedAt ? ` at last check ${companionCheckedAt}` : ''),
      check&&`Launcher check ${checked(check.checkedAt)}${check.cached?' (cached)':''}`,
      connection&&`Observer ${connection.connected?'connected':'disconnected'} · last acknowledgment ${checked(connection.lastReceipt?.at)}`,
      connection?.connected===false&&connection.lastDisconnectReason==='capture_ack_timeout'?'Capture timed out. Check companion startup and reconnect Observer.':null]
      .filter(Boolean).join(' · '));
    setText('refreshSettings',companionRetrying?'Checking companion…':companionRetryAvailable()?'Retry companion startup':'Refresh status');
    if(byId('refreshSettings'))byId('refreshSettings').disabled=companionRetrying;
    setText('logDestination', companion?.logDestination
      ? `Repository log: ${companion.logDestination}`
      : `Expected repository log: ${ExportData.LOG_HINT} · resolved destination unverified`);
    renderActions(renderAt);
    setText('reason', rec?.reasons?.join('. ').replace(/Luna/gi,'existing experiment') || 'Outcome forecasts are experimental and uncalibrated. BTC context is not the settlement source.');
  }

  function acceptEntry(value,generation){
    if(generation!==entryGeneration)return;
    const at=Date.parse(value?.asOf),current=Number.isFinite(at)&&Date.now()>=at&&Date.now()-at<5000
      &&['default','user'].includes(value?.origin)&&typeof value?.researchRunning==='boolean';
    if(entryChange&&value?.roundKey===state.observation?.roundKey&&value.roundKey!==entryChange.roundKey&&current){
      entryGeneration++;entryChange=null;
    }
    if(entryChange){
      entryChange.confirmed=entryChange.postConfirmed&&current&&value.origin==='user'&&value.roundKey===entryChange.roundKey
        &&value.state===entryChange.state&&value.hold===entryChange.hold;
      if(!entryChange.confirmed){entryStatus=null;return;}
    }
    entryStatus=value;
  }
  function invalidateEntryIntent(){
    if(['BUY','BUY_MORE'].includes(selectedIntent?.action)||['BUY','BUY_MORE'].includes(manualStatus.review?.action)){
      selectedIntent=null;
      if(!['SUBMITTING','AWAITING_RECEIPT','UNKNOWN'].includes(manualStatus.kind)){privateUiGeneration++;manualStatus={kind:'PAUSED',reason:'entry_acknowledgement_pending'};}
    }
  }
  function acceptResearchEntry(view,generation){
    const stamp=view?.authority,known=state.researchEntryAuthority||entryAuthority;
    if(!stamp||typeof stamp.instance!=='string'||!Number.isSafeInteger(stamp.epoch)||stamp.epoch<0||typeof view.blocked!=='boolean')return;
    if(known&&(known.instance!==stamp.instance||known.epoch>stamp.epoch))return;
    if(generation!==entryGeneration)return;entryAuthority=stamp;
    if(entryChange)entryChange.postConfirmed=view.confirmed===true;
    acceptEntry(view.entry,generation);if(view.blocked)entryStatus=null;
  }
  function refreshResearchEntry(){
    const current=read=>read&&read.roundKey===state.observation?.roundKey&&read.entryGeneration===entryGeneration
      &&read.collectorCommandId===state.collectorCommandId&&read.eventTabId===state.eventTabId&&read.providerGeneration===providerGeneration;
    if(current(entryStatusRead))return entryStatusRead.task;
    const read=entryStatusRead={roundKey:state.observation?.roundKey,entryGeneration,providerGeneration,
      collectorCommandId:state.collectorCommandId,eventTabId:state.eventTabId};
    read.task=(async()=>{
      try{
        const view=await chrome.runtime.sendMessage({type:'RESEARCH_ENTRY_STATUS',roundKey:read.roundKey});
        if(entryStatusRead===read&&current(read))acceptResearchEntry(view,read.entryGeneration);
      }catch{
        if(entryStatusRead===read&&current(read)){entryStatus=null;invalidateEntryIntent();}
      }finally{
        if(entryStatusRead===read){entryStatusRead=null;render();}
      }
    })();
    return read.task;
  }
  async function readProviderStatus(generation){
    const read=++providerReadSequence;
    try{
      const response=await fetch('http://127.0.0.1:8765/provider/status',{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if(!response.ok)throw Error('provider unavailable');
      const value=await response.json();
      if(generation!==providerGeneration)return null;
      if(read>acceptedProviderRead){
        acceptedProviderRead=read;
        acceptProviderStatus(value);
      }
      return providerStatus;
    }catch{
      if(generation===providerGeneration&&read>acceptedProviderRead)providerReachable=false;
      return null;
    }
  }
  async function refreshCompanion(chartOnly=false) {
    if (refreshing) return;
    refreshing = true;
    const generation = providerGeneration;
    let entryTask;
    try {
      const response = await fetch('http://127.0.0.1:8765/snapshot', {
        cache:'no-store', signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
      const snapshot=await response.json();
      if(chartOnly){renderCycleChart(snapshot?.btcCycleStats??null,new Date().toISOString());return;}
      companion = snapshot;
      companionReachability = 'reachable';
      await readProviderStatus(generation);
      if(generation===providerGeneration)entryTask=refreshResearchEntry();
    } catch {
      if(chartOnly){renderCycleChart(null,new Date().toISOString());return;}
      companion = null;
      providerReachable = false;
      companionReachability = 'unavailable';
    } finally {
      refreshing = false;
      if(!chartOnly){
        companionCheckedAt = new Date().toISOString();
        render();
        void reconcileDependency();
        renderCycleChart();
        renderFeedWatch();
      }
    }
    // The ticket refresh waits for entry status. Public polling can already read the next forecast.
    await entryTask;
  }

  async function providerPost(route, value) {
    const response = await fetch('http://127.0.0.1:8765' + route, {
      method:'POST', headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
      body:JSON.stringify(value), signal:AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Object.assign(Error('provider operation unavailable'),{status:response.status});
    return response.json();
  }
  function manualRepairAvailable(){
    const safety=providerStatus?.safety,age=Date.now()-providerCheckedAt;
    return !isSettings&&stateLoaded&&workflowFresh()&&!workflowBusy&&!countdownEditsPending()&&!limitEditsPending()
      &&['paused','stopped'].includes(workflowStatus.state)&&workflowStatus.recoveryPending===false&&workflowMode()==='manual'
      &&workflowStatus.automatic?.state==='disarmed'&&workflowStatus.automatic.recoveryPending!==true
      &&workflowStatus.stopPending===false&&!stopUnconfirmed&&!workflowStopUnconfirmed
      &&providerReachable&&age>=0&&age<3000&&providerStatus.configured===true&&providerOff(providerStatus)
      &&safety?.state==='paused'&&!!safety.incidentId&&safety.ratingsOnlyReady===true;
  }
  async function providerControl(action, stopOrigin) {
    const dependency=stopOrigin==='collector_dependency';
    if(action==='start'&&workflowStartBlocked()){jevControlError=workflowStartUnconfirmedText;render();return;}
    if(action==='start'&&companionStartupMessage()){await retryCompanionStartup();return;}
    if(action==='start'&&!workflowFresh()){
      const runGeneration=workflowGeneration,providerToken=providerGeneration;await refreshWorkflow();
      if(runGeneration!==workflowGeneration||providerToken!==providerGeneration)return;
    }
    if(action==='start'&&(workflowBusy||workflowStatus.state==='starting'))return;
    if(action==='start'&&(stopUnconfirmed||workflowStopUnconfirmed)){jevControlError='Stop is unconfirmed. Refresh status and retry the run Stop.';render();return;}
    if(action==='start'&&workflowOwnsRun()&&(providerStatus?.purpose==='ratings_only'||workflowStatus.purpose==='ratings_only')){
      jevControlError='Manual research is already running. New orders require verification of the earlier app order.';render();return;
    }
    if(action==='start'&&(sourceRecoveryWaiting()||workflowRecovering())){jevControlError='This run is recovering and resumes automatically.';render();return;}
    const manualRepair=action==='start'&&manualRepairAvailable();
    if(action==='start'&&(!workflowFresh()||!manualRepair&&(workflowStatus.startBlocker==='execution_uncertain'||workflowStatus.reason==='execution_uncertain'
      ||workflowStatus.automatic?.reason==='execution_uncertain'))){jevControlError='Run status or native execution is unverified. Use Stop and reconcile before starting.';render();return;}
    if(action==='start'&&workflowOwnsRun()&&workflowStatus.cycleLimit>0&&(workflowStatus.remainingCycles<=0||Date.now()>=Date.parse(workflowStatus.deadline))){jevControlError='Countdown complete. Stop the completed run before starting a new one.';render();return;}
    const incident=providerStatus?.safety?.state==='paused'?providerStatus.safety.incidentId:null;
    if(action==='start'&&incident&&!providerStatus.safety.resumeAvailable&&!manualRepair){jevControlError='Waiting for healthy inputs before Resume.';render();return;}
    if(action!=='start'&&!dependency&&globalThis.Proposals){privateUiGeneration++;manualStatus={kind:'PAUSED',reason:'jev_paused'};void privateRequest('PAUSE');}
    const generation = ++providerGeneration;
    const previousStopRequested=stopRequested,previousStopUnconfirmed=stopUnconfirmed,previousControlError=jevControlError;
    pendingJevAction=action;
    stopRequested=action!=='start';
    stopUnconfirmed=action!=='start';
    jevControlError='';
    if(!dependency)cancelCapture();
    if (action === 'disconnect' && byId('apiKey')) byId('apiKey').value = '';
    render();
    try {
      if (action==='start') {
        const current=await chrome.storage.local.get('enabled');
        if (current.enabled!==true && !await startObservations()) return;
        if (generation!==providerGeneration) return;
        const ready=await chrome.storage.local.get('enabled');
        if (generation!==providerGeneration) return;
        if (ready.enabled!==true) throw Error('observations did not start');
        state.enabled=true;
      }
      if(action==='start'&&!workflowOwnsRun()){
        if(workflowBusy)return;
        autoConfirmation=null;
        const preferences=workflowPreferences();
        if(manualRepair)await startWorkflow('manual',preferences);
        else await startWorkflow('manual',{...preferences,mode:'manual',cycleLimit:5,countdownCycles:5},true);
        if(generation===providerGeneration)await refreshCompanion();
        return;
      }
      if(action==='disconnect'&&(startingMode||workflowStartBlocked()||workflowStatus.state==='starting')){
        await stopWorkflow();if(generation!==providerGeneration)return;
      }
      if(action==='stop'&&(dependency||workflowOwnsRun()||workflowBusy||workflowStartBlocked()||workflowStopUnconfirmed||workflowStatus.stopPending===true)){
        const result=await stopWorkflow(stopOrigin);if(generation!==providerGeneration)return;
        if(result==='dependency_stop_superseded'){
          stopRequested=previousStopRequested;stopUnconfirmed=previousStopUnconfirmed;jevControlError=previousControlError;
          return;
        }
        await refreshCompanion();if(generation!==providerGeneration)return;
        stopUnconfirmed=workflowStopUnconfirmed||!providerOff(providerStatus);
        if(stopUnconfirmed)jevControlError='Stop is unconfirmed. Refresh status and retry the run Stop.';
        return;
      }
      const value = await providerPost('/provider/control',{action,commandId:commandId(),...(action==='start'&&incident?{acknowledgedIncidentId:incident}:{})});
      if (generation !== providerGeneration) return;
      acceptProviderStatus(value);
      if(action!=='start'&&!providerOff(value)){
        jevControlError='Stop is unconfirmed. Jev may still be running; refresh status and retry Stop.';
      }
      render();
    } catch {
      providerReachable=false;jevControlError='Jev control unavailable; refresh connection status.';
      setText('keyStatus','Jev control unavailable; no key echoed.');render();
    } finally {
      if (generation===providerGeneration) {pendingJevAction=null;render();}
    }
  }
  async function visiblePanelTick() {
    if (!isPanel || document.visibilityState !== 'visible') return;
    const companionRefresh=refreshCompanion();
    if(panelBusy)return;
    panelBusy = true;
    try {
      await companionRefresh;
      if (!stopRequested && currentMarketReady() && providerStatus?.running && providerStatus.settings?.screenshotEnabled
        && providerStatus.screenshot?.requested && !providerStatus.screenshot.available && !providerBusy) {
        providerBusy=true;
        void chrome.runtime.sendMessage({type:'captureFallback'}).then(capture=>{
          captureStatus=capture?.status==='received'?'Public About image accepted for this session.':`Capture unavailable: ${capture?.reason||'verified region missing'}.`;
        }).catch(()=>{panelBridgeWarning='Status refresh unavailable.';}).finally(()=>{providerBusy=false;});
      }
      // Private verification has its own busy/generation guards and must not delay public refreshes.
      void refreshPrivateTicket().catch(()=>{panelBridgeWarning='Status refresh unavailable.';});
    } catch {panelBridgeWarning='Status refresh unavailable.';}
    finally {panelBusy=false;}
  }
  function workflowPreferences(raw=state.workflowPreferences){
    const saved=raw||{},{maxLossCents:_autoOnly,...limits}=saved.limits||{};
    return {mode:saved.mode==='auto'?'auto':'manual',cycleLimit:Number.isInteger(saved.cycleLimit)&&saved.cycleLimit>=0&&saved.cycleLimit<=20?saved.cycleLimit:0,
      countdownCycles:Number.isInteger(saved.countdownCycles)&&saved.countdownCycles>0&&saved.countdownCycles<=20?saved.countdownCycles:5,
      ...(Object.hasOwn(saved,'autoMinRating')?{autoMinRating:saved.autoMinRating}:{}),
      ...(Object.hasOwn(saved,'autoMaxLossCents')?{autoMaxLossCents:saved.autoMaxLossCents}:{}),
      limits:{maxSpendCents:300,maxContracts:100000,maxOrders:200000,minRating:7,roundLimit:0,runningCostCentsPerOrder:2,maxPriceCents:99,maxContractsPerCycle:1,...limits}};
  }
  function validEntryRating(value){return Number.isInteger(value)&&value>=1&&value<=10;}
  function validAutoLoss(value){return Number.isSafeInteger(value)&&value>0;}
  function formatAutoLoss(amount){
    const digits=String(amount).padStart(3,'0');
    return digits.slice(0,-2)+'.'+digits.slice(-2);
  }
  function parseAutoLoss(input){
    if(input==='')return undefined;
    if(!/^\d+(?:\.\d{1,2})?$/.test(input))return null;
    const [dollars,cents='']=input.split('.');
    const amount=Number(dollars+cents.padEnd(2,'0'));
    return validAutoLoss(amount)?amount:null;
  }
  function workflowLimits(preferences,mode){
    if(mode!=='auto')return preferences.limits;
    return {...preferences.limits,
      ...(Object.hasOwn(preferences,'autoMinRating')?{minRating:preferences.autoMinRating}:{}),
      ...(Object.hasOwn(preferences,'autoMaxLossCents')?{maxLossCents:preferences.autoMaxLossCents}:{})};
  }
  function syncLiveThreshold(){
    if(!stateLoaded||state.liveSyncEnabled!==true||workflowBusy||workflowStartBlocked()||!workflowFresh())return;
    const threshold=actionThreshold();
    if(state.strengthThreshold!==threshold)void Promise.resolve(chrome.storage.local.set({strengthThreshold:threshold})).catch(()=>{});
  }
  function workflowFresh(){return Date.now()>=workflowCheckedAt&&Date.now()-workflowCheckedAt<3000&&workflowStatus.state!=='unknown';}
  function workflowRecovering(){return workflowFresh()&&workflowStatus.state==='paused'&&workflowStatus.recoveryPending===true;}
  function workflowOwnsRun(){return workflowFresh()&&(['starting','running'].includes(workflowStatus.state)||workflowStatus.state==='paused'&&workflowStatus.recoveryPending===true);}
  function workflowMode(){return workflowOwnsRun()&&['manual','auto'].includes(workflowStatus.mode)?workflowStatus.mode:workflowPreferences().mode;}
  // The confirmation is bound to the exact mode, countdown and limits it displayed.
  function startFingerprint(preferences=workflowPreferences()){
    return JSON.stringify([preferences.mode,preferences.cycleLimit,workflowLimits(preferences,preferences.mode)]);
  }
  function countdownEditsPending(){return countdownSaving||dirtyInputs.has('workflowCycles');}
  function autoConfirmPending(){return !!autoConfirmation&&!countdownEditsPending()&&Date.now()<autoConfirmation.until
    &&!workflowOwnsRun()&&workflowMode()==='auto'&&autoConfirmation.fingerprint===startFingerprint();}
  function limitEditsPending(){return LIMIT_INPUTS.some(id=>dirtyInputs.has(id)&&(id!=='autoRunLoss'||workflowMode()==='auto'));}
  function manualWorkflowReady(){return workflowFresh()&&workflowStatus.state==='running'&&workflowStatus.mode==='manual'&&!workflowBusy&&!workflowStartBlocked()
    &&workflowStatus.purpose!=='ratings_only'&&providerStatus?.purpose!=='ratings_only';}
  let setupFailure=null;
  function showSetupFailure(message){
    setupFailure=message;
    setText('workflowControlResult',message);
  }
  const appStartReasons=new Set(['declared_pool_required','own_ledger_unavailable','own_fees_unknown','own_contract_conflict',
    'own_opposite_positions','declared_cap_exceeded','run_cap_exceeded','execution_uncertain']);
  function workflowSetupMessage(value){
    if(!value?.setupBlocked||!['manual','auto'].includes(value.mode)||value.state!=='stopped'||value.stopPending!==false
      ||value.recoveryPending!==false||value.deadline!==null)return null;
    const label=value.mode==='auto'?'Auto':'Manual';
    if(value.reason==='startup_data_unavailable')return label+' did not start. Check the BTC event and price before starting again.';
    if(value.reason!=='execution_uncertain')return appStartReasons.has(value.reason)?startupMessages[value.reason]:null;
    const detail=value.entryDiagnosticReason==='promotion_scope_market'
      ?'The current market did not pass the earlier-order check. Ratings alone cannot clear this hold'
      :manualRatingsHold(value.entryDiagnosticReason)??'The app cannot verify an earlier order';
    return `${detail}. Buying stays locked. Reconcile the original order in Robinhood. Do not resubmit it. Start ${label} rechecks the evidence.`;
  }
  const AUTO_WAIT_STATUS='Auto armed · waiting for entry checks';
  const AUTO_WAIT_DETAILS='Auto is armed for this run. Orders are blocked until entry checks pass. Stop cancels the run.';
  function confirmedAutoWait(value){
    if(value?.autoStartPending!==true||value.mode!=='auto'||value.state!=='starting'||value.setupPending!==true
      ||value.reason!=='startup_waiting_for_sources'||value.stopPending!==false||value.recoveryPending!==false
      ||value.automatic?.state!=='disarmed'||value.automatic.recoveryPending===true
      ||!globalThis.AutoPolicy?.validLimits?.(value.limits)||value.limits.roundLimit!==value.cycleLimit)return false;
    if(value.cycleLimit===0)return value.deadline===null&&value.remainingCycles===null;
    const end=typeof value.deadline==='string'?Date.parse(value.deadline):NaN;
    return Number.isInteger(value.remainingCycles)&&value.remainingCycles>0&&value.remainingCycles<=value.cycleLimit
      &&end>Date.now()&&end%900000===0;
  }
  function acceptWorkflow(value){
    if(!value||!['stopped','starting','running','paused','completed'].includes(value.state)||!['manual','auto'].includes(value.mode)
      ||!Number.isInteger(value.cycleLimit)||value.cycleLimit<0||value.cycleLimit>20
      ||value.recoveryPending!==undefined&&typeof value.recoveryPending!=='boolean'
      ||value.cycleLimit===0&&value.remainingCycles!==null||value.cycleLimit>0&&(!Number.isInteger(value.remainingCycles)||value.remainingCycles<0||value.remainingCycles>value.cycleLimit))throw Error('workflow_status_unverified');
    if(value.state==='starting'&&value.autoStartPending===true&&!confirmedAutoWait(value))throw Error('auto_start_wait_unverified');
    if(value.mode==='auto'&&value.purpose==='ratings_only'
      &&(value.automatic?.state!=='disarmed'||value.automatic.recoveryPending!==false))throw Error('workflow_status_unverified');
    if(setupFailure&&(['starting','running'].includes(value.state)||value.stopPending
      ||workflowStatus.setupBlocked&&(value.reason!==workflowStatus.reason||value.entryDiagnosticReason!==workflowStatus.entryDiagnosticReason)
      ||value.reason==='user_stopped'&&workflowStatus.reason!=='user_stopped')){
      if(byId('workflowControlResult')?.textContent===setupFailure)setText('workflowControlResult','');
      setupFailure=null;
    }
    if(workflowStatus.purpose==='ratings_only'&&value.purpose!=='ratings_only'
      &&byId('workflowControlResult')?.textContent?.startsWith('Manual started for ratings only.'))setText('workflowControlResult','');
    workflowStatus=value;workflowCheckedAt=Date.now();
    if(value.stopPending===true||['stopped','starting','completed'].includes(value.state))entryRatingDisplay=null;
    if(value.stopPending===true)workflowStopUnconfirmed=true;
    else if(value.stopPending===false&&['stopped','paused','completed'].includes(value.state)&&value.recoveryPending!==true)workflowStopUnconfirmed=false;
    if(value.automatic)acceptAutomation(value.automatic);
  }
  async function workflowRequest(type,extra={}){
    if(type==='OBSERVER_START')return chrome.runtime.sendMessage({type,...extra});
    // A panel timeout ends the wait for a reply, not the worker's Start attempt.
    const timeout=type==='WORKFLOW_START'?180000:15000;
    let timer;
    try{return await Promise.race([chrome.runtime.sendMessage({type,...extra}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('workflow_response_unconfirmed')),timeout);})]);}
    finally{clearTimeout(timer);}
  }
  async function withWorkflowStartReceipt(action){
    return navigator.locks.request('pmai-panel-workflow-start',async()=>{
      const saved=await chrome.storage.local.get(workflowStartReceiptKey);
      const receipt=state[workflowStartReceiptKey]=saved[workflowStartReceiptKey]??null;
      return action(receipt);
    });
  }
  async function saveWorkflowStartReceipt(receipt){
    await chrome.storage.local.set({[workflowStartReceiptKey]:receipt});
    state[workflowStartReceiptKey]=receipt;
  }
  async function clearWorkflowStartReceipt(id,stopId){
    await withWorkflowStartReceipt(receipt=>receipt?.id===id&&receipt.stopId===stopId
      ?saveWorkflowStartReceipt(null):undefined);
  }
  function acceptPeerWorkflowStop(change){
    const receipt=change?.oldValue;
    // Only a verified Stop clears a receipt that carries a Stop ID.
    if(!startingMode||change?.newValue!==null||!receipt?.stopId||receipt.id!==ownedWorkflowStartId)return;
    ++workflowGeneration;
    ownedWorkflowStartId=null;
    startingMode=null;
    workflowBusy=false;
    workflowCheckedAt=-Infinity;
    setText('workflowControlResult','Run stopped in another view.');
  }
  function workflowOutcome(type,extra){
    return workflowRequest(type,extra).then(value=>({value}),()=>({unconfirmed:true}));
  }
  async function refreshWorkflow(){
    if(workflowReadBusy||workflowBusy||document.visibilityState!=='visible')return;
    workflowReadBusy=true;const generation=workflowGeneration;
    try{const value=await workflowRequest('WORKFLOW_STATUS');if(generation===workflowGeneration)acceptWorkflow(value);}
    catch{if(generation===workflowGeneration){workflowStatus={state:'unknown',mode:null,reason:'status_unverified'};workflowCheckedAt=-Infinity;}}
    finally{workflowReadBusy=false;syncLiveThreshold();renderWorkflow();renderWorkingBudget();}
  }
  const startupMessages={
    declared_pool_required:'Set the app working budget in Settings.',own_ledger_unavailable:'App order history needs repair; re-enrollment cannot clear existing commitments.',
    own_fees_unknown:'Actual fees for an app order are unconfirmed. Reconcile that order before starting.',
    own_quarter_identity_changed:'The contract identity changed within this 15-minute market. Waiting for matching ticket evidence.',
    entry_history_unverified:'Waiting for verified trade results to calculate entry EV.',
    entry_history_changed:'Trade results changed. Waiting for a new entry estimate.',
    own_contract_conflict:'App order history conflicts with the current contract. Reconcile the market identity.',own_opposite_positions:'The app has opposing positions in this market. Reconcile them before starting.',
    declared_cap_exceeded:'Existing app commitments exceed the declared working budget.',run_cap_exceeded:'Existing app commitments exceed the run spend limit.',
    private_state_unverified:'Matching account position and orders are unverified.',private_state_unknown:'Matching account position and orders are unknown.',
    private_data_stale:'Private account verification is stale.',private_identity_unverified:'Private market identity is unverified.',
    execution_uncertain:'Native order execution is uncertain. Reconcile the order before retrying.',order_pending:'An order is pending.',order_not_idle:'Native order state is not idle.',manual_edit:'The native form was edited.',
    limits_required:'Automatic run limits are invalid or missing.',context_unavailable:'Automatic context transport is unavailable.',automatic_context_unavailable:'Automatic context transport is unavailable.',
    context_read_stale:'Automatic context verification timed out.',live_inputs_unavailable:'Live inputs are unavailable.',forecast_unavailable_or_changed:'A current matching forecast is unavailable.',
    successor_ticket_pending:'The new market is open. Waiting for its matching Robinhood ticket.',fresh_observed_quotes_required:'Fresh actual executable quotes are required.',current_market_unverified:'The current market is unverified.',observation_session_changed:'The observation session changed.',
    jev_or_safety_paused:'Jev or its source safety checks are paused.',analysis_session_inactive:'The analysis session is inactive.',session_unverified:'The analysis session is unverified.',
    session_expired:'The analysis session expired.',round_expired:'The market round expired.',round_limit_unverified:'The cycle limit is unverified.',round_limit_reached:'The cycle limit was reached.',
    previous_round_unresolved:'A previous market still requires reconciliation.',unknown_startup_blocker:'The startup blocker is unknown. No detailed receipt was retained.'};
  function workflowDiagnosticText(value,stopPending){
    const stages=['observations','native_pause','provider_read','provider_configure','provider_start','session_validation','stop_confirmation','source_wait','forecast_wait','automatic_arm'];
    const codes=['unavailable','timeout','http_error','malformed_reply','native_pause_unconfirmed','invalid_pause_ack','order_pause_unconfirmed',
      'owned_event_tab_unavailable','owned_event_tab_changed','observer_tab_changed','request_timeout','ticket_timeout_stop_unconfirmed',
      'provider_not_running','provider_not_connected','provider_safety_paused','countdown_unverified','session_changed','clock_changed','source_unavailable','forecast_unavailable','stop_unconfirmed'];
    const provider=['not_requested','pending','off','not_off','unavailable','timeout','http_error','malformed_reply'];
    const native=['not_requested','pending','acknowledged','unavailable','timeout','native_pause_unconfirmed','invalid_pause_ack','order_pause_unconfirmed',
      'owned_event_tab_unavailable','owned_event_tab_changed','observer_tab_changed','request_timeout','ticket_timeout_stop_unconfirmed'];
    const elapsed=n=>n===null||Number.isSafeInteger(n)&&n>=0&&n<=60000;
    const entryRefusal=value?.operation==='stop'?promotionHoldLabels[PublicRecords.sanitizePromotionRefusal(value.entryRefusal)]:null;
    if(!value||typeof value!=='object'||Array.isArray(value)||!['start','stop'].includes(value.operation)||!Number.isSafeInteger(value.sequence)||value.sequence<1
      ||!stages.includes(value.stage)||(!codes.includes(value.code)&&!(value.code===null&&entryRefusal))||!elapsed(value.elapsedMs)||!elapsed(value.pauseElapsedMs)
      ||!provider.includes(value.providerStop)||!native.includes(value.nativePause)||!['valid','reversed','unknown'].includes(value.clock))return '';
    const route=PublicRecords.sanitizePauseRoute(value.pauseRoute);
    let detail='';
    if(route){
      const stage={state_lookup:'reading the saved event tab',tab_lookup:'locating the saved event tab in Edge',delivery:'sending Pause to the event tab'}[route.stage];
      const cancel={no_target:'There was no tab to contact.',rejected:'The follow-up request also failed.',deadline:'The follow-up request timed out.',
        unverified:'The follow-up reply had no usable status.',replied:'The follow-up request received a status.'}[route.cancel];
      detail=` Pause ${route.failure==='deadline'?'timed out':'failed'} while ${stage}. ${cancel}`;
      if(stopPending)detail+=route.stage==='state_lookup'?' Reopen the observer, then click Stop.':' Open the current BTC event, wait for fresh observations, then click Stop.';
    }
    const transition=PublicRecords.sanitizeTransitionReason?.(value.transitionReason);
    if(transition)detail+=` First change detected: ${transition.replaceAll('_',' ')}.`;
    if(entryRefusal)detail+=` Entry recovery stopped: ${entryRefusal}.`;
    return `Last ${value.operation==='start'?'Start':'Stop'} check #${value.sequence}: ${value.stage.replaceAll('_',' ')}${value.code===null?'':` [${value.code}]`}${value.elapsedMs===null?'':` (${value.elapsedMs} ms)`}.`
      +` Stop replies: provider ${value.providerStop.replaceAll('_',' ')}, native ${value.nativePause.replaceAll('_',' ')}.${value.clock==='reversed'?' Clock moved backwards.':''}${detail}`;
  }
  function autoReceiptWarning(auto){
    if((auto?.state==='paused'||auto?.state==='disarmed'&&auto.lastSubmissionStage==='execution_uncertain')
      &&auto.reason==='execution_uncertain'&&auto.lastReceipt==='awaiting_receipt'){
      const message=unconfirmedReceiptMessage(auto.receiptDiagnostic);
      if(message)return ' '+message;
    }
    return '';
  }
  function manualCheckAvailable(){
    return workflowFresh()&&workflowStatus.mode==='manual'&&workflowStatus.state==='running'
      &&workflowStatus.purpose==='ratings_only'
      &&(!!workflowStatus.manualEntryCheckId||workflowStatus.entryRecoveryPending===true)
      &&workflowStatus.automatic?.state==='disarmed'&&!workflowStatus.stopPending&&!workflowStatus.recoveryPending;
  }
  function renderWorkflow(){
    const known=workflowFresh(),preferences=workflowPreferences(),active=workflowOwnsRun(),recovering=workflowRecovering();
    const mode=workflowMode(),cycleLimit=active?workflowStatus.cycleLimit:preferences.cycleLimit;
    for(const [id,value] of [['workflowManual','manual'],['workflowAuto','auto']]){
      byId(id)?.setAttribute('aria-pressed',String(mode===value));if(byId(id))byId(id).disabled=workflowBusy||recovering||active;
    }
    for(const [id,selected] of [['workflowUnlimited',cycleLimit===0],['workflowCountdown',cycleLimit>0]]){
      byId(id)?.setAttribute('aria-pressed',String(selected));if(byId(id))byId(id).disabled=workflowBusy||active;
    }
    hydrate('workflowCycles',active&&cycleLimit>0?cycleLimit:preferences.countdownCycles);
    if(byId('workflowCycleField'))byId('workflowCycleField').hidden=cycleLimit===0;
    if(byId('workflowCycles'))byId('workflowCycles').disabled=workflowBusy||active;
    const blocker=known&&workflowStatus.state!=='running'&&(workflowStatus.startBlocker!=null||workflowStatus.reason==='automatic_not_ready')
      ?Object.hasOwn(startupMessages,workflowStatus.startBlocker)?workflowStatus.startBlocker:'unknown_startup_blocker':null;
    const wait=workflowStatus.reason==='pending_next_cycle'||workflowStatus.automatic?.reason==='pending_next_cycle';
    const autoReason=mode==='auto'&&workflowStatus.automatic?.state==='armed'&&typeof workflowStatus.automatic.reason==='string'?workflowStatus.automatic.reason:null;
    const autoRatings=mode==='auto'&&workflowStatus.purpose==='ratings_only';
    const entryHeld=active&&mode==='auto'&&workflowStatus.entryRecoveryPending===true;
    const autoNote=autoRatings?' · ratings only':autoReason&&/^[a-z_]{1,80}$/.test(autoReason)?' · '+autoReason.replaceAll('_',' '):'';
    const autoWaiting=known&&confirmedAutoWait(workflowStatus);
    if(!autoWaiting&&byId('workflowControlResult')?.textContent===AUTO_WAIT_DETAILS)setText('workflowControlResult','');
    const pending=startingMode||(!workflowBusy&&known&&workflowStatus.state==='starting'&&workflowStatus.mode);
    const refusal=known&&!pending&&!workflowBusy&&workflowSetupMessage(workflowStatus);
    const runStatus=autoWaiting?AUTO_WAIT_STATUS:pending?`${pending==='auto'?'Auto':'Manual'} starting · waiting for fresh BTC data and Jev`:!known?'Run status unverified':workflowBusy?'Updating run…':entryHeld?'Auto waiting · orders on hold':blocker?`Auto startup blocked · ${blocker}. ${startupMessages[blocker]}`:recovering?'Paused — recovering data; resumes automatically':wait?'Pending next cycle':workflowStatus.state==='running'?`${mode==='auto'?'Auto':'Manual'} running${autoNote}`:workflowStatus.state==='completed'
      ?workflowStatus.reason==='loss_limit_reached'?'Net loss limit reached. Auto entry stopped'
      :workflowStatus.reason==='spending_limit_reached'?'Spend limit reached. Jev and order actions stopped':'Countdown complete. Jev and order actions stopped'
      :`${workflowStatus.state.replaceAll('_',' ')}${workflowStatus.reason&&workflowStatus.reason!=='user_stopped'?' · '+workflowStatus.reason.replaceAll('_',' '):''}`;
    const warning=known&&mode==='auto'&&!pending&&!workflowBusy?autoReceiptWarning(workflowStatus.automatic):'';
    setText('workflowStatus',refusal?`${workflowStatus.mode==='auto'?'Auto':'Manual'} Start blocked · ${workflowStatus.reason}`:runStatus+warning);
    const preview=workflowStatus.state==='stopped'&&!workflowStatus.stopPending;
    const remaining=preview?preferences.cycleLimit:workflowStatus.remainingCycles;
    const unlimited=(preview?preferences.cycleLimit:workflowStatus.cycleLimit)===0;
    setText('workflowRemaining',!known?'Cycles remaining unverified':unlimited?'Unlimited 15-minute cycles':
      `${remaining} ${remaining===1?'cycle':'cycles'} ${refusal?'selected':'left'}`);
    setText('workflowHelp',blocker?recovering?'This run is recovering automatically; entry actions remain blocked.':workflowStatus.stopPending?'Stop confirmation is pending. Entry actions remain blocked.':'Automatic recovery is off. Resolve the blocker, then Start Auto again.':mode==='auto'?'Auto selects, fills and submits eligible limit orders within your limits.':'Manual waits for your card choice, then fills and submits that limit order.');
    if(entryHeld)setText('workflowHelp','Auto can resume only if entry checks pass within this confirmed run. Stop or replacing the run ends that permission.');
    else if(known&&workflowStatus.state==='running'&&workflowStatus.purpose==='ratings_only')setText('workflowHelp',autoRatings
      ?'Jev rates YES and NO. Auto orders are disarmed. '+ratingsBuyHold().text+'.'
      :'Jev rates YES and NO for this Manual session. '+ratingsBuyHold().text+'.');
    const diagnostic=known?workflowDiagnosticText(workflowStatus.diagnostic,workflowStatus.stopPending):'';
    if(diagnostic)setText('workflowHelp',diagnostic);
    if(refusal)setText('workflowHelp',refusal);
    if(autoWaiting)setText('workflowHelp',AUTO_WAIT_DETAILS);
    else if(pending)setText('workflowHelp','Setup continues automatically. Stop cancels this start.');
    setText('workflowStart',workflowStartBlocked()?'Start unconfirmed':autoWaiting?'Armed · waiting':pending?'Starting…':recovering?'Recovering…':active?'Running':autoConfirmPending()?'Confirm Start Auto':`Start ${mode==='auto'?'Auto':'Manual'}`);
    if(byId('workflowStart'))byId('workflowStart').disabled=workflowBusy||workflowStartBlocked()||companionRetrying||active||!stateLoaded||countdownEditsPending();
    if(byId('workflowStop'))byId('workflowStop').disabled=false;
    if(manualCheckAvailable()&&!diagnostic&&!refusal)
      setText('workflowHelp',ratingsBuyHold().text+'. Manual rechecks automatically. Buying requires a new click.');
    if(workflowStartBlocked()&&!diagnostic)setText('workflowHelp',workflowStartUnconfirmedText);
    for(const id of LIMIT_INPUTS)if(byId(id))byId(id).disabled=!EV_INPUTS.includes(id)&&(workflowBusy||active);
    if(byId('saveWorkflowLimits'))byId('saveWorkflowLimits').disabled=limitsSaving;
  }
  async function chooseCountdown(enabled){
    if(workflowBusy||workflowOwnsRun()||countdownSaving)return;
    autoConfirmation=null;dirtyInputs.add('workflowCycles');renderWorkflow();
    const preferences=workflowPreferences(),cycles=Number(byId('workflowCycles')?.value);
    if(!Number.isInteger(cycles)||cycles<1||cycles>20){setText('workflowControlResult','Choose 1 to 20 market cycles. Each cycle ends at the next 15-minute boundary.');return;}
    const generation=workflowGeneration,previous=state.workflowPreferences;
    const saved={...preferences,countdownCycles:cycles,cycleLimit:enabled?cycles:0};
    countdownSaving=true;renderWorkflow();
    setText('workflowControlResult','Saving the countdown. Start is unavailable until the save finishes.');
    try{
      await chrome.storage.local.set({workflowPreferences:saved});
      if(state.workflowPreferences===previous)state.workflowPreferences=saved;
      if(Number(byId('workflowCycles')?.value)===cycles&&startFingerprint()===startFingerprint(saved))dirtyInputs.delete('workflowCycles');
      if(generation!==workflowGeneration)return;
      setText('workflowControlResult',dirtyInputs.has('workflowCycles')?'Countdown changed again. Save it before starting.':'Countdown saved. Review your run before starting.');
    }catch(error){if(generation===workflowGeneration)setText('workflowControlResult',`Countdown not saved: ${storageError(error)}.`);}
    finally{countdownSaving=false;renderWorkflow();}
  }
  // Mode buttons only choose the mode; a run starts from the Start button (#28).
  async function selectWorkflowMode(mode){
    if(workflowBusy||workflowRecovering()||workflowOwnsRun()||!stateLoaded||!['manual','auto'].includes(mode))return;
    autoConfirmation=null;
    try{await chrome.storage.local.set({workflowPreferences:{...workflowPreferences(),mode}});
      setText('workflowControlResult',mode==='auto'?'Auto selected. Press Start Auto to review the limits before any automatic order.':'Manual selected. Press Start Manual to begin.');}
    catch(error){setText('workflowControlResult',`Mode not saved: ${storageError(error)}.`);}
    render();
  }
  function describeLimits(limits,cycleLimit,mode){
    const loss=limits.maxLossCents??limits.maxSpendCents;
    const lossLimit=mode==='auto'?', net loss limit '+(validAutoLoss(loss)?'$'+formatAutoLoss(loss):'unverified'):'';
    return `spend up to $${(limits.maxSpendCents/100).toFixed(2)}${lossLimit}, ${limits.maxContractsPerCycle} contract${limits.maxContractsPerCycle===1?'':'s'} per round, `
      +`entry price at most ${limits.maxPriceCents}¢, minimum entry EV score ${limits.minRating}/10, ${cycleLimit===0?'Unlimited cycles':`${cycleLimit} cycles`}`;
  }
  async function requestStart(){
    if(workflowBusy||workflowStartBlocked()||companionRetrying||workflowRecovering()||workflowOwnsRun()||!stateLoaded)return;
    if(workflowMode()==='auto'&&companionRetryAvailable())return retryCompanionStartup();
    if(countdownEditsPending()){setText('workflowControlResult','Save a valid countdown before starting.');return;}
    if(limitEditsPending()){setText('workflowControlResult','You have unsaved limit edits. Save limits (or reload to discard them) before starting, so the run uses what you see.');return;}
    const mode=workflowMode(),preferences=workflowPreferences(),limits=workflowLimits(preferences,mode);
    if(!validEntryRating(limits.minRating)){setText('workflowControlResult','Save a valid EV setting from 1 to 10 before starting.');return;}
    if(mode==='manual')return startWorkflow(mode,preferences);
    if(Object.hasOwn(limits,'maxLossCents')&&!validAutoLoss(limits.maxLossCents)){
      setText('workflowControlResult','Save a positive Auto net loss limit or leave the field blank to use the spend limit.');return;
    }
    if(!autoConfirmPending()){
      autoConfirmation={until:Date.now()+10000,fingerprint:startFingerprint(preferences)};
      setText('workflowControlResult',`Auto may submit eligible orders on its own within these limits: ${describeLimits(limits,preferences.cycleLimit,mode)}. If entries are held, Auto may resume only after checks pass in this same run. Stop or replacing the run ends that permission. Press Confirm Start Auto within 10 seconds.`);
      renderWorkflow();return;
    }
    const confirmation=autoConfirmation,generation=workflowGeneration;
    let saved;
    try{saved=await chrome.storage.local.get('workflowPreferences');}
    catch{
      if(confirmation===autoConfirmation){
        autoConfirmation=null;setText('workflowControlResult','Auto limits could not be verified. Review Start Auto again.');renderWorkflow();
      }
      return;
    }
    if(confirmation!==autoConfirmation||generation!==workflowGeneration||workflowBusy||workflowStartBlocked()||companionRetrying||workflowRecovering()||workflowOwnsRun())return;
    const persisted=workflowPreferences(saved.workflowPreferences??null);
    if(!autoConfirmPending()||limitEditsPending()||startFingerprint(persisted)!==confirmation.fingerprint){
      autoConfirmation=null;setText('workflowControlResult','Auto limits changed or confirmation expired. Review Start Auto again.');renderWorkflow();return;
    }
    autoConfirmation=null;return startWorkflow(mode,persisted);
  }
  function observerFailure(reason){
    if(reason==='observer_pair_unavailable')return 'The observer started but timed out waiting for matching fresh BTC event and price data. [observer_pair_unavailable]';
    if(reason==='observer_setup_timeout')return 'Observer setup timed out. [observer_setup_timeout]';
    if(reason==='observer_document_unavailable')return 'A required page did not respond in time. [observer_document_unavailable]';
    if(reason==='observer_initialization_failed')return 'The observer stayed stopped. Setup failed. [observer_initialization_failed]';
    const code=['http_error','timeout','malformed_reply','collector_not_confirmed','collector_changed'].includes(reason)?reason:'observations_unavailable';
    return `Public observer setup unconfirmed [${code}].`;
  }
  const absentOrFalse=flag=>flag===undefined||flag===false;
  function hasInactiveSetupFlags(value){
    return [value.autoStartPending,value.setupPending].every(absentOrFalse)
      &&(value.setupBlocked===undefined||typeof value.setupBlocked==='boolean');
  }
  function hasUnstartedWorkflowState(value){
    const automatic=value.automatic;
    return (value.state===undefined||['stopped','completed','paused'].includes(value.state))
      &&[value.stopPending,value.recoveryPending].every(absentOrFalse)&&hasInactiveSetupFlags(value)
      &&(automatic===undefined||automatic!==null&&typeof automatic==='object'&&!Array.isArray(automatic)
        &&['disarmed','paused','completed'].includes(automatic.state)&&absentOrFalse(automatic.recoveryPending));
  }
  async function startWorkflow(mode,preferences,persistQuickStart=false){
    if(workflowBusy||workflowStartBlocked()||workflowRecovering()||!stateLoaded)return;
    const generation=++workflowGeneration,providerToken=providerGeneration;
    setupFailure=null;startingMode=mode;workflowBusy=true;privateUiGeneration++;renderWorkflow();
    observationError='';
    setText('workflowControlResult','Waiting for the BTC event and price to update together. Jev will start after the checks pass.');
    let startId=null,dispatched=false,settled=false;
    const current=()=>generation===workflowGeneration&&providerToken===providerGeneration;
    try{
      const limits={...workflowLimits(preferences,mode),roundLimit:preferences.cycleLimit};
      const pending=await withWorkflowStartReceipt(async receipt=>{
        if(receipt||!current())return null;
        startId=ownedWorkflowStartId=crypto.randomUUID();
        await saveWorkflowStartReceipt({id:startId});
        if(!current())return null;
        dispatched=true;
        return {reply:workflowOutcome('WORKFLOW_START',{mode,cycleLimit:preferences.cycleLimit,limits,requireStopped:true})};
      });
      if(!pending)return;
      const {value,unconfirmed}=await pending.reply;
      if(!current()||!await withWorkflowStartReceipt(receipt=>receipt?.id===startId&&receipt.stopId===undefined)||!current())return;
      if(unconfirmed)throw Error('workflow_response_unconfirmed');
      const refused=['companion_not_ready','observations_not_ready','prior_stop','app_entry_blocked'].includes(value?.status);
      const setup=value?.setupStatus;
      const reasonRequired=['observations_not_ready','app_entry_blocked'].includes(value?.status);
      if(refused&&(!hasUnstartedWorkflowState(value)||reasonRequired&&(typeof value.reason!=='string'||!value.reason.trim())||setup!==undefined
        &&(!setup||!hasUnstartedWorkflowState(setup)||setup.mode!==mode||setup.cycleLimit!==preferences.cycleLimit)))
        throw Error('workflow_refusal_unverified');
      const refusal=setup?.mode===mode&&setup.cycleLimit===preferences.cycleLimit&&workflowSetupMessage(setup);
      if(refusal)acceptWorkflow(setup);
      if(refused)settled=true;
      if(value?.status==='companion_not_ready'){
        if(value.dependency)state.companionStartup=value.dependency;
        autoConfirmation=null;showSetupFailure(value.dependency&&companionStartupMessage()||'Companion is not ready. Start again after startup is verified.');return;
      }
      if(value?.status==='observations_not_ready'){
        showSetupFailure(`${observerFailure(value.reason)} ${mode==='auto'?'Auto':'Manual'} did not start.`);return;
      }
      if(value?.status==='prior_stop'){
        setText('workflowControlResult','Public observation is enabled. The prior Stop completed during setup. Press Start again to begin a new run.');return;
      }
      if(value?.status==='app_entry_blocked'){
        const code=appStartReasons.has(value.reason)?value.reason:'unknown_startup_blocker';
        const observer=value.observations==='active'?'Public observation is enabled. ':'';
        showSetupFailure(`${observer}${mode==='auto'?'Auto':'Manual'} Start blocked · ${code}. ${refusal||startupMessages[code]}`);return;
      }
      if(mode==='auto'&&value?.state==='stopped'&&value.reason==='user_stopped'&&value.stopPending===false&&value.recoveryPending===false){
        acceptWorkflow(value);settled=true;
        showSetupFailure('Auto Start did not complete. The worker reports a stopped run.');
        return;
      }
      if(['run_already_active','working_budget_save_pending','invalid_workflow_limits'].includes(value?.reason)){
        if(value.status!==undefined||typeof value.stopPending!=='boolean'||typeof value.recoveryPending!=='boolean'
          ||(value.stopPending||value.recoveryPending)&&value.state!=='paused'
          ||value.stopPending&&(value.recoveryPending||value.automatic?.state!=='disarmed')
          ||!value.automatic||!globalThis.AutoPolicy?.validLimits?.(value.limits)||value.limits.roundLimit!==value.cycleLimit
          ||!hasInactiveSetupFlags(value))
          throw Error('workflow_refusal_unverified');
        acceptWorkflow(value);settled=true;
        if(value.reason==='run_already_active')setText('workflowControlResult','A run is already active. Stop it before starting again or changing mode.');
        else showSetupFailure(value.reason==='working_budget_save_pending'?'Start blocked. Wait for the working budget to save. [working_budget_save_pending]'
          :'Start blocked. Check the saved run limits. [invalid_workflow_limits]');
        return;
      }
      if(value?.stopPending===true||value?.reason==='stop_unconfirmed'){
        if(value.state!=='paused'||value.reason!=='stop_unconfirmed'||value.stopPending!==true||value.recoveryPending!==false
          ||value.automatic?.state!=='disarmed'||value.automatic.recoveryPending!==undefined&&value.automatic.recoveryPending!==false)throw Error('workflow_stop_unverified');
        acceptWorkflow(value);settled=true;
        const detail=workflowDiagnosticText(value.diagnostic,true);
        setText('workflowControlResult',(value.observations==='active'?'Public observation is enabled. ':'')+'Stop acknowledgement pending. Use Stop to retry. [stop_unconfirmed]'
          +(detail?' '+detail:''));return;
      }
      const autoWaiting=confirmedAutoWait(value);
      if(value?.mode!==mode||value.cycleLimit!==preferences.cycleLimit
        ||(value.state==='running'||autoWaiting)&&!Object.entries(limits).every(([key,limit])=>value.limits?.[key]===limit)
        ||value.autoStartPending===true&&!autoWaiting)throw Error('workflow_request_mismatch');
      if(value.state==='running'&&(value.reason!==null||value.startBlocker!==null||value.stopPending!==false||value.recoveryPending!==false))throw Error('workflow_start_unverified');
      acceptWorkflow(value);settled=true;
      if(autoWaiting){
        if(!stopUnconfirmed&&!workflowStopUnconfirmed&&!['stop','disconnect'].includes(pendingJevAction))stopRequested=false;
        setText('workflowControlResult',AUTO_WAIT_DETAILS);
        return;
      }
      const update={strengthThreshold:limits.minRating};
      if(persistQuickStart){
        const saved=await chrome.storage.local.get('workflowPreferences');
        if(generation!==workflowGeneration||providerToken!==providerGeneration)return;
        update.workflowPreferences={...saved.workflowPreferences,mode,cycleLimit:preferences.cycleLimit,countdownCycles:preferences.countdownCycles};
      }
      if(persistQuickStart||state.strengthThreshold!==limits.minRating)await chrome.storage.local.set(update);
      if(!current()||workflowStartBlocked())return;
      if(value.state==='running'&&value.stopPending===false&&value.recoveryPending===false
        &&!stopUnconfirmed&&!workflowStopUnconfirmed&&!['stop','disconnect'].includes(pendingJevAction))stopRequested=false;
      for(const id of LIMIT_INPUTS)if(id!=='autoRunLoss'||mode==='auto')dirtyInputs.delete(id);
      const startup=Object.hasOwn(startupMessages,value.startBlocker)?value.startBlocker:'unknown_startup_blocker';
      const autoRatings=value.state==='running'&&mode==='auto'&&value.purpose==='ratings_only';
      const entryHeld=mode==='auto'&&value.entryRecoveryPending===true;
      setText('workflowControlResult',entryHeld?'Auto started with entries on hold. Eligible entries may resume within this confirmed run after verification.'
        :autoRatings?'Auto started for ratings only. Auto orders are disarmed. '+ratingsBuyHold(value).text+'.'
        :value.state==='running'&&mode==='manual'&&value.purpose==='ratings_only'?(value.manualEntryCheckId
          ?'Manual started for ratings only. Buy checks run automatically during the countdown.'
          :'Manual started for ratings only. '+ratingsBuyHold(value).text+'.')
        :value.reason==='automatic_not_ready'?`Auto startup blocked · ${startup}. ${startupMessages[startup]} ${value.recoveryPending?'Recovering automatically.':value.stopPending?'Stop confirmation pending.':'Automatic recovery is off. Resolve the blocker, then Start Auto again.'}`:value.state==='running'?`${mode==='auto'?'Auto':'Manual'} started: ${describeLimits(value.limits||limits,preferences.cycleLimit,mode)}.`:`Start ${value.state}. ${String(value.reason||'Current inputs required').replaceAll('_',' ')}.`);
    }catch{if(current()){
      if(dispatched){
        workflowStatus={state:'unknown',mode:null,reason:'start_unconfirmed'};workflowCheckedAt=-Infinity;
        setText('workflowControlResult',workflowStartUnconfirmedText);
      }else setText('workflowControlResult','Start is unavailable. The shared Start check did not finish.');
    }}
    finally{
      if(settled&&current())await clearWorkflowStartReceipt(startId).catch(()=>{});
      if(ownedWorkflowStartId===startId)ownedWorkflowStartId=null;
      if(generation===workflowGeneration){startingMode=null;workflowBusy=false;render();}
    }
  }
  async function stopWorkflow(origin){
    setupFailure=null;startingMode=null;
    lastBuyCheck=null;
    autoConfirmation=null;
    const previousUnconfirmed=workflowStopUnconfirmed,providerToken=providerGeneration;
    const generation=++workflowGeneration;workflowBusy=true;workflowStopUnconfirmed=true;privateUiGeneration++;selectedIntent=null;
    if(executionAttempt)delete executionAttempt.receiptDisplay;
    renderActions(Date.now());
    renderWorkflow();
    setText('workflowControlResult','Stopping Jev and new order actions. Observations may continue.');
    const dependency=origin==='collector_dependency';
    try{
      let stoppedReceipt=null;
      const stop=()=>workflowOutcome('WORKFLOW_STOP',dependency?{origin,collectorCommandId:state.collectorCommandId??null}:{});
      const pending=dependency?{reply:stop()}:await withWorkflowStartReceipt(async receipt=>{
        if(generation!==workflowGeneration)return null;
        if(receipt){
          stoppedReceipt={id:receipt.id,stopId:crypto.randomUUID()};
          await saveWorkflowStartReceipt(stoppedReceipt);
          if(generation!==workflowGeneration)return null;
        }
        return {reply:stop()};
      }).catch(()=>generation===workflowGeneration?{reply:stop()}:null);
      if(!pending)return;
      const {value,unconfirmed}=await pending.reply;
      if(generation!==workflowGeneration)return;
      if(unconfirmed)throw Error('workflow_stop_unverified');
      if(dependency&&value?.status==='dependency_stop_superseded'){
        if(providerToken!==providerGeneration)return;
        workflowStopUnconfirmed=previousUnconfirmed;setText('workflowControlResult','Collector state changed before automatic Stop.');
        return value.status;
      }
      const terminal=value?.state==='stopped'&&value.reason==='user_stopped'
        ||value?.state==='completed'&&['countdown_complete','spending_limit_reached','loss_limit_reached'].includes(value.reason);
      const confirmed=(terminal||dependency&&value?.state==='paused'&&value.reason==='source_or_safety_paused')
        &&value.stopPending===false&&value.recoveryPending===false;
      if(!confirmed&&(value?.state!=='paused'||value.reason!=='stop_unconfirmed'||value.stopPending!==true||value.recoveryPending!==false))throw Error('workflow_stop_unverified');
      acceptWorkflow(value);
      if(confirmed&&stoppedReceipt)await clearWorkflowStartReceipt(stoppedReceipt.id,stoppedReceipt.stopId).catch(()=>{});
      if(generation!==workflowGeneration)return;
      setText('workflowControlResult',confirmed
        ?'Run stopped. Already submitted orders still need reconciliation.'
        :'Stop is unconfirmed. Refresh status; do not assume an in-flight order was canceled.');}
    catch{if(generation===workflowGeneration){workflowStatus={state:'unknown',mode:null,reason:'stop_unconfirmed'};workflowCheckedAt=-Infinity;setText('workflowControlResult','Stop is unconfirmed. Refresh status; do not assume an in-flight order was canceled.');}}
    finally{if(generation===workflowGeneration){workflowBusy=false;render();}}
  }
  async function saveWorkflowLimits(){
    if(limitsSaving)return;
    const edits=new Map(LIMIT_INPUTS.filter(id=>dirtyInputs.has(id)).map(id=>[id,String(byId(id)?.value??'').trim()]));
    if(!edits.size)return;
    limitsSaving=true;renderWorkflow();
    try{
      const locks=globalThis.navigator?.locks;
      if(locks)await locks.request('pmai-workflow-limits',()=>saveWorkflowLimitEdits(edits));
      else await saveWorkflowLimitEdits(edits);
    }catch(error){setText('automaticControlResult',`Limits not saved: ${storageError(error)}. Your previous limits still apply.`);}
    finally{limitsSaving=false;render();}
  }
  async function saveWorkflowLimitEdits(edits){
    const {workflowPreferences:saved}=await chrome.storage.local.get('workflowPreferences');
    const preferences=workflowPreferences(saved??null),live=workflowBusy||workflowOwnsRun();
    if(live)for(const id of LIMIT_INPUTS)if(!EV_INPUTS.includes(id))edits.delete(id);
    if(!edits.size)return;
    const limits={...preferences.limits};
    if(edits.has('manualSessionRating'))limits.minRating=Number(edits.get('manualSessionRating'));
    const autoEdited=edits.has('autoSessionRating'),autoMinRating=Number(edits.get('autoSessionRating'));
    if(edits.has('manualSessionRating')&&!validEntryRating(limits.minRating)||autoEdited&&!validEntryRating(autoMinRating)){
      setText('automaticControlResult','Enter a whole-number EV score from 1 to 10.');return;
    }
    const budget=edits.get('autoSessionBudget'),cost=edits.get('autoRunningCost');
    if(budget!==undefined)limits.maxSpendCents=Math.round(Number(budget)*100);
    if(cost!==undefined)limits.runningCostCentsPerOrder=Number(cost);
    if(edits.has('autoSessionContracts'))limits.maxContractsPerCycle=Number(edits.get('autoSessionContracts'));
    if(edits.has('autoMaxPrice'))limits.maxPriceCents=Number(edits.get('autoMaxPrice'));
    if(budget!==undefined&&(!/^\d+(?:\.\d{1,2})?$/.test(budget)||!Number.isSafeInteger(limits.maxSpendCents)||limits.maxSpendCents<1)
      ||edits.has('autoSessionContracts')&&(!Number.isSafeInteger(limits.maxContractsPerCycle)||limits.maxContractsPerCycle<1||limits.maxContractsPerCycle>100000)
      ||edits.has('autoMaxPrice')&&(!Number.isInteger(limits.maxPriceCents)||limits.maxPriceCents<1||limits.maxPriceCents>99)
      ||cost!==undefined&&(!/^\d+(?:\.\d{1,2})?$/.test(cost)||!Number.isFinite(limits.runningCostCentsPerOrder)||limits.runningCostCentsPerOrder>1000000)){
      setText('automaticControlResult','Enter a positive budget, whole contracts, a 1–99¢ price cap and a nonnegative running-cost allowance.');return;
    }
    const armedRating=workflowOwnsRun()&&workflowStatus.mode==='auto'?workflowStatus.automatic?.limits?.minRating:null;
    const inherited=validEntryRating(armedRating)&&!Object.hasOwn(preferences,'autoMinRating')
      ?armedRating:workflowLimits(preferences,'auto').minRating;
    const next={...preferences,limits,...(autoEdited?{autoMinRating}
      :limits.minRating!==preferences.limits.minRating?{autoMinRating:inherited}:{})};
    if(edits.has('autoRunLoss')){
      const maxLossCents=parseAutoLoss(edits.get('autoRunLoss'));
      if(maxLossCents===null){
        setText('automaticControlResult','Enter a positive Auto net loss limit in dollars with up to two decimals, or leave it blank.');return;
      }
      if(maxLossCents===undefined)delete next.autoMaxLossCents;
      else next.autoMaxLossCents=maxLossCents;
    }
    const previous=state.workflowPreferences;
    const threshold=workflowLimits(next,workflowMode()).minRating;
    await chrome.storage.local.set({workflowPreferences:next,...(validEntryRating(threshold)?{strengthThreshold:threshold}:{})});
    if(state.workflowPreferences===previous)state.workflowPreferences=next;
    for(const [id,value]of edits)if(String(byId(id)?.value??'').trim()===value)dirtyInputs.delete(id);
    setText('automaticControlResult',live?'EV levels saved. The Manual minimum applies now. Armed Auto uses the saved trigger on its next evaluation.'
      :'Limits saved. Start Manual or Auto in the header when ready.');
  }
  function acceptAutomation(value){
    if(!value||!['disarmed','armed','paused','submitting','completed'].includes(value.state))throw Error('automation_status_unverified');
    if(value.recoveryPending!==undefined&&typeof value.recoveryPending!=='boolean')throw Error('automation_status_unverified');
    if(['armed','submitting'].includes(value.state)&&(!value.limits||!['maxSpendCents','maxContracts','maxOrders'].every(key=>Number.isSafeInteger(value.limits[key])&&value.limits[key]>0)
      ||(Object.hasOwn(value.limits,'maxLossCents')&&!validAutoLoss(value.limits.maxLossCents))
      ||!Number.isInteger(value.limits.minRating)||value.limits.minRating<1||value.limits.minRating>10
      ||!Number.isInteger(value.limits.roundLimit)||value.limits.roundLimit<0||!Number.isFinite(value.limits.runningCostCentsPerOrder)||value.limits.runningCostCentsPerOrder<0))throw Error('armed_limits_unverified');
    automaticStatus={state:value.state,reason:typeof value.reason==='string'?value.reason:null,recoveryPending:value.recoveryPending===true,canArm:value.canArm===true,
      limits:value.limits||null,progress:value.progress||null,lastReceipt:value.lastReceipt,
      lastSubmissionStage:value.lastSubmissionStage==='execution_uncertain'?value.lastSubmissionStage:null,
      receiptDiagnostic:value.receiptDiagnostic};
    automaticCheckedAt=Date.now();
  }
  function renderAutomation(){
    const fresh=Date.now()-automaticCheckedAt>=0&&Date.now()-automaticCheckedAt<3000;
    const known=fresh&&automaticStatus.state!=='unknown';
    const recovering=known&&automaticStatus.state==='paused'&&automaticStatus.recoveryPending===true;
    const status=recovering?'PAUSED — RECOVERING':known?automaticStatus.state.toUpperCase():'UNVERIFIED';
    const reason=automaticStatus.reason==='loss_limit_reached'?'net loss limit reached'
      :autoEntryReasonText(automaticStatus.reason)??automaticStatus.reason?.replaceAll('_',' ')??'';
    const receipts=new Map([['filled_receipt','fill verified'],['partial_receipt','partial fill verified'],
      ['pending_receipt','order pending'],['terminal_receipt','final status recorded in Executions'],
      ['reference_pending','reference verified, awaiting status'],['completion_unlinked','completion observed, ownership unconfirmed'],
      ['awaiting_receipt','awaiting verification'],['not_clicked','no submission']]);
    const receipt=known&&receipts.get(automaticStatus.lastReceipt);
    setText('automaticStatus',workflowFresh()&&confirmedAutoWait(workflowStatus)
      ?'Automatic submission: orders blocked while entry checks run.'
      :`Automatic submission: ${status}${reason?' · '+reason:''}.${recovering?' The existing run resumes automatically after verified fresh inputs.':''}${receipt?' Latest Auto receipt · '+receipt+'.':''}`+(known?autoReceiptWarning(automaticStatus):''));
    const p=automaticStatus.progress,limits=automaticStatus.limits;
    const money=value=>Number.isFinite(value)?'$'+(value/100).toFixed(2):'unknown';
    const lossLimit=validAutoLoss(limits?.maxLossCents)?' Net loss limit $'+formatAutoLoss(limits.maxLossCents)+'.':'';
    setText('automaticProgress',p?`Run spend ${money(p.spentCents)}; reserved ${money(p.reservedCents)} / ${money(limits?.maxSpendCents)} budget. Entry contracts ${p.contracts??'unknown'}. Market cycles ${p.elapsedRounds??'unknown'}.${lossLimit}`:'No verified run progress.');
    const roundLimit=providerStatus?.settings?.roundLimit;
    setText('automaticRoundLimit',Number.isInteger(roundLimit)?`Current analysis limit: ${roundLimit===0?'unlimited cycles':roundLimit+' market cycles'}. Choose the next run length in the header.`:'Choose Unlimited or Countdown in the header.');
    renderWorkflow();
  }
  async function privateRequest(event,proposal,extra={}){
    let timer;
    try {
      privateSequence=Math.max(privateSequence+1,Date.now());
      const lifetime=['PREPARE','PREPARE_CANCEL'].includes(event)?8000:2000;
      const response=await Promise.race([chrome.runtime.sendMessage({type:'privateTicket',event,proposal,...extra,commandId:privateSequence,expiresAt:Math.min(Date.now()+lifetime,Number.isFinite(extra.expiresAt)?extra.expiresAt:Infinity)}),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('ticket_timeout')),lifetime+1000);})]);
      return response;
    }catch{return {status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'},order:{kind:'UNKNOWN',reason:'request_outcome_unconfirmed'}};}
    finally{clearTimeout(timer);}
  }
  function positionIdentity(){
    const o=state.observation;
    return o?.roundKey&&o?.sourceUrl?JSON.stringify([o.roundKey,o.sourceUrl,PublicRecords.contractFingerprint(o)]):null;
  }
  function privateContextKey(){return JSON.stringify([state.enabled,state.eventTabId,state.collectorCommandId,positionIdentity()]);}
  function privateOperationCurrent(operation){return operation.generation===privateUiGeneration&&operation.context===privateContextKey();}
  function beginPrivateMutation(){
    if(privateMutation)return null;
    privateMutation={generation:++privateUiGeneration,context:privateContextKey()};return privateMutation;
  }
  function receiptDisplayBinding(binding){
    const o=state.observation;
    if(!currentMarketReady()||!Array.isArray(o?.conflicts)||!currentObservationBound(o)||typeof binding?.documentId!=='string'||!binding.documentId.trim()
      ||binding.tabId!==state.eventTabId||binding.collectorCommandId!==state.collectorCommandId
      ||binding.roundKey!==o.roundKey||binding.sourceUrl!==o.sourceUrl||binding.contractFingerprint!==PublicRecords.contractFingerprint(o))return null;
    return JSON.stringify([privateContextKey(),binding.documentId]);
  }
  function refreshReceiptDisplay(){
    const display=executionAttempt?.receiptDisplay;
    if(display&&(display.binding!==receiptDisplayBinding(privateSnapshot?.binding)||display.text&&!isOwnSubmissionUnknown(manualStatus)))
      delete executionAttempt.receiptDisplay;
  }
  function beginExecutionAttempt(review){
    executionAttempt={roundKey:review.binding?.roundKey,reviewId:review.id,side:review.side,uncertain:true};
    const binding=receiptDisplayBinding(review.binding);
    if(binding&&binding===receiptDisplayBinding(privateSnapshot?.binding))executionAttempt.receiptDisplay={binding};
    manualStatus={...manualStatus,kind:'SUBMITTING'};render();
  }
  function pendingNativeOrderNotice(value){
    return value?.snapshot==null&&value?.status?.kind==='PAUSED'&&value.status.reason==='native_order_pending';
  }
  function currentBuyCheck(check){
    // A failed READ clears the private snapshot. Keep only this non-execution
    // notice against the original public market until the ticket returns.
    if(check.context){
      if(check.context!==privateContextKey()||check.run!==workflowGeneration||!currentMarketReady()
        ||!Array.isArray(state.observation?.conflicts)||!currentObservationBound(state.observation))return false;
      if(!privateSnapshot||!check.binding)return true;
    }
    return check.binding===receiptDisplayBinding(privateSnapshot?.binding);
  }
  function checkReceiptDeadline(at){
    if(manualStatus.kind!=='AWAITING_RECEIPT')return;
    const {scope,reason,review,observeUntil}=manualStatus;
    if(scope==='app-owned-entry'&&reason==='awaiting_receipt'&&review?.id&&review.action==='BUY'
      &&review.binding?.roundKey===state.observation?.roundKey&&(!executionAttempt||executionAttempt.reviewId===review.id)
      &&Number.isSafeInteger(observeUntil)&&at<observeUntil&&observeUntil<=at+60000&&observeUntil<=Date.parse(state.observation?.window?.end))return;
    manualStatus={kind:'UNKNOWN',reason:'own_submission_unresolved',review};
    if(executionAttempt)void reportExecutionSafety(true,executionAttempt.roundKey);
  }
  function acceptPrivate(value,fromCommit=false){
    if(!fromCommit&&pendingNativeOrderNotice(value)){
      privateStatus=value.status;
      return;
    }
    if(value?.snapshot){privateSnapshot=value.snapshot;privateSnapshotContext=privateContextKey();acceptExecutionBook(value.executionBook||null);}
    const p=privateSnapshot?.position,b=privateSnapshot?.binding,o=state.observation;
    const age=Date.now()-Date.parse(privateSnapshot?.observedAt);
    const matched=b?.roundKey===o?.roundKey&&b?.sourceUrl===o?.sourceUrl&&b?.collectorCommandId===state.collectorCommandId
      &&b.contractFingerprint===PublicRecords.contractFingerprint(o)&&age>=0&&age<5000;
    if(matched&&p?.state==='held'&&['YES','NO'].includes(p.side)&&Number.isSafeInteger(p.quantity)&&p.quantity>0){
      retainedPosition={identity:positionIdentity(),position:{...p}};
      if(selectedIntent?.action==='BUY'||selectedIntent?.side!==p.side)selectedIntent=null;
    }else if(matched&&p?.state==='none')retainedPosition=null;
    if(value?.status&&typeof value.status==='object')privateStatus=value.status;
    if(value?.order&&typeof value.order==='object')manualStatus=value.order;
    checkReceiptDeadline(Date.now());
    if(executionAttempt){
      refreshReceiptDisplay();
      const display=executionAttempt.receiptDisplay;
      if(fromCommit&&display&&isOwnSubmissionUnknown(value?.order)&&display.binding===receiptDisplayBinding(value.snapshot?.binding))
        display.text=unconfirmedReceiptMessage(value.order.receiptDiagnostic)||completionDiagnosticText.get(value.order.receiptDiagnostic);
      const uncertain=['UNKNOWN','SUBMITTING'].includes(manualStatus.kind);
      const reconciled=['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(manualStatus.kind)
        &&(executionBook?.currentRound?.ownOrders?.state==='known'||privateSnapshot?.orders?.state==='known')&&privateSnapshot?.binding?.roundKey===executionAttempt.roundKey;
      const sameReview=typeof executionAttempt.reviewId==='string'&&value?.order?.review?.id===executionAttempt.reviewId;
      if(sameReview&&(reconciled||fromCommit&&value.order.noClickConfirmed===true))executionAttempt.uncertain=false;
      if(uncertain||reconciled)void reportExecutionSafety(uncertain,executionAttempt.roundKey);
    }
  }
  async function reportExecutionSafety(active,roundKey){
    const key=JSON.stringify([active,roundKey]);if(executionSafetyReported===key)return;
    executionSafetyReported=key;
    try{await providerPost('/safety/issue',{reason:'execution_uncertain',active,roundKey});}
    catch{if(executionSafetyReported===key)executionSafetyReported=null;}
  }
  async function refreshOwnPool(budgetOnly=false){
    if(ownPoolBusy||budgetReadPending)return;
    budgetReadPending=true;
    const generation=budgetReadGeneration;
    try{
      const value=await chrome.runtime.sendMessage({type:'OWN_POOL_STATUS'});
      if(generation!==budgetReadGeneration)return;
      if(value?.scope!=='app-owned-entry')throw Error('working_budget_read_unverified');
      acceptBudgetBook(value);
      if(!budgetOnly)acceptExecutionBook(value);
    }catch{
      if(generation!==budgetReadGeneration)return;
      const unavailable={scope:'app-owned-entry',state:'blocked',reason:'own_ledger_unavailable'};
      acceptBudgetBook(unavailable);
      if(!budgetOnly)acceptExecutionBook(unavailable);
    }finally{budgetReadPending=false;renderWorkingBudget();}
  }
  let accountReading=false,accountVersion=0,accountRefreshAt=0;
  function renderSubmissionIntervals(report,checkedAt,stale){
    const period=byId('entryPeriod'),results=byId('entryResults');
    if(!period||!results)return;
    const rows=report?.rows;
    const previous=period.value;
    period.onchange=null;
    if(!Array.isArray(rows)||rows.length!==30){
      results.hidden=true;
      period.disabled=true;
      period.replaceChildren?.();
      setText('entryStatus','Verified submission history unavailable.');
      return;
    }
    const amount=n=>Number.isFinite(n)?(n>0?'+':'')+Number(n.toFixed(2))+'¢':'—';
    const clock=s=>Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
    period.replaceChildren(...rows.map(row=>new Option(clock(row.secondsLeft)+' left · '+row.entries
      +(row.entries===1?' submission':' submissions'),String(row.secondsLeft))));
    if(previous)period.value=previous;
    period.disabled=false;
    const snapshot=checkedAt?' · '+(stale?'Saved snapshot ':'Snapshot ')+new Date(checkedAt).toLocaleString():'';
    const unassigned=report.unassigned?' · '+report.unassigned+' confirmed without verified submission time':'';
    const uncertain=report.unassignedUnconfirmed?' · '+report.unassignedUnconfirmed+' unconfirmed without verified submission time':'';
    function show(){
      const row=rows[period.selectedIndex];
      const progress=row.entries<30?row.entries+' of 30 verified submissions':row.entries+' verified submissions · 30-submission milestone reached';
      setText('entryStatus',progress+snapshot+unassigned+uncertain);
      const {states,canceledUnfilled,expiredUnfilled}=row;
      const unfilledStatuses=[[canceledUnfilled,'canceled'],[expiredUnfilled,'expired']]
        .filter(([count])=>count>0).map(([count,label])=>count+' '+label).join(', ');
      const outcomes=[
        [states.PENDING,'pending'],[states.PARTIALLY_FILLED,'partially filled'],[states.FILLED,'filled'],
        [canceledUnfilled+expiredUnfilled,'canceled or expired unfilled ('+unfilledStatuses+')'],
        [states.CANCELED-canceledUnfilled,'canceled after a fill'],[states.REJECTED,'rejected'],
        [states.EXPIRED-expiredUnfilled,'expired after a fill'],[states.SETTLED,'settled'],
        [states.UNKNOWN,'unknown'],[row.unconfirmed,'unconfirmed attempt'+(row.unconfirmed===1?'':'s')]
      ].filter(([count])=>count>0).map(([count,label])=>count+' '+label);
      if(row.closedWithoutFill)outcomes.push(row.closedWithoutFill+' closed without a fill');
      setText('entryActual',outcomes.length?outcomes.join(' · '):'No verified submissions in this bucket.');
      const settledCount=row.wins+row.losses;
      const settled=settledCount?row.wins+(row.wins===1?' win':' wins')+' · '+row.losses+(row.losses===1?' loss':' losses')
        +' · '+Number((100*row.wins/settledCount).toFixed(1))+'% of '+settledCount+' matched settlements':'No matched settlements in this bucket.';
      setText('entrySettled',settled);
      setText('entryNet',row.netCents===null?'Realized net unavailable.':'Realized net after fees '+amount(row.netCents)
        +' · Paid fees '+Number(row.feeCents.toFixed(2))+'¢');
      setText('entryUnreconciled',row.unresolvedContracts?row.unresolvedContracts+' unreconciled filled contracts':'');
      results.hidden=false;
    }
    period.onchange=show;
    show();
  }

  function showAccountHistory(data){
    const checked=Number.isSafeInteger(data?.checkedAt)&&data.checkedAt>0&&data.checkedAt<=Date.now()
      &&['history_partial','history_range_read'].includes(data.status);
    const rate=checked&&Number.isFinite(data.actualRate)?Number((data.actualRate*100).toFixed(1))+'%':'—';
    setText('accountRate',rate);
    setText('accountOutcomes',checked?data.wins+' wins · '+data.losses+' losses':'');
    const net=checked?data.netCents:null;
    setText('accountNet',Number.isSafeInteger(net)?(net<0?'−':'')+'$'+(Math.abs(net)/100).toFixed(2):'—');
    setText('accountTrades',checked?data.buys+' buys · '+data.sells+' filled sells':'');
    const info=checked?[
      (data.status==='history_partial'?'Partial history':'History checked')+' · '+new Date(data.checkedAt).toLocaleString(),
      data.pairedPayouts+' matched payouts · '+data.pairedSells+' matched sales',
      data.pending?data.pending+' unmatched buys':null,
      data.omitted?data.omitted+' previously seen markets missing on refresh, excluded':null,
      data.ambiguous?data.ambiguous+' ambiguous markets excluded':null,
      data.unverified?data.unverified+' unverified cards excluded':null
    ].filter(Boolean).join('. '):'No verified account history read yet.';
    setText('accountCoverage',info);
  }
  async function readAccountHistory(scan=false){
    const button=byId('readPredictActivity');
    if(!button||accountReading)return;
    const version=++accountVersion;
    accountRefreshAt=Date.now()+60000;
    if(scan){
      button.disabled=accountReading=true;
      setText('accountReadStatus','Reading the observer’s private History tab…');
    }
    try{
      const result=await chrome.runtime.sendMessage({type:scan?'PREDICT_ACTIVITY_READ':'PREDICT_ACTIVITY_STATUS'});
      if(version!==accountVersion)return;
      const success=['history_range_read','history_partial'].includes(result?.status);
      if(success||!scan)showAccountHistory(result);
      const reasons={
        inactive:'Start Observer before refreshing history.',
        ledger_unavailable:'The saved app profile could not be verified.',
        history_opening:'History is opening. Wait for it to load before refreshing.',
        history_tab_required:'Activity needs the untouched background History tab opened by Observer. Hiding your own tab won’t enable scanning. Saved history is unchanged.',
        submission_pending:'Receipt checks take priority. Refresh again when they finish.',
        history_save_failed:'Could not verify the saved history.',
        history_unverified:'The page changed or could not be verified. Keep the observer’s History tab in the background.'
      };
      if(scan||success)setText('accountReadStatus',success?'':reasons[result?.status]||'Could not refresh account history.');
    }catch{if(version===accountVersion)setText('accountReadStatus','Could not read account history.');}
    finally{if(scan)button.disabled=accountReading=false;}
  }

  async function checkPredictHistory(){
    const button=byId('checkPredictHistory');
    if(!button||button.disabled)return;
    button.disabled=true;
    setText('predictHistoryStatus','Checking Predict history for matching receipts…');
    try{
      const result=await chrome.runtime.sendMessage({type:'OWN_HISTORY_READ'});
      const status=result?.status;
      const message=status==='history_checked'
        ?result.updated>0?`Verified updates for ${result.updated} app order${result.updated===1?'':'s'}.`
          :result.corroborated>0?'No new order reference.':'No new matching broker evidence. Unverified commitments stay reserved.'
        :status==='submission_pending'?'Wait for the active submission to finish before checking history.'
        :status==='history_tab_required'?'Use one Account → History tab with Predictions selected in the same window as the BTC event. Expand the matching receipt, then check again. This check leaves Activity unchanged.'
        :status==='no_known_receipts'?'No app receipts are ready for a history check. Unverified commitments stay reserved.'
        :'Predict history could not be verified. Commitments are unchanged.';
      const comparison=status==='history_checked'&&Number.isSafeInteger(result.corroborated)
        ?result.corroborated>0?` ${result.corroborated} expanded order${result.corroborated===1?' matches':'s match'} the ticket terms. This does not prove ownership. Costs stay reserved without an order reference.`
          :' No unique match for the unverified ticket. Expand the order in Predict history and check again.'
        :'';
      setText('predictHistoryStatus',message+comparison);
      if(status==='history_checked'&&(result.updated>0||result.corroborated>0))await refreshOwnPool();
    }catch{setText('predictHistoryStatus','Predict history could not be verified. Retry the history check.');}
    finally{button.disabled=false;}
  }
  function workingBudgetStopped(){
    return workflowFresh()&&['stopped','completed'].includes(workflowStatus.state)&&!workflowStatus.stopPending&&!workflowStatus.recoveryPending;
  }
  async function saveWorkingBudget(){
    if(ownPoolBusy||!workingBudgetBook?.budget||!workingBudgetStopped())return;
    const raw=byId('ownPoolBudget')?.value?.trim();
    const [whole,fraction='']=(raw||'').split('.'),declaredCapCents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
    if(!/^\d+(?:\.\d{1,2})?$/.test(raw||'')||!Number.isSafeInteger(declaredCapCents)||declaredCapCents<1||declaredCapCents>2000000000){
      ownPoolSaveResult='Enter a positive amount with up to two decimal places.';render();return;
    }
    const errors={
      working_budget_amount_invalid:'Enter a positive amount with up to two decimal places.',
      working_budget_not_stopped:'Stop the countdown and wait for any submission to finish before saving.',
      working_budget_save_pending:'A working budget save is already in progress.',
      working_budget_submission_pending:'An order submission is still in flight. Wait for its status before saving the budget.',
      declared_pool_required:'Set the working budget before editing it.'
    };
    ownPoolBusy=true;budgetReadGeneration++;ownPoolSaveResult='Saving working budget…';renderWorkingBudget();
    try{
      const result=await chrome.runtime.sendMessage({type:'OWN_POOL_UPDATE',declaredCapCents});
      if(result?.saved===true&&result.book?.scope==='app-owned-entry'&&verifiedBudget(result.book.budget)&&result.book.budget.declaredCapCents===declaredCapCents){
        if(!acceptBudgetBook(result.book)){
          ownPoolSaveResult='A newer working budget was already received. Check the displayed cap.';
          return;
        }
        const input=byId('ownPoolBudget');
        if(input.value.trim()===raw){
          dirtyInputs.delete('ownPoolBudget');
          input.value=(declaredCapCents/100).toFixed(2);
          ownPoolSaveResult='Working budget saved.';
        }else ownPoolSaveResult='Working budget saved. Your current edit is unsaved.';
      }else{
        const message=Object.hasOwn(errors,result?.reason)?errors[result.reason]:null;
        if(!message)throw Error('budget_save_unverified');
        ownPoolSaveResult=message;
      }
    }catch{
      unverifiedBudgetCap=declaredCapCents;
      acceptBudgetBook({scope:'app-owned-entry',state:'blocked',reason:'own_ledger_unavailable'});
      ownPoolSaveResult='Failed to verify the working budget save. Checking the saved cap again.';
    }finally{ownPoolBusy=false;render();}
  }
  async function enrollOwnPool(){
    if(ownPoolBusy||workflowOwnsRun()||lastOwnPoolBudget||workingBudgetBook?.reason!=='declared_pool_required')return;
    const raw=byId('ownPoolBudget')?.value?.trim();
    if(!/^\d+(?:\.\d{1,2})?$/.test(raw||'')||byId('ownPoolConfirm')?.checked!==true){setText('ownPoolStatus','Enter a declared amount and confirm there is no earlier unconfirmed app submission.');return;}
    const [whole,fraction='']=raw.split('.'),declaredCapCents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
    if(!Number.isSafeInteger(declaredCapCents)||declaredCapCents<1||declaredCapCents>2000000000){setText('ownPoolStatus','Enter a positive amount in whole cents.');return;}
    ownPoolBusy=true;budgetReadGeneration++;render();
    try{
      const result=await chrome.runtime.sendMessage({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents});
      acceptBudgetBook(result);acceptExecutionBook(result);
    }catch{
      const unavailable={scope:'app-owned-entry',state:'blocked',reason:'own_ledger_unavailable'};
      acceptBudgetBook(unavailable);acceptExecutionBook(unavailable);
    }
    finally{ownPoolBusy=false;if(byId('ownPoolConfirm'))byId('ownPoolConfirm').checked=false;render();}
  }
  async function refreshPrivateTicket(){
    if(!globalThis.Proposals||privateRead||privateMutation||isSettings)return;
    const read={generation:privateUiGeneration,context:privateContextKey()};privateRead=read;
    let mutation=null;
    try{
      const response=await privateRequest('READ');if(!privateOperationCurrent(read)||privateMutation)return;acceptPrivate(response);
      if(!sourceRecoveryWaiting()&&providerReachable&&!pendingJevAction&&manualWorkflowReady()&&selectedIntent&&['ARMED','SYNCING'].includes(privateStatus.kind)){
        const p=actionProposals()?.sides[selectedIntent.side]?.find(value=>value.action===selectedIntent.action);
        if(stopRequested||actionBlock(p)!==null||p.action==='BUY'&&(!p.syncEligible||p.strength<actionThreshold()))return;
        mutation=beginPrivateMutation();if(!mutation)return;render();
        const update=await privateRequest('UPDATE',{...p,threshold:actionThreshold(),entryAuthority:selectedIntent.entryAuthority});if(!privateOperationCurrent(mutation))return;acceptPrivate(update);
      }
    }finally{if(privateRead===read)privateRead=null;if(mutation&&privateMutation===mutation)privateMutation=null;render();}
  }
  function buyIntent(p){
    return {proposal:p,owner:JSON.stringify([receiptDisplayBinding(privateSnapshot?.binding),executionBook?.activeRun?.runId,
      executionBook?.ledgerId,p?.eligibilityScope,workflowGeneration,workflowStatus.mode,workflowStatus.deadline,entryAuthority?.instance,entryAuthority?.epoch])};
  }
  function changedBuyIntent(original,p){
    const selected=original?.proposal;
    if(!selected||!p||original.owner!==buyIntent(p).owner)return 'proposal_changed';
    if(!Number.isFinite(selected.validUntil)||Date.now()>=selected.validUntil||Date.now()<selected.validFrom)return 'proposal_expired';
    if(p.askCents!==selected.askCents||p.bidCents!==selected.bidCents)return 'quote_changed';
    if(!p.id||p.id!==selected.id||p.quantity!==selected.quantity||p.limits?.recommendedCents!==selected.limits?.recommendedCents)
      return 'proposal_changed';
    return null;
  }
  async function selectProposal(side,action){
    if(manualStatus.kind==='AWAITING_RECEIPT'||action==='BUY'&&(newBuyBlock()||buyReviewControlUnavailable()))return;
    if(privateMutation||pendingJevAction||state.enabled!==true||providerStatus?.safety?.state==='paused'||sourceRecoveryWaiting())return;
    if(action==='BUY'&&workflowStatus.mode==='auto'){
      const shown=displayedBuys.get(side);
      const current=actionProposals()?.sides[side]?.find(p=>p.action==='BUY');
      if(actionBlock(current)!==null||changedBuyIntent(shown,current)){renderActions(Date.now());return;}
      const mutation=beginPrivateMutation();
      if(!mutation)return;
      const p=shown.proposal;
      const request={side,runId:workflowStatus.automatic.entryClickRunId,proposalId:p.id,
        documentId:privateSnapshot.binding.documentId,bidCents:p.bidCents,askCents:p.askCents,quantity:p.quantity,
        limitCents:p.limits.recommendedCents,expiresAt:Math.min(Date.now()+2000,p.validUntil)};
      renderActions(Date.now());
      try{
        await workflowRequest('AUTO_BUY',request);
      }catch{}finally{
        if(privateMutation===mutation)privateMutation=null;
        await refreshWorkflow();renderActions(Date.now());
      }
      return;
    }
    if(!manualWorkflowReady()){
      if(action==='BUY'&&workflowStatus.mode==='manual')renderActions(Date.now());
      return;
    }
    // Keep the terms shown on the card before PAUSE or a fresh account read can replace them.
    const selected=action==='BUY'?displayedBuys.get(side):null;
    const candidate=actionProposals()?.sides[side]?.find(value=>value.action===action);
    if(action==='BUY'?(!selected||actionBlock(candidate)!==null||changedBuyIntent(selected,candidate))
      :privateRead&&actionBlock(candidate)!==null){
      render();return;
    }
    const mutation=beginPrivateMutation();if(!mutation)return;
    let binding=null;
    if(action==='BUY')lastBuyCheck=null;
    let stage='ticket check';
    const authority=entryAuthority;selectedIntent={side,action,entryAuthority:authority};render();
    try{
      const pause=await privateRequest('PAUSE');if(!privateOperationCurrent(mutation))return;
      const value=await privateRequest('READ');if(!privateOperationCurrent(mutation))return;
      const unverified=!value?.snapshot||value.status?.kind==='UNKNOWN'||['UNKNOWN','SUBMITTING'].includes(value.order?.kind);
      if(action==='BUY'&&unverified){
        const detail=pendingNativeOrderNotice(value)?'A native order is pending'
          :!pause?.status||pause.status.kind==='UNKNOWN'?'The order form pause is unconfirmed'
          :ticketIdentityMessage(value?.snapshot?.ticket?.reason)||ticketIdentityMessage(value?.status?.reason)
            ||ticketIdentityMessage(value?.order?.reason)||'Could not verify the order form';
        lastBuyCheck={side,stage:'ticket',reason:'private_read_unverified',context:mutation.context,run:workflowGeneration,binding:receiptDisplayBinding(privateSnapshot?.binding),at:Date.now(),
          message:`Last Buy ${side} stopped during ticket check. ${detail}. Check Robinhood history for order status.`};
      }
      if(pendingNativeOrderNotice(value)){privateSnapshot=null;acceptPrivate(value);return;}
      privateSnapshot=unverified?null:value.snapshot;acceptPrivate(unverified?{...value,snapshot:null}:value);
      if(action==='BUY')binding=receiptDisplayBinding(privateSnapshot?.binding);
      if(manualStatus.kind==='AWAITING_RECEIPT'||action==='BUY'&&newBuyBlock())return;
      if(unverified){if(!['UNKNOWN','SUBMITTING'].includes(manualStatus.kind))manualStatus={kind:'UNKNOWN',reason:'private_read_unverified'};return;}
      if(action==='HOLD'){manualStatus={kind:'IDLE',reason:'holding_confirmed_position'};return;}
      if(sourceRecoveryWaiting()){manualStatus={kind:'PAUSED',reason:'waiting_for_fresh_data'};return;}
      if(action==='BUY'&&buyReviewControlUnavailable()){
        manualStatus={kind:'PAUSED',reason:'review_control_unavailable'};return;
      }
      const proposal=actionProposals()?.sides[side]?.find(value=>value.action===action);
      const entryDecision=action==='BUY'?Proposals.entryDecision(proposal,entryRating('manual'),Date.now()):null;
      if(proposal?.reviewOnlyId|| (entryDecision?!entryDecision.eligible:!proposal?.eligible)){manualStatus={kind:'PAUSED',reason:entryDecision?.blocker||proposal?.reasons?.[0]||'proposal_unavailable'};return;}
      const changed=action==='BUY'&&changedBuyIntent(selected,proposal);
      if(changed){manualStatus={kind:'PAUSED',reason:changed};return;}
      manualStatus={kind:'PREPARING'};render();
      stage='form preparation';
      const result=await privateRequest('PREPARE',{...proposal,entryAuthority:authority});if(!privateOperationCurrent(mutation))return;acceptPrivate(result);
      if(manualStatus.kind!=='REVIEW_READY'||!manualStatus.review?.id){
        if(['review_mapping_unavailable','review_fields_unverified','review_not_verified','proposal_expired','proposal_changed',
          'reviewed_edge_unverified','reviewed_edge_not_positive','review_changed'].includes(manualStatus.reason))stage='Review verification';
        return;
      }
      stage='Review verification';
      await refreshWorkflow();if(!privateOperationCurrent(mutation))return;
      if(!manualWorkflowReady()||sourceRecoveryWaiting()){manualStatus={kind:'PAUSED',reason:sourceRecoveryWaiting()?'waiting_for_fresh_data':'workflow_stopped'};await privateRequest('PAUSE');return;}
      const current=actionProposals()?.sides[side]?.find(value=>value.action===action),review=manualStatus.review;
      const reason=selected&&changedBuyIntent(selected,current)||(
        action==='BUY'&&Date.now()>=proposal.validUntil?'proposal_expired'
        :action==='BUY'&&current&&(current.askCents!==proposal.askCents||current.bidCents!==proposal.bidCents)?'quote_changed'
        :current?.id!==proposal.id?'proposal_changed'
        :review.action!==action||review.side!==side||review.quantity!==proposal.quantity
          ||review.limitCents!==proposal.limits.recommendedCents||review.binding?.roundKey!==proposal.roundKey?'review_changed'
        :action==='BUY'?reviewedBuyBlock(current,review,mutation):current?.eligible?null:'proposal_changed');
      if(reason){manualStatus={kind:'PAUSED',reason};await privateRequest('PAUSE');return;}
      stage=null;
      beginExecutionAttempt(review);
      const receipt=await privateRequest('COMMIT',undefined,{reviewId:review.id,...(action==='BUY'?{expiresAt:Math.min(selected.proposal.validUntil,proposal.validUntil,current.validUntil,Date.parse(review.preparedAt)+5000)}:{})});if(!privateOperationCurrent(mutation))return;acceptPrivate(receipt,true);
    }finally{
      if(stage&&binding&&privateOperationCurrent(mutation)&&!stopRequested&&binding===receiptDisplayBinding(privateSnapshot?.binding)){
        const reason=manualStatus.reason;
        const safeReason=PublicRecords.manualUiBlocker(reason)||'unrecognized_blocker';
        const detail=ticketIdentityMessage(reason)||(safeReason&&safeReason!=='unrecognized_blocker'?actionBlockText(safeReason):null);
        lastBuyCheck={side,binding,at:Date.now(),reason:safeReason,
          stage:stage==='Review verification'?'review':stage==='form preparation'?'prepare':'ticket',
          message:`Last Buy ${side} stopped during ${stage}. ${detail?detail+'. ':''}No final click from this attempt.`};
      }
      if(privateMutation===mutation)privateMutation=null;render();if(manualStatus.kind==='REVIEW_READY')byId('manualReviewCard')?.scrollIntoView?.({block:'nearest'});
    }
  }
  // A separate Review may survive a new quote, forecast, ticket document or workflow owner.
  function reviewedBuyBlock(proposal,review,owner=null){
    const blocker=actionBlock(proposal,true,owner,true);
    if(blocker)return blocker;
    if(stopRequested||workflowStopUnconfirmed||workflowStatus.stopPending||workflowStatus.recoveryPending||!manualWorkflowReady())return 'workflow_stopped';
    const held=executionAttempt?.roundKey===review.binding?.roundKey&&
      (executionAttempt.reviewId===review.id||executionAttempt.uncertain===true);
    if(held)return 'own_submission_unresolved';
    const preparedAt=Date.parse(review.preparedAt),at=Date.now(),binding=receiptDisplayBinding(review.binding);
    if(!Number.isFinite(preparedAt)||at<preparedAt||at>=preparedAt+5000)return 'review_expired';
    if(typeof proposal?.id!=='string'||!proposal.id||proposal.id!==review.proposalId)return 'proposal_changed';
    if(!binding||binding!==receiptDisplayBinding(privateSnapshot?.binding)||review.verified!==true||!review.fingerprint
      ||review.timeInForce!=='Good till date'||!review.expiration||review.action!=='BUY'
      ||proposal.roundKey!==review.binding.roundKey||proposal.contractFingerprint!==review.binding.contractFingerprint
      ||proposal.side!==review.side||proposal.quantity!==review.quantity||proposal.limits?.recommendedCents!==review.limitCents)return 'review_changed';
    const edge=Proposals.reviewedEntryProblem(proposal,review,entryRating('manual'));
    if(edge)return edge;
    if(proposal.eligibilityScope==='app-owned-entry'&&(!Number.isSafeInteger(proposal.availableDeclaredCents)
      ||review.quantity*review.limitCents+review.feesCents>proposal.availableDeclaredCents))return 'declared_cap_exceeded';
    return null;
  }
  function sameBuyReview(a,b){
    return !!b&&['id','proposalId','action','side','quantity','limitCents','feesCents','preparedAt','fingerprint','timeInForce','expiration']
      .every(k=>a[k]===b[k])&&receiptDisplayBinding(a.binding)===receiptDisplayBinding(b.binding);
  }
  async function submitManualOrder(){
    if(privateMutation||manualStatus.kind!=='REVIEW_READY'||!manualStatus.review?.id||providerStatus?.safety?.state==='paused'||sourceRecoveryWaiting()||!manualWorkflowReady())return;
    if(['BUY','BUY_MORE'].includes(manualStatus.review.action)&&entryChange&&!entryChange.confirmed)return;
    const mutation=beginPrivateMutation();if(!mutation)return;
    const review=manualStatus.review;
    try {
      let expiresAt;
      if(review.action==='BUY'){
        const currentBuy=()=>actionProposals()?.sides?.[review.side]?.find(p=>p.action==='BUY');
        const reject=reason=>{manualStatus={kind:'PAUSED',reason};};
        const original=currentBuy(),initial=reviewedBuyBlock(original,review,mutation);
        if(initial){reject(initial);return;}
        const epoch=workflowGeneration;
        const runStamp=()=>JSON.stringify([workflowStatus.cycleLimit,workflowStatus.deadline??null,
          workflowStatus.diagnostic?.operation==='start'?workflowStatus.diagnostic.sequence:null,
          executionBook?.activeRun?.runId??null,entryAuthority?.instance??null,entryAuthority?.epoch??null]);
        const origin=runStamp();
        const read=await privateRequest('READ');
        if(!privateOperationCurrent(mutation)||workflowGeneration!==epoch)return;
        if(!read?.snapshot||read.status?.kind==='UNKNOWN'||read.order?.kind!=='REVIEW_READY'){
          acceptPrivate(read);
          if(manualStatus.kind==='REVIEW_READY')reject('private_read_unverified');
          return;
        }
        if(!sameBuyReview(review,read.order.review)){reject('review_changed');return;}
        acceptPrivate(read);
        let status;
        try{status=await workflowRequest('WORKFLOW_STATUS');}
        catch{if(privateOperationCurrent(mutation))reject('run_status_unverified');return;}
        if(!privateOperationCurrent(mutation)||workflowGeneration!==epoch)return;
        try{acceptWorkflow(status);}catch{reject('run_status_unverified');return;}
        const current=currentBuy(),reason=reviewedBuyBlock(current,read.order.review,mutation);
        if(reason||origin!==runStamp()||original.id!==current?.id){reject(reason||'proposal_changed');return;}
        if(original.askCents!==current.askCents||original.bidCents!==current.bidCents){reject('quote_changed');return;}
        expiresAt=Math.min(original.validUntil,current.validUntil,Date.parse(review.preparedAt)+5000);
        if(!Number.isFinite(expiresAt)||Date.now()>=expiresAt){reject('fresh_entry_evidence_required');return;}
      }
      beginExecutionAttempt(review);
      const response=await privateRequest('COMMIT',undefined,{reviewId:review.id,...(expiresAt!==undefined?{expiresAt}:{})});
      if(privateOperationCurrent(mutation))acceptPrivate(response,true);
    }
    finally {if(privateMutation===mutation)privateMutation=null;render();}
  }
  async function prepareCancellation(orderId){
    if(manualStatus.kind==='AWAITING_RECEIPT')return;
    if(workflowStatus.purpose==='ratings_only'||providerStatus?.purpose==='ratings_only')return;
    const mutation=beginPrivateMutation();if(!mutation)return;
    manualStatus={kind:'PREPARING'};render();
    try {const response=await privateRequest('PREPARE_CANCEL',undefined,{orderId});if(privateOperationCurrent(mutation))acceptPrivate(response);}
    finally {if(privateMutation===mutation)privateMutation=null;render();if(manualStatus.kind==='REVIEW_READY')byId('manualReviewCard')?.scrollIntoView?.({block:'nearest'});}
  }
  async function pausePrivate(){
    const mutation={generation:++privateUiGeneration,context:privateContextKey()};privateMutation=mutation;render();
    try {const response=await privateRequest('PAUSE');if(privateOperationCurrent(mutation))acceptPrivate(response);}
    finally {if(privateMutation===mutation)privateMutation=null;render();}
  }

  async function notifyCollectorStop(id) {
    try {
      const response = await fetch('http://127.0.0.1:8765/collector', {
        method:'POST',
        headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
        body:JSON.stringify({active:false, commandId:id}), signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
    } catch {
      await chrome.storage.local.set({logStatus:'Companion unavailable'});
    }
  }

  async function saveExport(format) {
    if (exporting) return;
    exporting = true;
    setText('exportStatus', 'Preparing local export…');
    try {
      const value = await ExportData.loadExport(fetch, chrome.storage.local, Date.now);
      const contents = format === 'jsonl' ? ExportData.jsonl(value) : ExportData.csv(value);
      const mime = format === 'jsonl' ? 'application/x-ndjson' : 'text/csv;charset=utf-8';
      const blobUrl = URL.createObjectURL(new Blob([contents], {type:mime}));
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `btc-public-${value.metadata.coverage}-${value.metadata.generatedAt.replace(/[:.]/g, '-')}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      const m = value.metadata;
      setText('exportStatus', `${m.coverageLabel}. ${m.recordCount} records; ${m.observationCount} observations. `
        + `${m.firstRecordAt || 'No start'} to ${m.lastRecordAt || 'no end'}. `
        + `Skipped ${m.skippedRecordCount}; dropped ${m.droppedRecordCount}. Download requested.`);
    } catch {
      setText('exportStatus', 'Local export unavailable. No file was requested.');
    } finally {
      exporting = false;
    }
  }

  chrome.storage.local.get(['observation','observationBinding','eventTabId','spotTabId','spot','observerConnection','acquisitionDiagnostics', 'logStatus', 'intervalSeconds', 'collectorStatus', 'enabled', 'collectorCommandId','collectorReadyCommandId','collectorDiagnostics','panelBridgeDiagnostics','liveSyncEnabled','strengthThreshold','orderSizing','workflowPreferences','researchPreferences','researchEntryAuthority','companionStartup',workflowStartReceiptKey]).then(value => {
    state = value;
    stateLoaded=true;
    syncLiveThreshold();
    render();
    void reconcileDependency();
  });
  let historyCheckedAt=0;
  function showHistoryRead(value){
    if(!Number.isSafeInteger(value?.checkedAt)||value.checkedAt<historyCheckedAt)return;
    historyCheckedAt=value.checkedAt;
    const reason=new Map([
      ['submission_pending','Waiting for submission to finish'],
      ['history_opening','Opening History in the background'],
      ['history_tab_required','Waiting for an available History tab'],
      ['history_refresh_deferred','Waiting for an untouched background tab'],
      ['history_refresh_pending','Waiting for a fresh History page'],
      ['history_terms_unverified','Could not verify the market terms'],
      ['no_verified_change','No verified change'],
      ['receipt_updated','Order receipt updated'],
      ['fill_matched','History shows a matching fill. App ownership remains unconfirmed']
    ]).get(value.reason)||'History unavailable or unverified';
    const time=at=>Number.isSafeInteger(at)&&at>0&&at<=value.checkedAt?new Date(at).toLocaleString():'unknown';
    setText('predictHistoryStatus',reason+'. Last read '+time(value.readAt)+'. Row update '+time(value.rowUpdatedAt)+'.');
  }
  if(chrome.storage.session&&byId('predictHistoryStatus'))
    void chrome.storage.session.get('predictHistoryStatus').then(item=>showHistoryRead(item.predictHistoryStatus)).catch(()=>{});
  chrome.storage.onChanged.addListener((changes, area) => {
    if(area==='session'&&changes.predictHistoryStatus)showHistoryRead(changes.predictHistoryStatus.newValue);
    if (area !== 'local') return;
    if(changes.verifiedPredictActivity||changes.appOwnedEntryEnrollment)void readAccountHistory();
    if(changes.enabled||changes.collectorCommandId)observationError='';
    if(changes.verifiedPredictActivity||changes.appOwnedHistoryFills||changes.appOwnedSettledCosts)void refreshOwnPool();
    const preferences=changes.workflowPreferences;
    if(autoConfirmation&&preferences){
      const fingerprint=raw=>startFingerprint(workflowPreferences(raw??null));
      if(fingerprint(preferences.newValue)!==autoConfirmation.fingerprint
        ||Object.hasOwn(preferences,'oldValue')&&fingerprint(preferences.oldValue)!==autoConfirmation.fingerprint)autoConfirmation=null;
    }
    for (const [key, value] of Object.entries(changes)) state[key] = value.newValue;
    acceptPeerWorkflowStop(changes[workflowStartReceiptKey]);
    refreshReceiptDisplay();
    if(preferences)syncLiveThreshold();
    if(changes.researchEntryAuthority){
      const next=changes.researchEntryAuthority.newValue;
      if(!next||!entryAuthority||next.instance!==entryAuthority.instance||next.epoch!==entryAuthority.epoch||next.blocked){entryStatus=null;invalidateEntryIntent();}
      entryAuthority=next;
    }
    render();
    if (changes.enabled) void reconcileDependency();
    if (changes.logStatus) void refreshCompanion();
    if(changes.appOwnedEntryJournal||changes.appOwnedEntryEnrollment){
      budgetReadGeneration++;
      budgetRetryAt=0;
    }
  });
  setInterval(()=>{
    render();
    // Settlement can arrive while stopped. Refresh the display without replacing the current ticket book.
    const historyDue=byId('tradeHistory')&&!byId('activity').hidden&&workingBudgetStopped()
      &&budgetBookReadAt!==null&&Date.now()-budgetBookReadAt>=30000;
    if(document.visibilityState==='visible'&&(Date.now()>=budgetRetryAt||historyDue))void refreshOwnPool(true);
    if(document.visibilityState==='visible'&&Date.now()>=accountRefreshAt&&byId('readPredictActivity'))void readAccountHistory();
    void refreshWorkflow();void refreshShadow();
    if(isSettings)void refreshCompanion();
    else if(isPanel)void visiblePanelTick();
    else if(document.visibilityState==='visible'&&byId('activity')?.hidden===false)void refreshCompanion(true);
    void publishManualUi();
  },1000);
  if (isPanel) document.addEventListener?.('visibilitychange',()=>{render();void visiblePanelTick();});
  void refreshCompanion();
  void refreshWorkflow();
  void refreshOwnPool();
  void refreshShadow();

  for(const id of ['researchFeeMode','researchScenarioSide','researchOpenFee','researchCloseFee','researchSettlementFee','researchTarget','researchStop']){
    on(id,'input',()=>dirtyInputs.add(id));on(id,'change',()=>dirtyInputs.add(id));
  }
  on('researchScenarioSave','click',applyResearchScenario);
  on('researchFreezeStudy','click',freezeResearchStudy);

  for (const id of ['interval','providerInterval','roundLimit','roundRunningCost','settlementFee','screenshotEnabled','missingScanThreshold','liveSyncEnabled','sizingMode','manualContracts','autoBudget','autoMaxContracts',...LIMIT_INPUTS,'workflowCycles']) {
    const markEdited=()=>{
      dirtyInputs.add(id);
      if(id==='providerInterval'){clearIntervalReceipt();renderProviderIntervalHint();}
      if(id==='interval'){setText('intervalStatus','');renderObservationIntervalHint();}
    };
    on(id,'input',()=>{
      markEdited();
      if(id==='workflowCycles'){
        autoConfirmation=null;
        setText('workflowControlResult','Save the countdown before starting. Choose 1 to 20 cycles, then leave the field.');
        renderWorkflow();
      }
    });
    on(id,'change',markEdited);
  }
  on('openSettings','click',()=>showTab('settings'));
  on('openOptionsShortcut','click',()=>chrome.runtime.openOptionsPage());
  on('refreshSettings','click',()=>companionRetryAvailable()?retryCompanionStartup():refreshCompanion());
  on('workflowManual','click',()=>selectWorkflowMode('manual'));
  on('workflowAuto','click',()=>selectWorkflowMode('auto'));
  on('workflowStart','click',()=>requestStart());
  on('workflowStop','click',()=>stopWorkflow());
  on('workflowUnlimited','click',()=>chooseCountdown(false));
  on('workflowCountdown','click',()=>chooseCountdown(true));
  on('workflowCycles','change',()=>chooseCountdown(true));
  on('saveWorkflowLimits','click',saveWorkflowLimits);
  on('refreshAutomatic','click',()=>refreshWorkflow());
  on('ownPoolEnroll','click',enrollOwnPool);
  on('checkPredictHistory','click',checkPredictHistory);
  on('readPredictActivity','click',()=>readAccountHistory(true));
  void readAccountHistory();
  on('ownPoolBudget','input',()=>{dirtyInputs.add('ownPoolBudget');ownPoolSaveResult='';renderWorkingBudget();});
  on('ownPoolSave','click',saveWorkingBudget);
  function showTab(selected) {
    if(selected==='settings')void refreshOwnPool(true);
    for (const [tab,pane,button] of [['predictions','overview','overviewTab'],['observations','observationsPane','observationsTab'],
      ['executions','executionsPane','executionsTab'],['settings','settingsPane','openSettings'],['activity','activity','activityTab']]) {
      if (byId(pane)) byId(pane).hidden=tab!==selected;
      byId(button)?.setAttribute('aria-selected',String(tab===selected));
      byId(button)?.setAttribute('tabindex',tab===selected?'0':'-1');
    }
    if (byId('summary')) byId('summary').hidden=selected!=='predictions';
  }
  on('overviewTab','click',()=>showTab('predictions'));
  on('observationsTab','click',()=>showTab('observations'));
  on('executionsTab','click',()=>showTab('executions'));
  on('activityTab','click',()=>showTab('activity'));
  // ARIA tabs keyboard pattern: arrows, Home and End move between tabs and select them.
  const TAB_ORDER=[['overviewTab','predictions'],['observationsTab','observations'],['executionsTab','executions'],['openSettings','settings'],['activityTab','activity']];
  for(const [id] of TAB_ORDER)on(id,'keydown',event=>{
    const index=TAB_ORDER.findIndex(([value])=>value===id),last=TAB_ORDER.length-1;
    const next={ArrowRight:index===last?0:index+1,ArrowLeft:index===0?last:index-1,Home:0,End:last}[event.key];
    if(next===undefined)return;event.preventDefault?.();showTab(TAB_ORDER[next][1]);byId(TAB_ORDER[next][0])?.focus?.();
  });
  for(const side of ['YES','NO'])for(const action of ['BUY','BUY_MORE','HOLD','CLOSE'])on(side.toLowerCase()+'Select'+action,'click',event=>{
    if(action!=='BUY'||event?.isTrusted===true)return selectProposal(side,action);
  });
  on('checkTicket','click',()=>refreshPrivateTicket());
  on('submitManualOrder','click',submitManualOrder);
  on('cancelManualReview','click',()=>pausePrivate());
  on('catchUp','click',async()=>{const value=await chrome.runtime.sendMessage({type:'catchUp'});setText('catchUpStatus',value?.status||'Catch-up requested');});
  for(const action of ['BUY_MORE','CLOSE','HOLD'])on('held'+action+'Select','click',()=>{const side=privateSnapshot?.position?.side;if(side)void selectProposal(side,action);});
  on('pauseLiveSync','click',()=>pausePrivate());
  on('saveLiveSync','click',async()=>{
    // Live Sync uses the run's minimum strength; there is no separate threshold (#29).
    const threshold=actionThreshold();privateUiGeneration++;
    try{await chrome.storage.local.set({liveSyncEnabled:byId('liveSyncEnabled').checked===true,strengthThreshold:threshold});}
    catch(error){setText('liveSyncSettingsStatus',`Not saved: ${storageError(error)}.`);return;}
    dirtyInputs.delete('liveSyncEnabled');
    setText('liveSyncSettingsStatus',`Saved. Live Sync needs ${threshold}/10 to update a form. Manual Buy always requires a click.`);render();
  });
  on('saveOrderSizing','click',async()=>{
    const mode=byId('sizingMode').value,manualContracts=Number(byId('manualContracts').value);
    const budgetText=byId('autoBudget').value.trim(),capText=byId('autoMaxContracts').value.trim();
    const budgetValid=!budgetText||/^\d+(?:\.\d{1,2})?$/.test(budgetText);
    const current=OrderSizing.normalize(state.orderSizing);
    const next=OrderSizing.normalize({mode,manualContracts,autoBudgetCents:budgetText?Math.round(Number(budgetText)*100):null,
      autoMaxContracts:capText?Number(capText):null,revision:(current?.revision||0)+1});
    if(!budgetValid||!next||mode==='auto'&&(!next.autoBudgetCents||!next.autoMaxContracts)){
      setText('orderSizingStatus','Use a positive whole contract count. Budget-based sizing also requires a positive budget in dollars (up to two decimals) and a whole-number contract cap.');return;
    }
    privateUiGeneration++;selectedIntent=null;manualStatus={kind:'PAUSED',reason:'sizing_settings_changed'};
    await privateRequest('PAUSE');await chrome.storage.local.set({orderSizing:next});
    for(const id of ['sizingMode','manualContracts','autoBudget','autoMaxContracts'])dirtyInputs.delete(id);
    setText('orderSizingStatus',`Saved ${mode==='manual'?'fixed '+manualContracts+' per buy':'budget-based, up to $'+(next.autoBudgetCents/100).toFixed(2)+' and '+next.autoMaxContracts+' contracts per buy'}. Select a fresh proposal; actual fees and total must pass review. Start Manual or Auto in the header to use these quantities.`);render();
  });

  on('exportJsonl','click', () => saveExport('jsonl'));
  on('exportCsv','click', () => saveExport('csv'));
  on('saveKey','click', async () => {
    if(keyBusy)return;
    if(!providerReachable||Date.now()<providerCheckedAt||Date.now()-providerCheckedAt>=3000){setText('keyStatus','Companion connection is unverified. Refresh status before saving. Your input has not been sent.');return;}
    cancelCapture();
    const input = document.getElementById('apiKey');
    const key = input.value;
    const remember=byId('rememberKey')?.checked===true;
    if(remember && (!providerReachable || providerStatus?.savedKey?.supported!==true)) {
      setText('keyStatus','Protected key storage unavailable; update or refresh the companion. No key was sent. Your input remains in this field.');return;
    }
    keyBusy=true;render();
    const generation = ++providerGeneration;
    try {
      const value = await providerPost('/provider/key',{key,commandId:commandId(),...(remember?{remember:true}:{})});
      if (generation !== providerGeneration) return;
      acceptProviderStatus(value);
      const confirmed=value.configured===true&&value.running===false&&(!remember||value.savedKey?.saved===true&&['saved','replaced'].includes(value.savedKey?.reason));
      if(!confirmed){setText('keyStatus','Key setup is not confirmed. Your input remains only in this field. Refresh status before retrying.');render();return;}
      if(input.value===key)input.value='';
      setText('keyStatus',remember?'Key saved in protected storage on this computer and configured for this session. Requests remain stopped.'
        :'Key configured in companion RAM only. Any existing remembered key is unchanged. Requests remain stopped.');
      if(byId('rememberKey'))byId('rememberKey').checked=false;
      render();
    } catch { setText('keyStatus','Key setup not confirmed. Your input remains only in this field. Refresh connection status before retrying.'); }
    finally {keyBusy=false;render();}
  });
  on('forgetSavedKey','click',async()=>{
    if(keyBusy||!providerReachable||providerStatus?.savedKey?.supported!==true)return;
    keyBusy=true;const generation=++providerGeneration;render();
    try {
      const value=await providerPost('/provider/forget',{commandId:commandId()});
      if(generation!==providerGeneration)return;
      acceptProviderStatus(value);
      setText('keyStatus',value.savedKey?.saved===false?'Saved key forgotten. The current RAM session is unchanged; Disconnect clears that session.':'Saved-key removal not confirmed. Refresh status.');
    } catch {setText('keyStatus','Saved-key removal not confirmed. Refresh status.');}
    finally {keyBusy=false;render();}
  });
  on('startJev','click',()=>providerControl('start'));
  on('stopJev','click',()=>providerControl('stop'));
  on('toggleJev','click',()=>{if(pendingJevAction==='stop'||pendingJevAction==='disconnect')return;return providerControl(stopUnconfirmed||pendingJevAction==='start'||providerStatus?.running&&!providerFailureView()?.manual?'stop':'start');});
  on('toggleObservations','click',()=>{if(observationAction)return;return state.enabled===true?stopObservations():startObservations();});
  on('settingsStartJev','click',()=>providerControl('start'));
  on('settingsStopJev','click',()=>providerControl('stop'));
  on('disconnectJev','click',()=>providerControl('disconnect'));
  on('saveProviderInterval','click',()=>saveProviderSettings(true));
  on('saveProviderSettings','click',()=>saveProviderSettings(false));
  async function saveProviderSettings(intervalOnly){
    const timerButton=byId('saveProviderInterval'),settingsButton=byId('saveProviderSettings');
    if(timerButton.disabled||settingsButton.disabled)return;
    clearIntervalReceipt();
    const report=message=>setText(intervalOnly?'providerIntervalStatus':'providerSettingsStatus',message);
    // Validate before sending anything (#29).
    const intervalSeconds=Number(byId('providerInterval')?.value);
    if(!Number.isInteger(intervalSeconds)||intervalSeconds<1||intervalSeconds>60){report('Not saved: Ask Jev every must be a whole number of seconds from 1 to 60.');return;}
    const body={intervalSeconds},fields=['providerInterval'];
    if(!intervalOnly){
      const missingScanThreshold=Number(byId('missingScanThreshold')?.value);
      const assumption=id=>{const text=String(byId(id)?.value??'').trim();if(text==='')return null;
        return /^\d+(?:\.\d{1,2})?$/.test(text)&&Number.isFinite(Number(text))&&Number(text)<=1000000?Number(text):undefined;};
      const runningCostPerRoundCents=assumption('roundRunningCost'),settlementFeeCents=assumption('settlementFee');
      if(!Number.isInteger(missingScanThreshold)||missingScanThreshold<1||missingScanThreshold>10){report('Not saved: incomplete scans must be a whole number from 1 to 10.');return;}
      if(runningCostPerRoundCents===undefined||settlementFeeCents===undefined){report('Not saved: cost assumptions must be blank or 0 to 1,000,000 cents with at most two decimals.');return;}
      const screenshotEnabled=byId('screenshotEnabled').checked;
      if(!screenshotEnabled)cancelCapture();
      Object.assign(body,{decisionCosts:{runningCostPerRoundCents,settlementFeeCents},screenshotEnabled,missingScanThreshold});
      fields.push('roundRunningCost','settlementFee','screenshotEnabled','missingScanThreshold');
    }
    const fieldValue=id=>id==='screenshotEnabled'?byId(id).checked:byId(id).value;
    const submitted=fields.map(id=>[id,fieldValue(id)]);
    const matches=settings=>settings?.intervalSeconds===intervalSeconds&&(intervalOnly||
      settings.screenshotEnabled===body.screenshotEnabled&&settings.missingScanThreshold===body.missingScanThreshold
      &&settings.decisionCosts?.runningCostPerRoundCents===body.decisionCosts.runningCostPerRoundCents
      &&settings.decisionCosts?.settlementFeeCents===body.decisionCosts.settlementFeeCents);
    const generation=providerGeneration;
    timerButton.disabled=settingsButton.disabled=true;
    report(intervalOnly?'Saving Jev interval…':'Saving Jev settings…');
    try {
      // The countdown belongs to the run controls, so this request never changes it.
      const saved=await providerPost('/provider/settings',body);
      const current=await readProviderStatus(generation);
      if(generation!==providerGeneration||!Number.isInteger(current?.settings?.intervalSeconds)){
        report('Save unconfirmed. Refresh status to check the Jev interval.');return;
      }
      if(!matches(saved?.settings)||!matches(current.settings)){
        report(`Save unconfirmed. The companion reports ${current.settings.intervalSeconds} seconds. Check your edits and apply again.`);return;
      }
      if(saved.persistence?.available!==true||saved.persistence.reason!=='saved'||current.persistence?.available!==true){
        report(`Jev is set to ${intervalSeconds} seconds in memory. Storage unconfirmed. Apply again when storage is available.`);return;
      }
      for(const [id,value] of submitted)if(fieldValue(id)===value)dirtyInputs.delete(id);
      if(dirtyInputs.has('providerInterval')){
        report(`Saved. Jev is set to ${intervalSeconds} seconds. Your newer interval is still unapplied.`);return;
      }
      const message=`Saved. Jev is set to ${intervalSeconds} seconds.`;
      report(message+(intervalOnly?'':' Changed cost assumptions require a new forecast. Blank costs remain unknown.'));
    } catch (error) {
      report(Number.isInteger(error?.status)?`Not saved: the companion rejected these settings (HTTP ${error.status}). Nothing changed.`
        :'Save unconfirmed. Refresh status to check the Jev interval.');
    } finally {
      timerButton.disabled=settingsButton.disabled=false;render();
    }
  }
  for (const [id,value] of [['allowResearchEntry',{state:'none',hold:false}],['reportEntry',{state:'filled',hold:true}],['holdResearchEntry',{state:'unknown',hold:true}]]) {
    on(id,'click',()=>{
      const change=entryChange={...value,roundKey:companion?.roundKey,generation:++entryGeneration,postConfirmed:false,confirmed:false};entryStatus=null;
      invalidateEntryIntent();
      render();
      return (async()=>{
        try{
          const view=await chrome.runtime.sendMessage({type:'RESEARCH_ENTRY_SET',...value,roundKey:change.roundKey});
          if(change!==entryChange)return;acceptResearchEntry(view,change.generation);
        }catch{if(change===entryChange)setText('keyStatus','Current round acknowledgement unavailable. Entry actions remain blocked.');}
        finally{render();}
      })();
    });
  }
  on('openCompact','click',()=>{
    chrome.windows.create({url:chrome.runtime.getURL('sidepanel.html'),type:'popup',width:430,height:700});
  });
  on('exportContext','click',async()=>{
    try {
      const response = await fetch('http://127.0.0.1:8765/context',{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if (!response.ok) throw Error('unavailable');
      const packet = await response.json();
      const url = URL.createObjectURL(new Blob([JSON.stringify(packet,null,2)],{type:'application/json'}));
      const anchor=document.createElement('a'); anchor.href=url; anchor.download='btc-public-context.json';
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(()=>URL.revokeObjectURL(url),1000);
      setText('exportStatus','Current public context export requested; each Jev call freezes its own asOf packet.');
    } catch { setText('exportStatus','Current public context unavailable.'); }
  });
  on('saveInterval','click', async () => {
    const value = editedObservationInterval();
    if (PublicRecords.observationFreshnessMs(value)===null) {
      setText('intervalStatus', 'Enter a whole number from 1 to 15 seconds.');
      return;
    }
    try { await chrome.storage.local.set({intervalSeconds:value}); }
    catch (error) { setText('intervalStatus', `Not saved: ${storageError(error)}.`); return; }
    dirtyInputs.delete('interval');
    setText('intervalStatus', `Observations saved at ${value}s. Jev unchanged.`);
  });
  async function stopObservations() {
    // A lost worker must not prevent the local Stop or companion notification.
    try{void chrome.runtime.sendMessage({type:'OBSERVER_CANCEL_START'}).catch(()=>{});}catch{}
    const actionId=++observationActionId;observationAction='stop';observationError='';
    activationGeneration++;
    observationStopGeneration++;
    const id = commandId();
    const stopping=providerControl('stop');
    try {
      await chrome.storage.local.set({enabled:false, collectorCommandId:id});
      await notifyCollectorStop(id);
      await stopping;
    } finally {if(actionId===observationActionId)observationAction=null;render();}
  }
  on('stop','click',stopObservations);
  on('pauseObserver','click',stopObservations);
  async function startObservations() {
    const stopGeneration=observationStopGeneration;
    while (activationTask) {
      const pending=activationTask;
      if (activationTaskGeneration===activationGeneration) return pending;
      try {await pending;} catch {}
      if (stopGeneration!==observationStopGeneration) return;
      if (activationTask===pending) {activationTask=null;activationTaskGeneration=null;}
    }
    if (stopGeneration!==observationStopGeneration) return;
    const pending=activateObservations();
    activationTask=pending;activationTaskGeneration=activationGeneration;
    try {return await pending;} finally {
      if (activationTask===pending) {activationTask=null;activationTaskGeneration=null;}
    }
  }
  async function activateObservations() {
    if (activating) return;
    const generation = ++activationGeneration;
    activating = true;
    const actionId=++observationActionId;observationAction='start';observationError='';
    render();
    try {
      const result=await workflowRequest('OBSERVER_START');
      if(generation!==activationGeneration)return false;
      if(result?.status==='companion_not_ready'){
        if(result.dependency)state.companionStartup=result.dependency;
        observationError=companionStartupMessage()||'Companion startup unconfirmed.';
        return false;
      }
      if(result?.status!=='started'){
        observationError=result?.reason==='observer_pair_unavailable'
          ?'Waiting for matching BTC event and price data.':observerFailure(result?.reason);
        return false;
      }
      const current=await chrome.storage.local.get('enabled');
      if(generation!==activationGeneration)return false;
      if(current.enabled!==true){observationError=observerFailure('collector_not_confirmed');return false;}
      return true;
    } catch {
      if(generation===activationGeneration)observationError=observerFailure('observations_unavailable');
      return false;
    } finally {
      activating = false;
      if(actionId===observationActionId)observationAction=null;
      render();
    }
  }
  on('activate','click',startObservations);
} else {
  for (const id of ['activate', 'stop', 'saveInterval', 'exportJsonl', 'exportCsv']) {
    const element = document.getElementById(id); if (element) element.disabled = true;
  }
}
