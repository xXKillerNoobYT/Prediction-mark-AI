(function(root){
  'use strict';
  const publicRecords=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const clone=value=>JSON.parse(JSON.stringify(value));
  const active=state=>state==='running'||state==='starting';
  const publicReasons=new Set(['not_started','source_recovery_wait','workflow_status_unavailable','stop_unconfirmed','countdown_complete',
    'pending_next_cycle','user_stopped','clock_changed','session_changed','spending_limit_reached','loss_limit_reached','source_or_safety_paused',
    'automatic_paused','jev_paused','jev_not_connected','countdown_unverified','startup_waiting_for_sources','startup_waiting_for_forecast',
    'startup_data_unavailable','startup_forecast_unavailable','workflow_start_failed','automatic_not_ready','execution_uncertain',
    'jev_or_safety_paused','current_market_unverified','observation_session_changed','observer_tab_changed','observer_disconnected','settings_or_session_changed']);
  const startBlockers=new Set(['limits_required','context_unavailable','automatic_context_unavailable','context_read_stale','live_inputs_unavailable',
    'declared_pool_required','own_ledger_unavailable','own_fees_unknown','own_contract_conflict','own_opposite_positions','declared_cap_exceeded','run_cap_exceeded',
    'private_data_stale','private_identity_unverified','private_state_unknown','private_state_unverified','execution_uncertain','order_pending','order_not_idle','manual_edit',
    'session_unverified','round_expired','session_expired','round_limit_unverified','round_limit_reached','observation_session_changed','current_market_unverified',
    'jev_or_safety_paused','analysis_session_inactive','fresh_observed_quotes_required','forecast_unavailable_or_changed','previous_round_unresolved']);
  const transport=safety=>safety?.observerInstanceId?'instance:'+safety.observerInstanceId
    :safety?.observerGeneration?'generation:'+safety.observerGeneration:null;
  const providerOff=value=>value?.running===false&&value.requestInFlight===false
    &&value.analysisResumePending===false&&value.forecastRefreshPending===false;
  const quarterMs=900000,manualRolloverMs=120000;
  const entryRetryMs=2000,entryProofMs=5000;
  const entryProofBlockers=new Set(['own_submission_unresolved','current_market_unverified','own_ledger_unavailable',
    'private_identity_unverified','native_pause_unconfirmed']);
  const revokedAutoIntent=new Set(['user_stopped','user_disarmed','manual_intervention','manual_action']);
  const pauseFields=['ratingsIncidentId','observerGeneration','observerInstanceId','roundKey','windowStart','windowEnd','anchorStart','deadline','limit'];
  const bindingKey=value=>value&&Number.isInteger(value.tabId)&&typeof value.documentId==='string'&&value.documentId
    &&typeof value.contractFingerprint==='string'&&value.contractFingerprint&&Number.isSafeInteger(value.collectorCommandId)
    ?JSON.stringify(['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].map(key=>value[key])):null;
  const MAX_FAILED_ATTEMPTS_PER_CYCLE=3;
  const manualEntryFailures=new Set([...entryProofBlockers,'ticket_unverified','coverage_unverified','spending_limit_reached']);
  const manualEntryFailure=reason=>publicRecords.sanitizePromotionRefusal(reason)??(manualEntryFailures.has(reason)?reason:null);
  const nativePausePolicy={attempts:3,intervalMs:1000,windowMs:30000,replyMs:2000,statusMs:3000};
  const diagnosticCodes=new Set(['unavailable','timeout','http_error','malformed_reply','native_pause_unconfirmed','invalid_pause_ack','order_pause_unconfirmed',
    'owned_event_tab_unavailable','owned_event_tab_changed','observer_tab_changed','request_timeout','ticket_timeout_stop_unconfirmed',
    'provider_not_running','provider_not_connected','provider_safety_paused','countdown_unverified','session_changed','clock_changed','source_unavailable','forecast_unavailable','stop_unconfirmed']);
  const diagnosticCode=(value,fallback='unavailable')=>diagnosticCodes.has(value)?value:fallback;
  const defaults={maxSpendCents:300,maxContracts:100000,maxOrders:200000,minRating:7,roundLimit:5,runningCostCentsPerOrder:2,maxPriceCents:99,maxContractsPerCycle:1};
  function create({readProvider,configureProvider,controlProvider,ensureObservations,automatic,prepareManualContinuation=()=>false,prepareRatingsEntry,
    verifyRecoveredMarket=()=>false,pauseActions=()=>true,now=Date.now,delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))}){
    let state='stopped',mode='manual',reason='not_started',cycleLimit=5,remainingCycles=5,generation=0,deadline=null,anchor=null;
    let started=false,startTask=null,refreshTask=null,limits={...defaults},spentCents=0,waitedRound=null,lastClock=null,waitProof=null,entryPause=null;
    let acquisitionWaiting=false,startBlocker=null,rolloverMarkers=null;
    let manualCheck=null,checkTask=null;
    let ratingsOnly=false,ratingsBinding=null,manualContinuation=null,inheritedRatings=false,entryRecovery=null;
    let recoveryPending=false,ratingsReadLostAt=null,firstForecast=null;
    let readRecovery=false,transportProof=null,stopIntent=null,stopTask=null,nativePauseTask=null,finalEntryHold=null;
    let planningCosts=null;
    let diagnosticSequence=0,activeDiagnostic=null,publishedDiagnostic=null;
    const duration=(from,to)=>{const elapsed=to-from;return Number.isFinite(from)&&Number.isFinite(to)&&elapsed>=0&&elapsed<=60000?Math.floor(elapsed):null;};
    const ownsDiagnostic=record=>record&&activeDiagnostic===record&&record.generation===generation&&(!record.intent||stopIntent===record.intent);
    function newDiagnostic(operation){return {generation,intent:null,value:{operation,sequence:++diagnosticSequence,stage:'stop_confirmation',code:null,elapsedMs:null,
      providerStop:'not_requested',nativePause:'not_requested',pauseElapsedMs:null,clock:'valid'}};}
    function failDiagnostic(record,stage,code,from=null,to=null){
      if(!ownsDiagnostic(record)||record.value.code!==null)return;
      Object.assign(record.value,{stage,code:diagnosticCode(code),elapsedMs:duration(from,to)});publishedDiagnostic=record;
    }
    function recordPauseRoute(record,error){
      if(!ownsDiagnostic(record)||record.value.pauseRoute||!error?.pauseRoute)return;
      const route=publicRecords.sanitizePauseRoute(error.pauseRoute);
      if(route)record.value.pauseRoute=route;
    }
    function pauseDiagnostic(record,value,error,from=null,to=null){
      if(!ownsDiagnostic(record))return;
      recordPauseRoute(record,error);
      record.value.nativePause=error?diagnosticCode(error.workflowCode):value===true?'acknowledged':'native_pause_unconfirmed';
      record.value.pauseElapsedMs=duration(from,to);
    }
    const cycles=new Map(),reservations=new Map();
    function cycle(key){if(!cycles.has(key)){cycles.set(key,{entry:false,entryContracts:0,close:false,exitReserveCents:0,runningCostCharged:false,entryRetries:0,closeRetries:0});if(cycles.size>32)cycles.delete(cycles.keys().next().value);}return cycles.get(key);}
    function budgetComplete(roundEnd){
      if(spentCents>=limits.maxSpendCents)return true;
      const end=Date.parse(roundEnd),exit=root.AutoPolicy.planningExitFeeCents(planningCosts?.settlementFeeCents);
      const cost=Number.isFinite(end)?root.AutoPolicy.roundRunningCost(planningCosts?.runningCostEstimate,new Date(end-900000).toISOString(),now()):null;
      return exit!==null&&cost!==null&&limits.maxSpendCents-spentCents<Math.ceil(1+2+exit+limits.runningCostCentsPerOrder);
    }
    // A dispatched Manual entry is only a correlation key for confirming shutdown.
    // It cannot resume analysis, release funds, or acknowledge a fill.
    function retainManualDispatch(hold){
      const reserved=reservations.get(hold.reviewId);
      if(mode!=='manual'||state!=='running'||stopIntent||deadline===null||!transportProof
        ||reserved?.roundKey!==hold.roundKey||reserved.close||!hold.reviewFingerprint
        ||now()>=Date.parse(hold.windowEnd)||Date.parse(hold.windowEnd)>deadline)return;
      // Carry the original correlation through a successful successor window.
      finalEntryHold={...hold,confirmationStart:new Date(deadline).toISOString()};
    }
    function retainFinalAutoHold(hold){
      if(mode==='auto'&&state==='running'&&!stopIntent&&deadline!==null&&hold.windowEnd===new Date(deadline).toISOString()
        &&now()<deadline&&automatic.status().state==='submitting')finalEntryHold=hold;
    }
    function expire(){const at=now(),tracking=active(state)||recoveryPending||stopIntent!==null||finalEntryHold!==null;
      if(tracking&&lastClock!==null&&at<lastClock){if(stopIntent){stopIntent.nativePause.clockInvalid=true;
          if(ownsDiagnostic(stopIntent.diagnostic))stopIntent.diagnostic.value.clock='reversed';}else void stop('paused','clock_changed');}
      lastClock=at;
      if(tracking&&anchor!==null&&at>=Date.parse(anchor))remainingCycles=cycleLimit===0?null:Math.max(0,cycleLimit-Math.floor((at-Date.parse(anchor))/900000));
      if(!tracking&&(state==='paused'||state==='stopped')&&deadline!==null)
        remainingCycles=Math.min(remainingCycles,Math.max(0,Math.ceil((deadline-at)/quarterMs)));
      // Only a correlated entry gets a fresh confirmation window at zero.
      if(tracking&&deadline!==null&&at>=deadline&&(!stopIntent||finalEntryHold&&!stopIntent.nativePause.clockInvalid))
        void stop('completed','countdown_complete');}
    function currentManualEntryFailure(){
      const failure=manualCheck?.failure;
      return failure&&ratingsOnly&&state==='running'&&!recoveryPending&&now()<Date.parse(failure.end)?failure.reason:null;
    }
    function status(){expire();const entryFailure=currentManualEntryFailure();return {state,mode,reason,startBlocker,recoveryPending,stopPending:stopIntent!==null,cycleLimit,remainingCycles,
      ...(ratingsOnly?{purpose:'ratings_only',ratingsBinding:ratingsBinding&&{...ratingsBinding}}:{}),
      ...(canRecheck()?{manualEntryCheckId:manualCheck.id}:{}),
      ...(entryRecovery?{entryRecoveryPending:true,entryHoldReason:entryRecovery.reason,
        ...(entryRecovery.diagnosticReason?{entryDiagnosticReason:entryRecovery.diagnosticReason}:{})}
        :entryFailure?{entryDiagnosticReason:entryFailure}:{}),
      deadline:deadline===null?null:new Date(deadline).toISOString(),limits:clone(limits),spentCents,automatic:automatic.status(),
      ...(publishedDiagnostic?{diagnostic:clone(publishedDiagnostic.value)}:{})};}
    function publicStatus(){
      const s=status(),auto=s.mode==='auto'?s.automatic:null,evaluation=auto?.entryEvaluation;
      const check=side=>{
        const value=evaluation?.sides?.[side];
        if(value?.blocker==='strength_below_entry_threshold')return 'below_threshold';
        if(value?.blocker==='fresh_observed_quote_required')return 'fresh_quote_required';
        return value?.blocker===null?'eligible':'other_gate';
      };
      const entry=publicRecords.sanitizeEntryDiagnostics({phase:entryRecovery?.phase??(s.entryDiagnosticReason?'held':null),
        reason:s.entryDiagnosticReason??entryRecovery?.reason,threshold:evaluation?.minRating,
        YES:check('YES'),NO:check('NO'),lastSubmission:auto?.lastSubmissionStage,lastReceipt:auto?.lastReceipt});
      return {state:s.state,mode:s.mode,reason:s.reason===null?null:publicReasons.has(s.reason)?s.reason:'blocked',
        recoveryPending:s.recoveryPending,stopPending:s.stopPending,cycleLimit:s.cycleLimit,remainingCycles:s.remainingCycles,deadline:s.deadline,
        ...(rolloverMarkers?{rollover:{...rolloverMarkers}}:{}),...(entry?{entry}:{}),...(s.diagnostic?{diagnostic:s.diagnostic}:{})};
    }
    function providerStopped(intent,provider){
      const session=provider?.analysisSession;
      return providerOff(provider)&&(!intent.finalHold||session?.phase==='completed'&&session.anchorStart===anchor
        &&session.deadline===(intent.finalHold.confirmationStart??intent.finalHold.windowEnd)&&session.limit===cycleLimit&&session.elapsedWindows===cycleLimit
        &&transportProof!==null&&transport(provider.safety)===transportProof);
    }
    function confirmStop(intent,provider,confirmedAt){
      if(stopIntent!==intent||intent.nativePause.clockInvalid)return false;
      const checkedAt=confirmedAt??now();
      if(ownsDiagnostic(intent.diagnostic)){intent.diagnostic.checkedAt=checkedAt;intent.diagnostic.value.clock=checkedAt<intent.createdAt?'reversed':Number.isFinite(checkedAt)?'valid':'unknown';}
      if(checkedAt<intent.createdAt||!intent.actionsPaused||!providerStopped(intent,provider))return false;
      if(intent.finalHold&&intent.pauseCurrent?.(provider)!==true){intent.actionsPaused=false;return false;}
      stopIntent=null;state=intent.next;reason=intent.why;return true;
    }
    function observeStopClock(intent,at){
      const probe=intent.nativePause;
      if(probe.clockInvalid||!Number.isFinite(at)||at<intent.createdAt||probe.lastObservedAt!==null&&at<probe.lastObservedAt){probe.clockInvalid=true;
        if(ownsDiagnostic(intent.diagnostic))intent.diagnostic.value.clock='reversed';return false;}
      probe.lastObservedAt=at;
      return true;
    }
    function pauseClockCurrent(intent,at){
      return observeStopClock(intent,at)&&(intent.finalHold?at<deadline+manualRolloverMs
        :intent.nativePause.firstEligibleAt===null||at-intent.nativePause.firstEligibleAt<nativePausePolicy.windowMs);
    }
    async function pauseForStop(intent,current){
      if(intent.finalHold){
        const proof=await pauseActions('entry_final_stop',current,null,intent.finalHold);
        if(proof==='awaiting_market')return proof;
        intent.pauseCurrent=proof?.current;
        return typeof intent.pauseCurrent==='function';
      }
      return intent.historicalStop?pauseActions('manual_historical_stop',current):pauseActions();
    }
    function reconcileNativePause(intent,at){
      const budget=intent.nativePause;
      if(stopIntent!==intent||!pauseClockCurrent(intent,at))return;
      if(budget.firstEligibleAt===null)budget.firstEligibleAt=at;
      if(nativePauseTask||budget.attempts>=nativePausePolicy.attempts
        ||budget.lastAttemptAt!==null&&at-budget.lastAttemptAt<nativePausePolicy.intervalMs)return;
      budget.attempts++;budget.lastAttemptAt=at;
      const task={intent,generation};nativePauseTask=task;
      const current=()=>stopIntent===intent&&generation===task.generation&&pauseClockCurrent(intent,now());
      task.promise=Promise.resolve().then(async()=>{
        if(!current())return;
        const requestedAt=now();let paused;
        try{paused=await pauseForStop(intent,current);}catch(error){pauseDiagnostic(intent.diagnostic,null,error,requestedAt);throw error;}
        const acknowledgedAt=now(),pauseCurrent=current();
        if(intent.finalHold&&paused==='awaiting_market'){budget.attempts--;return;}
        if(pauseCurrent)pauseDiagnostic(intent.diagnostic,paused,
          acknowledgedAt-requestedAt>=nativePausePolicy.replyMs?{workflowCode:'timeout'}:null,requestedAt,acknowledgedAt);
        if(!pauseCurrent||paused!==true||acknowledgedAt<requestedAt||acknowledgedAt-requestedAt>=nativePausePolicy.replyMs)return;
        const readAt=now();let provider;
        try{provider=await readProvider();}catch(error){if(ownsDiagnostic(intent.diagnostic))intent.diagnostic.value.providerStop=diagnosticCode(error?.workflowCode);throw error;}
        const receivedAt=now(),providerCurrent=current();
        if(providerCurrent&&ownsDiagnostic(intent.diagnostic))intent.diagnostic.value.providerStop=receivedAt-readAt>=nativePausePolicy.statusMs?'timeout':providerOff(provider)?'off':'not_off';
        if(!providerCurrent||receivedAt<readAt||receivedAt-readAt>=nativePausePolicy.statusMs||!providerStopped(intent,provider))return;
        intent.actionsPaused=true;confirmStop(intent,provider);
      }).catch(()=>{}).finally(()=>{if(nativePauseTask===task)nativePauseTask=null;});
    }
    function attemptStop(intent){
      if(stopTask)return stopTask;
      const task=(async()=>{
        intent.attempts++;
        const requestedAt=intent.finalHold?now():null;
        const requests=[Promise.resolve().then(()=>controlProvider({action:'stop'}))];
        // Final containment uses the bounded probe with a completed provider read on both sides.
        if(!intent.finalHold)requests.push(Promise.resolve().then(()=>pauseForStop(intent,()=>stopIntent===intent&&!intent.nativePause.clockInvalid)));
        const [provider,actions]=await Promise.allSettled(requests);
        if(ownsDiagnostic(intent.diagnostic)){
          intent.diagnostic.value.providerStop=provider.status==='fulfilled'?(providerOff(provider.value)?'off':'not_off'):diagnosticCode(provider.reason?.workflowCode);
          if(actions)pauseDiagnostic(intent.diagnostic,actions.value,actions.status==='rejected'?actions.reason||{workflowCode:'unavailable'}:null);
        }
        if(stopIntent===intent&&intent.finalHold&&provider.status==='fulfilled'&&providerStopped(intent,provider.value)
          &&now()-requestedAt<nativePausePolicy.statusMs){
          reconcileNativePause(intent,now());
          if(nativePauseTask?.intent===intent)await nativePauseTask.promise;
        }
        if(stopIntent===intent){if(actions?.status==='fulfilled'&&actions.value===true)intent.actionsPaused=true;
          if(provider.status==='fulfilled')confirmStop(intent,provider.value);
          if(stopIntent===intent)failDiagnostic(intent.diagnostic,'stop_confirmation','stop_unconfirmed',intent.createdAt,intent.diagnostic.checkedAt??null);}
        return status();
      })();
      stopTask=task;task.finally(()=>{if(stopTask===task)stopTask=null;});return task;
    }
    // Keep the existing Stop bound to the explicit click that restores its observer tabs.
    function pendingStopForStart(){
      const intent=stopIntent,token=generation;
      if(!intent)return null;
      let consumed=false;
      return async function confirmOriginal(valid,verifyReceivers){
        const current=()=>valid()&&generation===token&&!intent.nativePause.clockInvalid
          &&(stopIntent===intent||stopIntent===null&&state===intent.next&&reason===intent.why);
        if(consumed||!current())return false;
        consumed=true;
        intent.startCheck=current;
        try{
          if(stopTask)await stopTask;
          if(nativePauseTask?.intent===intent)await nativePauseTask.promise;
          if(!current())return false;
          const readAt=now();
          if(!observeStopClock(intent,readAt))return false;
          const before=await readProvider(),requestedAt=now();
          if(!current()||!observeStopClock(intent,requestedAt)||requestedAt-readAt>=nativePausePolicy.statusMs||!providerStopped(intent,before))return false;
          const paused=await pauseForStop(intent,current);
          if(paused!==true||!current())return false;
          const acknowledgedAt=now();
          if(!observeStopClock(intent,acknowledgedAt)||acknowledgedAt-requestedAt>=nativePausePolicy.replyMs)return false;
          const provider=await readProvider();
          if(!current()||!providerStopped(intent,provider)||!await verifyReceivers())return false;
          const confirmedAt=now();
          if(!current()||!observeStopClock(intent,confirmedAt)||confirmedAt-acknowledgedAt>=nativePausePolicy.statusMs)return false;
          if(stopIntent===null)return true;
          intent.actionsPaused=true;
          return confirmStop(intent,provider,confirmedAt);
        }catch{return false;}
        finally{if(intent.startCheck===current)delete intent.startCheck;}
      };
    }
    function stop(next='stopped',why='user_stopped',origin=null,entryRefusal=null,transitionReason=null){
      ratingsReadLostAt=null;
      entryPause=null;
      if(why==='user_stopped')startBlocker=null;
      const carried=ownsDiagnostic(origin)?origin:null;
      const finalHold=next==='completed'&&why==='countdown_complete'?finalEntryHold:null;
      firstForecast=null;
      if(next!=='paused'||!['execution_uncertain','jev_paused','source_or_safety_paused','manual_action'].includes(why))finalEntryHold=null;
      manualContinuation=null;
      entryRecovery=null;manualCheck=null;checkTask=null;
      ++generation;state='paused';reason='stop_unconfirmed';recoveryPending=false;readRecovery=false;
      const auto=automatic.status();
      if(next!=='completed'||why!=='loss_limit_reached'||auto.state!=='completed'||auto.reason!==why)automatic.disarm(why);
      if(next==='completed'&&why==='countdown_complete')remainingCycles=0;
      const intent=stopIntent={next,why,attempts:0,actionsPaused:false,createdAt:now(),historicalStop:why==='user_stopped',finalHold,
        nativePause:{firstEligibleAt:null,lastAttemptAt:null,lastObservedAt:null,attempts:0,clockInvalid:false}};
      const record=carried||newDiagnostic('stop');record.generation=generation;record.intent=intent;intent.diagnostic=record;
      activeDiagnostic=record;publishedDiagnostic=record;record.value.providerStop='pending';record.value.nativePause='pending';
      const transition=publicRecords.sanitizeTransitionReason(transitionReason);
      if(transition&&!record.value.transitionReason)record.value.transitionReason=transition;
      if(entryRefusal)record.value.entryRefusal=entryRefusal;
      // A newer Stop owns its own confirmation, even if an older request is still resolving.
      return stopTask?stopTask.then(()=>stopIntent===intent?attemptStop(intent):status()):attemptStop(intent);
    }
    async function stopForCollectorDependency(stillDisabled,beforeStop){
      const token=generation,superseded={status:'dependency_stop_superseded'};
      if(!await stillDisabled()||token!==generation)return superseded;
      expire();
      if(stopIntent)return refresh();
      if(state==='completed'||state==='stopped'&&reason==='user_stopped'||state==='paused'&&reason==='source_or_safety_paused'){
        const requestedAt=now();
        let provider;
        try{provider=await readProvider();}catch{}
        if(!await stillDisabled()||token!==generation)return superseded;
        const observedAt=now();
        if(observedAt>=requestedAt&&observedAt-requestedAt<nativePausePolicy.statusMs&&providerOff(provider))return status();
      }
      beforeStop();
      return stop('paused','source_or_safety_paused');
    }
    async function reconcileStop(){
      if(stopTask)await stopTask;
      const intent=stopIntent;if(!intent)return status();
      if(intent.startCheck?.()||!pauseClockCurrent(intent,now())||nativePauseTask?.intent===intent)return status();
      try{const readAt=now(),provider=await readProvider(),receivedAt=now();
        if(intent.startCheck?.()||!pauseClockCurrent(intent,receivedAt)||receivedAt<readAt||receivedAt-readAt>=nativePausePolicy.statusMs)return status();
        if(ownsDiagnostic(intent.diagnostic))intent.diagnostic.value.providerStop=providerOff(provider)?'off':'not_off';
        if(confirmStop(intent,provider))return status();
        if(stopIntent===intent&&(intent.attempts>=2||intent.finalHold)&&providerStopped(intent,provider)){
          reconcileNativePause(intent,receivedAt);return status();
        }
      }catch(error){if(ownsDiagnostic(intent.diagnostic))intent.diagnostic.value.providerStop=diagnosticCode(error?.workflowCode);}
      if(stopIntent===intent&&!intent.startCheck?.()&&intent.attempts<2)return attemptStop(intent);
      return status();
    }
    function accept(provider,origin=null){
      const reject=(why,cause)=>{if(origin)failDiagnostic(origin,'session_validation',why);void stop('paused',why,origin,null,cause);return false;};
      const session=provider?.analysisSession;
      const market=provider?.safety?.ratingsOnlyMarket;
      const failure=manualCheck?.failure;
      if(failure&&(provider?.safety?.ratingsOnlyReady!==true||market?.boundary!==false
        ||market.roundKey!==failure.roundKey||market.end!==failure.end))manualCheck.failure=null;
      if(ratingsOnly&&provider?.safety)rolloverMarkers={windowGap:provider.safety.ratingsOnlyWindowGap===true,
        marketBoundary:provider.safety.ratingsOnlyMarket?.boundary===true,providerWait:provider.ratingsRolloverWaiting===true};
      if(transportProof!==null&&transport(provider?.safety)!==transportProof||readRecovery&&transportProof===null)return reject('session_changed','observer_replaced');
      if(session?.phase==='completed'&&session.anchorStart===anchor&&deadline!==null&&now()>=deadline){void stop('completed','countdown_complete');return false;}
      const boundary=ratingsOnly&&provider?.running===true&&provider.state==='waiting_for_current_data'
        &&provider.lastForecast===null&&provider.safety?.ratingsOnlyReady===false
        &&(provider.safety.ratingsOnlyMarket?.boundary===true||provider.safety.ratingsOnlyWindowGap===true
          ||inheritedRatings&&provider.ratingsRolloverWaiting===true);
      if(ratingsOnly!==(provider?.purpose==='ratings_only'))return reject('session_changed',
        ratingsOnly&&publicRecords.sanitizeTransitionReason(provider?.ratingsStopReason)||'provider_purpose_changed');
      if(ratingsOnly){
        const safety=provider.safety;
        const cause=!ratingsBinding||safety?.state!=='paused'||safety.ready!==false?'ratings_binding_unverified'
          :safety.observerGeneration!==ratingsBinding.observerGeneration?'observer_generation_changed'
          :safety.incidentId!==ratingsBinding.ratingsIncidentId?'incident_changed'
          :safety.ratingsOnlyReady!==true&&!boundary?'ratings_inputs_unavailable':null;
        if(cause)return reject('session_changed',cause);
      }
      acquisitionWaiting=boundary||provider?.safety?.state==='syncing'&&provider.safety.acquisitionGrace===true&&!provider.safety.incidentId
        ||provider?.analysisResumePending===true||provider?.forecastRefreshPending===true;
      if(!provider?.running&&!provider?.analysisResumePending){
        if(origin)failDiagnostic(origin,'provider_start',provider?.state==='not_connected'?'provider_not_connected':provider?.state==='safety_paused'?'provider_safety_paused':'provider_not_running');
        void stop('paused',provider?.state==='not_connected'?'jev_not_connected':'jev_paused',origin);return false;}
      if(session?.phase!=='active'||typeof session.anchorStart!=='string')
        return anchor===null?false:reject('session_changed','countdown_phase_changed');
      const start=Date.parse(session.anchorStart);
      if(!Number.isFinite(start)||start%900000!==0||now()<start)return reject('countdown_unverified');
      if(anchor!==null&&anchor!==session.anchorStart)return reject('session_changed','countdown_anchor_changed');
      const end=cycleLimit===0?null:Date.parse(session.deadline),expected=cycleLimit===0?null:start+cycleLimit*900000;
      if(session.limit!==cycleLimit)return reject('countdown_unverified','countdown_limit_changed');
      if(cycleLimit===0&&session.deadline!==null||end!==expected||deadline!==null&&deadline!==end)return reject('countdown_unverified','countdown_deadline_changed');
      anchor=session.anchorStart;deadline=end;
      if(transportProof===null&&!readRecovery&&(provider.safety?.ready===true||ratingsOnly&&provider.safety?.observerInstanceId))transportProof=transport(provider.safety);
      remainingCycles=cycleLimit===0?null:Math.max(0,cycleLimit-Math.floor((now()-start)/900000));
      planningCosts={settlementFeeCents:provider.settings?.decisionCosts?.settlementFeeCents,runningCostEstimate:clone(provider.runningCostEstimate??null)};
      expire();return active(state)||recoveryPending;
    }
    function continuationChange(provider,pause,awaitingPair=false){
      const session=provider?.analysisSession,safety=provider?.safety;
      if(session?.phase!=='active')return 'countdown_phase_changed';
      if(safety?.observerInstanceId!==pause.observerInstanceId)return 'observer_replaced';
      if(!awaitingPair&&safety?.observerGeneration!==pause.observerGeneration)return 'observer_generation_changed';
      if(session.anchorStart!==pause.anchorStart)return 'countdown_anchor_changed';
      if(session.limit!==pause.limit)return 'countdown_limit_changed';
      return session.deadline===pause.deadline?null:'countdown_deadline_changed';
    }
    const continuationCountdownMatches=(provider,pause)=>continuationChange(provider,pause)===null;
    function continuationSessionMatches(provider,pause,awaitingPair=false){
      const safety=provider?.safety;
      return continuationChange(provider,pause,awaitingPair)===null&&safety.state==='paused'&&safety.ready===false&&safety.incidentId===pause.ratingsIncidentId;
    }
    function originalManualPause(provider,autoHold){
      const pause=provider?.manualRatingsPause;
      const awaitingPair=mode==='manual'&&provider?.manualPauseAwaitingPair===true&&provider.safety?.ratingsOnlyReady===false;
      if(!manualContinuation||ratingsOnly||mode==='auto'&&!autoHold||stopIntent||deadline===null||provider?.running!==false
        ||provider.purpose==='ratings_only'||!pause||typeof pause!=='object'||Array.isArray(pause)||Object.keys(pause).length!==pauseFields.length
        ||!pauseFields.every(key=>Object.hasOwn(pause,key))||typeof pause.ratingsIncidentId!=='string'||!pause.ratingsIncidentId
        ||typeof pause.roundKey!=='string'||!pause.roundKey||typeof pause.observerGeneration!=='string'||!pause.observerGeneration
        ||pause.observerInstanceId!==manualContinuation.observerInstanceId||pause.anchorStart!==anchor||pause.deadline!==new Date(deadline).toISOString()
        ||pause.limit!==cycleLimit||!continuationSessionMatches(provider,pause,awaitingPair)
        ||autoHold&&(pause.roundKey!==autoHold.roundKey||pause.windowStart!==autoHold.windowStart||pause.windowEnd!==autoHold.windowEnd))return null;
      const reconnected=pause.observerGeneration!==manualContinuation.observerGeneration;
      if(reconnected&&provider[mode+'PauseOriginGeneration']!==manualContinuation.observerGeneration)return null;
      if(manualContinuation.pause&&pauseFields.some(key=>!(reconnected&&key==='observerGeneration')&&manualContinuation.pause[key]!==pause[key]))return null;
      const start=Date.parse(pause.windowStart),end=Date.parse(pause.windowEnd),at=now();
      return Number.isFinite(start)&&start%quarterMs===0&&end===start+quarterMs&&pause.windowStart===new Date(start).toISOString()
        &&pause.windowEnd===new Date(end).toISOString()&&start>=Date.parse(anchor)&&end<deadline&&at>=start&&at<end+quarterMs?pause:null;
    }
    function continuationMarket(provider,pause,at){
      const safety=provider?.safety,market=safety?.ratingsOnlyMarket,start=Date.parse(market?.start),captured=Date.parse(market?.capturedAt);
      return safety?.ratingsOnlyReady===true&&market?.boundary===false&&typeof market.roundKey==='string'&&!!market.roundKey
        &&typeof market.exchangeContractId==='string'&&!!market.exchangeContractId
        &&market.roundKey!==pause.roundKey&&start===Date.parse(pause.windowEnd)&&Date.parse(market.end)===start+quarterMs
        &&at>=start&&at<start+quarterMs&&captured>=start&&at>=captured&&at-captured<5000?market:null;
    }
    function awaitSuccessor(){
      state='paused';reason='pending_next_cycle';recoveryPending=true;
    }
    async function continueManualRatings(provider,pause,token,autoHold){
      const scope=manualContinuation;scope.pause={...pause};
      awaitSuccessor();
      const attemptedAt=now(),market=continuationMarket(provider,pause,attemptedAt);
      if(!market||!providerOff(provider)||scope.attempts>=nativePausePolicy.attempts
        ||scope.lastAttemptAt!==null&&attemptedAt-scope.lastAttemptAt<nativePausePolicy.intervalMs)return null;
      const current=()=>{expire();return token===generation&&scope===manualContinuation&&!stopIntent&&state==='paused'&&reason==='pending_next_cycle'
        &&(!autoHold||automatic.ownedRolloverHold?.()===autoHold);};
      const valid=()=>current()&&!!continuationMarket(provider,pause,now());
      if(!valid())return null;
      scope.attempts++;scope.lastAttemptAt=attemptedAt;
      const successor={roundKey:market.roundKey,start:market.start,end:market.end,exchangeContractId:market.exchangeContractId};
      let prepared;
      try{prepared=await prepareManualContinuation({...pause},successor,valid,mode,autoHold,provider.safety);}
      catch{return null;}
      if(prepared==='awaiting_market'){
        // Neither mode spent a native attempt while the successor page was still binding.
        // Keep lastAttemptAt and the original rollover deadline.
        scope.attempts--;
        return null;
      }
      if(!prepared||autoHold&&prepared===true||!valid())return null;
      const entry=prepared!==true?prepared:null;
      let resumed;
      try{resumed=await controlProvider({action:'continue_manual_ratings',...pause,successor,...(autoHold?{autoContinuation:true}:{}),
        ...(entry?{priorOrderStart:entry.priorOrderStart}:{})});}
      catch{if(current())await stop('paused','source_or_safety_paused');return null;}
      if(!current())return null;
      if(entry&&resumed?.running===true&&resumed.purpose===null){
        const confirmed=autoHold?resumed.autoEntryContinuation:resumed.manualEntryContinuation,safety=resumed.safety;
        const keys=Object.keys(successor);
        const admitted=valid()&&continuationCountdownMatches(resumed,pause)&&safety.state==='healthy'&&safety.ready===true
          &&safety.incidentId===null&&confirmed&&typeof confirmed==='object'&&!Array.isArray(confirmed)&&Object.keys(confirmed).length===keys.length
          &&keys.every(key=>confirmed[key]===successor[key])&&await Promise.resolve().then(()=>entry.accept()).catch(()=>false)===true;
        if(!current())return null;
        if(!admitted||!valid()||autoHold&&automatic.resumeOwnedRollover?.(autoHold,successor)!==true){
          await stop('paused','source_or_safety_paused');return null;
        }
        manualContinuation={observerGeneration:pause.observerGeneration,observerInstanceId:scope.observerInstanceId,pause:null,attempts:0,lastAttemptAt:null};
        return resumed;
      }
      const acceptedMarket=continuationMarket(resumed,pause,now());
      if(autoHold||!valid()||resumed?.running!==true||resumed.purpose!=='ratings_only'||!continuationSessionMatches(resumed,pause)
        ||!acceptedMarket||Object.keys(successor).some(key=>acceptedMarket[key]!==successor[key])){
        const cause=continuationChange(resumed,pause)??(resumed?.safety?.incidentId!==pause.ratingsIncidentId?'incident_changed'
          :resumed?.purpose!=='ratings_only'?'provider_purpose_changed':!acceptedMarket||Object.keys(successor).some(key=>acceptedMarket[key]!==successor[key])
          ?'successor_contract_unverified':'provider_transition_unverified');
        await stop('paused','session_changed',null,null,cause);return null;
      }
      ratingsOnly=true;inheritedRatings=true;
      ratingsBinding={ratingsIncidentId:pause.ratingsIncidentId,observerGeneration:pause.observerGeneration};
      manualContinuation=null;
      return resumed;
    }
    function canRecheck(){
      return !!manualCheck&&!checkTask&&state==='running'&&mode==='manual'&&ratingsOnly
        &&!entryRecovery&&!recoveryPending&&!stopIntent&&automatic.status().state==='disarmed';
    }
    function recheckBuy(checkId,roundKey){
      expire();
      const denied='private_identity_unverified';
      if(checkTask&&checkTask.id===checkId&&checkTask.roundKey===roundKey)return checkTask.promise;
      if(!canRecheck()||manualCheck.id!==checkId)return Promise.resolve({workflow:status(),reason:denied});
      const token=generation,{intent}=manualCheck,slot={id:checkId,roundKey};
      const current=()=>{expire();return generation===token&&checkTask===slot&&!stopIntent&&state==='running'
        &&ratingsOnly&&!recoveryPending&&automatic.status().state==='disarmed';};
      // Drain a previously issued status read before checking newly accepted evidence.
      // Refresh must never reissue its held proof or observe a half-finished provider transition.
      checkTask=slot;
      const run=async()=>{
        if(refreshTask)await refreshTask;
        if(!current())return denied;
        const at=now(),provider=await readProvider(),safety=provider?.safety;
        if(!current()||now()<at||now()-at>=3000||!continuationCountdownMatches(provider,intent)
          ||provider.configured!==true||provider.running!==true||provider.purpose!=='ratings_only'||safety.incidentId!==intent.incidentId
          ||provider.settings?.roundLimit!==intent.limit)return denied;
        if(safety.ratingsOnlyReady!==true||safety.ratingsOnlyMarket?.boundary!==false
          ||safety.ratingsOnlyMarket.roundKey!==roundKey)return 'current_market_unverified';
        const pending=entryRecovery={intent,phase:'held',reason:'own_submission_unresolved',lastAttemptAt:null,
          recheck:{roundKey,safety}};
        manualCheck.failure=null;
        try{
          await advanceRatingsEntry(provider,token);
          if(token!==generation||entryRecovery!==pending)return denied;
          if(pending.phase==='forecast'){manualCheck=null;return null;}
          const failure=manualEntryFailure(pending.recheck.failure);
          if(failure&&current())manualCheck.failure={reason:failure,roundKey,end:safety.ratingsOnlyMarket.end};
          return pending.diagnosticReason??pending.reason;
        }finally{
          if(entryRecovery===pending&&pending.phase==='held')entryRecovery=null;
        }
      };
      slot.promise=run().catch(()=>denied).then(reason=>{
        if(checkTask===slot){
          checkTask=null;
          if(manualCheck)manualCheck.id=root.crypto.randomUUID();
        }
        return {workflow:status(),reason:token===generation?reason:denied};
      });
      return slot.promise;
    }
    async function advanceRatingsEntry(provider,token){
      const pending=entryRecovery,{intent}=pending,safety=provider.safety;
      const current=()=>{
        expire();
        return entryRecovery===pending&&token===generation&&!stopIntent
          &&!(mode==='auto'&&revokedAutoIntent.has(automatic.status().reason));
      };
      if(!current())return entryRecovery===pending&&token===generation&&!stopIntent?stop('paused','source_or_safety_paused'):status();
      const changed=continuationChange(provider,intent);if(changed)return stop('paused','session_changed',null,null,changed);
      const attemptedAt=now();
      if(pending.lastAttemptAt!==null&&attemptedAt-pending.lastAttemptAt<entryRetryMs)return status();
      pending.diagnosticReason=null;
      if(pending.phase==='forecast'){
        if(acquisitionWaiting||safety.ready!==true||provider.estimateValidity?.forecastCurrent!==true
          ||pending.recheck&&(!currentForecast(provider)||!(Date.parse(provider.lastForecast?.inputAsOf)>=pending.recheck.requestedAt))){
          pending.diagnosticReason='forecast_unavailable_or_changed';return status();
        }
        pending.lastAttemptAt=attemptedAt;
        if(mode==='auto'){
          const armed=await automatic.arm(limits);
          if(!current())return status();
          if(armed.state!=='armed'){
            pending.reason=startBlockers.has(armed.reason)?armed.reason:'automatic_not_ready';
            return status();
          }
        }
        if(intent.limit>0)manualContinuation={observerGeneration:intent.observerGeneration,observerInstanceId:intent.observerInstanceId,
          pause:null,attempts:0,lastAttemptAt:null};
        entryRecovery=null;state='running';reason=null;recoveryPending=false;readRecovery=false;
        return status();
      }
      if(acquisitionWaiting||safety.ratingsOnlyReady!==true||safety.ratingsOnlyMarket?.boundary!==false){
        pending.diagnosticReason='waiting_for_market';return status();
      }
      if(provider.requestInFlight!==false||provider.analysisResumePending!==false||provider.forecastRefreshPending!==false){
        pending.diagnosticReason='provider_busy';return status();
      }
      pending.diagnosticReason='checking_order_proof';
      pending.lastAttemptAt=attemptedAt;
      const valid=()=>current()&&now()>=attemptedAt&&now()-attemptedAt<entryProofMs;
      let prepared,admitted=false,recheckSent=false;
      try{
        const result=await prepareRatingsEntry(intent,valid,safety.priorExecutionWindowStart,pending.recheck);
        if(result?.priorOrderStart)prepared=result;
        if(!valid()){pending.diagnosticReason='proof_expired';return status();}
        if(!prepared){
          pending.diagnosticReason=null;
          const specific=pending.recheck&&['ticket_unverified','coverage_unverified','spending_limit_reached'].includes(result?.blocker);
          pending.reason=specific||entryProofBlockers.has(result?.blocker)?result.blocker:'own_submission_unresolved';
          if(pending.recheck)pending.recheck.failure=pending.reason;
          return status();
        }
        const {anchorStart,deadline,limit,incidentId,observerGeneration,observerInstanceId}=intent;
        // The provider may commit even if its response never reaches this worker.
        if(pending.recheck){pending.recheck.requestedAt=now();recheckSent=true;}
        const promoted=await controlProvider({action:pending.recheck?'recheck_manual_entry':'promote_ratings_entry',mode:intent.mode,anchorStart,deadline,limit,incidentId,
          observerGeneration,observerInstanceId,priorOrderStart:prepared.priorOrderStart});
        const refusal=publicRecords.sanitizePromotionRefusal(promoted?.promotionRefusal);
        if(recheckSent){
          if(!current())return status();
          const held=promoted?.purpose==='ratings_only'&&refusal&&promoted.safety?.state==='paused'
            &&promoted.safety.ready===false&&promoted.safety.incidentId===incidentId;
          if(!continuationCountdownMatches(promoted,intent)||promoted.configured!==true||promoted.running!==true
            ||promoted.settings?.roundLimit!==limit||!held&&(promoted.purpose!==null||'promotionRefusal' in promoted))
            return stop('paused','source_or_safety_paused');
          if(held){
            pending.diagnosticReason=refusal;
            const market=promoted.safety.ratingsOnlyMarket;
            if(valid()&&promoted.safety.ratingsOnlyReady===true&&market?.boundary===false
              &&market.roundKey===pending.recheck.roundKey&&market.end===safety.ratingsOnlyMarket.end)pending.recheck.failure=refusal;
            return status();
          }
        }
        if(!valid()){
          if(recheckSent&&current())return stop('paused','source_or_safety_paused');
          pending.diagnosticReason='proof_expired';return status();
        }
        if(promoted?.purpose==='ratings_only'){
          pending.diagnosticReason=refusal??'prior_order_proof_refused';return status();
        }
        if(promoted?.purpose!==null||promoted.running!==true||!continuationCountdownMatches(promoted,intent)
          ||pending.recheck&&(promoted.forecastRefreshPending!==true||promoted.lastForecast!==null||promoted.safety?.state!=='healthy'
            ||promoted.requestInFlight!==false||promoted.analysisResumePending!==false||promoted.state!=='running')
          ||promoted.safety?.ready!==true||promoted.safety.incidentId!==null)return stop('paused','session_changed',null,refusal,
            continuationChange(promoted,intent)??(promoted?.purpose!==null?'provider_purpose_changed':'provider_transition_unverified'));
        if(!await prepared.accept()||!valid())return current()?stop('paused','source_or_safety_paused'):status();
        if(pending.recheck)prepared.admit();
        admitted=true;
        ratingsOnly=false;ratingsBinding=null;inheritedRatings=false;
        state='paused';recoveryPending=true;reason='startup_waiting_for_forecast';
        pending.phase='forecast';pending.reason='forecast_unavailable_or_changed';pending.diagnosticReason=null;pending.lastAttemptAt=null;
        accept(promoted);
        return status();
      }catch{
        if(recheckSent&&current())return stop('paused','source_or_safety_paused');
        if(current()){pending.diagnosticReason=null;pending.reason='own_ledger_unavailable';}
        return status();
      }finally{
        if(prepared&&!admitted)await Promise.resolve().then(()=>prepared.discard()).catch(()=>{});
      }
    }
    function firstForecastPending(){return firstForecast!==null;}
    function waitingProvider(provider,intent){
      return continuationCountdownMatches(provider,intent)&&provider.configured===true&&provider.running===true
        &&provider.purpose===null&&provider.analysisResumePending===false&&provider.safety.incidentId===null
        &&!provider.safety.reasons?.includes('execution_uncertain')
        &&['running','requesting','waiting_for_current_data'].includes(provider.state)
        &&provider.analysisSession.elapsedWindows===1+Math.floor((now()-Date.parse(intent.anchorStart))/quarterMs)
        &&now()<deadline;
    }
    function healthyInputs(provider){
      return provider.safety.ready===true&&provider.safety.state==='healthy'&&provider.contextStatus?.status==='ready'
        &&!provider.safety.boundaryGrace&&!provider.safety.acquisitionGrace;
    }
    function currentForecast(provider){
      return healthyInputs(provider)&&provider.forecastRefreshPending===false&&provider.estimateValidity?.forecastCurrent===true
        &&Date.parse(provider.lastForecast?.expiresAt)>now();
    }
    async function advanceFirstForecast(provider,token,readAt){
      const intent=firstForecast,auto=automatic.status(),safety=provider.safety;
      const changed=continuationChange(provider,intent);
      if(changed)return stop('paused','session_changed',null,null,changed);
      if(auto.state!=='disarmed'||auto.reason!=='mode_changed'||!waitingProvider(provider,intent))
        return stop('paused','source_or_safety_paused');
      if(safety.state==='syncing'&&safety.ready===false&&(safety.boundaryGrace===true||safety.acquisitionGrace===true))
        return status();
      if(!healthyInputs(provider))return stop('paused','source_or_safety_paused');
      if(!currentForecast(provider))return status();
      const armed=await automatic.arm(limits);
      expire();
      if(token!==generation){
        if(state!=='running'&&state!=='starting'&&automatic.status().state==='armed')automatic.disarm('start_superseded');
        return status();
      }
      if(armed.state!=='armed'){
        startBlocker=startBlockers.has(armed.reason)?armed.reason:'unknown_startup_blocker';
        return stop('paused','automatic_not_ready');
      }
      if(now()-readAt>=3000||!waitingProvider(provider,intent)||!currentForecast(provider))
        return stop('paused','source_or_safety_paused');
      manualContinuation={observerGeneration:intent.observerGeneration,observerInstanceId:intent.observerInstanceId,
        pause:null,attempts:0,lastAttemptAt:null};
      firstForecast=null;state='running';reason=null;recoveryPending=false;
      return status();
    }
    function start(options,requestedPurpose=null,recoveredStart=null,manualPublicFeedResume=null,observerProof=null){
      if(startTask&&state==='starting')return startTask;
      if(recoveryPending||stopIntent)return Promise.resolve(status());
      // The panel's Start button only starts a stopped run; switching an active run needs Stop first (#28).
      if((options?.requireStopped===true||ratingsOnly)&&active(state))return Promise.resolve({...status(),reason:'run_already_active'});
      if(!['manual','auto'].includes(options?.mode)||!Number.isInteger(options.cycleLimit)||options.cycleLimit<0||options.cycleLimit>20
        ||!root.AutoPolicy?.validLimits(options.limits))return Promise.resolve({...status(),reason:'invalid_workflow_limits'});
      const keepSession=state==='running',autoWindow=observerProof?.autoStartWindow;
      if(autoWindow){
        const at=now(),{requestedAt,anchorStart,deadline:expires,limit}=autoWindow;
        const start=Math.floor(requestedAt/quarterMs)*quarterMs;
        if(keepSession||options.mode!=='auto'||options.requireStopped!==true||![null,'ratings_only'].includes(requestedPurpose)
          ||!Number.isSafeInteger(requestedAt)||requestedAt<0||at<requestedAt||limit!==options.cycleLimit||Date.parse(anchorStart)!==start
          ||(limit===0?expires!==null:Date.parse(expires)!==start+limit*quarterMs||at>=Date.parse(expires)))
          return Promise.resolve({...status(),reason:'countdown_unverified'});
      }
      const token=++generation;
      finalEntryHold=null;
      ratingsOnly=requestedPurpose==='ratings_only';
      const manualRatings=observerProof?.verifyManualRatings;
      const manualRatingsCountdown=!!manualRatings&&ratingsOnly&&options.mode==='manual'&&!keepSession&&options.cycleLimit>0;
      const armOnStart=options.mode==='auto'&&!ratingsOnly;
      ratingsBinding=null;ratingsReadLostAt=null;
      manualContinuation=null;
      inheritedRatings=manualRatingsCountdown;
      entryRecovery=null;manualCheck=null;
      rolloverMarkers=null;
      const allowContinuation=!ratingsOnly&&!keepSession&&options.requireStopped===true&&options.cycleLimit>0;
      const record=activeDiagnostic=newDiagnostic('start');let stage='observations';
      const stageAt=value=>{stage=value;};
      const startStop=(why,code)=>{failDiagnostic(record,stage,code);return stop('paused',why,record);};
      mode=options.mode;cycleLimit=options.cycleLimit;limits={...defaults,...clone(options.limits),roundLimit:cycleLimit};
      state='starting';reason=null;startBlocker=null;if(!keepSession)remainingCycles=cycleLimit||null;started=true;waitedRound=null;waitProof=null;entryPause=null;
      if(!keepSession){
        spentCents=0;anchor=autoWindow?.anchorStart??null;deadline=autoWindow?.deadline?Date.parse(autoWindow.deadline):null;
        planningCosts=null;transportProof=null;readRecovery=false;reservations.clear();
      }
      automatic.disarm('mode_changed');
      // A click which recovered an old Stop only owns the documents that confirmed it.
      const sourceChanged=()=>Object.assign(Error('observer_tab_changed'),{workflowCode:'observer_tab_changed'});
      const valid=()=>{
        if(autoWindow)expire();
        if(token!==generation)return false;
        if(recoveredStart&&!recoveredStart.current())throw sourceChanged();
        return true;
      };
      async function verifyStartPair(safety){
        stageAt('source_wait');
        return observerProof.current()&&await observerProof.verify()&&observerProof.current()
          &&(!manualRatings||await manualRatings(safety)&&observerProof.current());
      }
      async function verifyRecoveredStart(){
        if(!await recoveredStart.verify())throw sourceChanged();
      }
      const task=(async()=>{
        try{
          if(ensureObservations)await ensureObservations(valid);if(!valid())return status();
          if(recoveredStart){await verifyRecoveredStart();if(!valid())return status();}
          stageAt('native_pause');if(await pauseActions(ratingsOnly?'ratings_only':null)!==true)throw Object.assign(Error('workflow_pause_unconfirmed'),{workflowCode:'native_pause_unconfirmed'});if(!valid())return status();
          stageAt('provider_read');
          if(recoveredStart){await verifyRecoveredStart();if(!valid())return status();}
          const before=await readProvider();if(!valid())return status();
          if(manualRatings){
            const ready=ratingsOnly&&mode==='manual'&&!keepSession&&options.requireStopped===true&&providerOff(before)
              &&await manualRatings(before.safety);
            if(!valid())return status();
            if(!ready)return startStop('startup_data_unavailable','source_unavailable');
          }
          stageAt('provider_configure');
          if(recoveredStart){await verifyRecoveredStart();if(!valid())return status();}
          const runSettings=before.supportsRoundLimitOnly===true?{roundLimit:cycleLimit}:{...before.settings,roundLimit:cycleLimit};
          const configured=await configureProvider(runSettings);if(!valid())return status();
          let provider=manualRatings?configured:before,startSent=false,forecastBinding=null;const waitingAt=now(),until=waitingAt+10000;
          for(let attempt=0;attempt<40&&valid();attempt++){
            expire();if(!valid())return status();
            if(!startSent){
              if(provider.configured===false||provider.state==='not_connected'){stageAt('provider_start');return startStop('jev_not_connected','provider_not_connected');}
              const safety=provider.safety;
              if(manualPublicFeedResume!==null&&(mode!=='manual'||ratingsOnly||keepSession||options.requireStopped!==true
                ||!providerOff(provider)||!publicRecords.matchesPublicFeedResume(safety,manualPublicFeedResume))){
                stageAt('source_wait');return startStop('startup_data_unavailable','source_unavailable');
              }
              if(ratingsOnly&&safety?.ratingsOnlyReady===true&&typeof safety.incidentId==='string'&&safety.incidentId
                &&typeof safety.observerGeneration==='string'&&safety.observerGeneration)
                ratingsBinding={ratingsIncidentId:safety.incidentId,observerGeneration:safety.observerGeneration};
              const canStart=ratingsOnly?ratingsBinding!==null:(safety?.ready===true||safety?.resumeAvailable===true)&&!safety.reasons?.includes('execution_uncertain');
              if(provider.configured===true&&canStart){
                if(recoveredStart){await verifyRecoveredStart();if(!valid())return status();}
                // A ready ledger can skip prior-order admission. Still bind a missing-window
                // recovery to Edge after the journal write, native Pause and provider setup.
                let currentMarketResume=null;
                if(!ratingsOnly&&safety?.reasons?.includes('round_unverified')){
                  stageAt('source_wait');
                  if(!manualPublicFeedResume)currentMarketResume=publicRecords.publicFeedResumeProof(safety);
                  const resume=manualPublicFeedResume??currentMarketResume;
                  const matches=!keepSession&&options.requireStopped===true&&providerOff(provider)&&!!resume?.market
                    &&await verifyRecoveredMarket(resume);
                  if(!valid())return status();
                  if(!matches)return startStop('startup_data_unavailable','source_unavailable');
                }
                // A stale provider read cannot authorize a start after either
                // document, market, or collector changed during setup.
                if(observerProof){
                  const ready=(!manualRatings||providerOff(provider))&&await verifyStartPair(safety);
                  if(!valid())return status();
                  if(!ready)return startStop('startup_data_unavailable','observer_tab_changed');
                }
                if(armOnStart&&allowContinuation&&!recoveredStart&&typeof safety.observerGeneration==='string'&&safety.observerGeneration
                  &&typeof safety.observerInstanceId==='string'&&safety.observerInstanceId)
                  forecastBinding={observerInstanceId:safety.observerInstanceId,observerGeneration:safety.observerGeneration};
                stageAt('provider_start');startSent=true;provider=await controlProvider({action:'start',newSession:!keepSession,
                  ...(ratingsOnly?{purpose:'ratings_only',...ratingsBinding}:safety.incidentId?{acknowledgedIncidentId:safety.incidentId}:{}),
                  ...(manualRatingsCountdown?{manualRatingsCountdown:true}:{}),
                  ...(autoWindow?{autoStartWindow:autoWindow}:{}),
                  ...(allowContinuation?mode==='auto'?{autoContinuation:true}:{manualContinuation:true}:{}),
                  ...(currentMarketResume===null?{}:{currentMarketResume}),
                  ...(manualPublicFeedResume===null?{}:{manualPublicFeedResume})});
                if(!valid())return status();
              }else reason='startup_waiting_for_sources';
            }
            if(startSent){
              if(recoveredStart){await verifyRecoveredStart();if(!valid())return status();}
              if(forecastBinding&&(provider.safety?.observerInstanceId!==forecastBinding.observerInstanceId
                ||provider.safety?.observerGeneration!==forecastBinding.observerGeneration))return startStop('session_changed','session_changed');
              if(provider.running!==true){accept(provider,record);return status();}
              const accepted=accept(provider,record);if(!valid())return status();
              if(accepted&&(ratingsOnly||provider.safety?.ready===true)){
                if(!armOnStart||provider.estimateValidity?.forecastCurrent===true){
                  // The provider reply can arrive after the original market has rolled over.
                  if(observerProof){
                    const ready=await verifyStartPair(provider.safety)
                      &&(!manualRatings||provider.safety.ratingsOnlyMarket.start===anchor);
                    if(!valid())return status();
                    if(!ready)return startStop('startup_data_unavailable','observer_tab_changed');
                  }
                  if(armOnStart){
                    stageAt('automatic_arm');
                    const armed=await automatic.arm(limits,observerProof?.accepts);
                    if(!valid()){automatic.disarm('start_superseded');return status();}
                    if(observerProof&&!observerProof.current())return startStop('startup_data_unavailable','observer_tab_changed');
                    if(armed.state!=='armed'){startBlocker=startBlockers.has(armed.reason)?armed.reason:'unknown_startup_blocker';return startStop('automatic_not_ready','unavailable');}
                  }
                  if(!valid())return status();
                  const {observerGeneration,observerInstanceId}=provider.safety;
                  if(allowContinuation&&typeof observerGeneration==='string'&&observerGeneration&&typeof observerInstanceId==='string'&&observerInstanceId)
                    manualContinuation={observerGeneration,observerInstanceId,pause:null,attempts:0,lastAttemptAt:null};
                  if(prepareRatingsEntry&&ratingsOnly&&(!manualRatings||manualRatingsCountdown)&&options.requireStopped===true&&!keepSession&&observerInstanceId){
                    const intent=Object.freeze({mode,limits:Object.freeze(clone(limits)),anchorStart:anchor,
                      deadline:provider.analysisSession.deadline,limit:cycleLimit,incidentId:ratingsBinding.ratingsIncidentId,
                      observerGeneration,observerInstanceId});
                    if(manualRatingsCountdown){
                      const entryFailure=observerProof?.entryFailure,market=provider.safety.ratingsOnlyMarket;
                      const failure=manualEntryFailure(entryFailure?.reason);
                      manualCheck={intent,id:root.crypto.randomUUID(),verifyRatingsMarket:observerProof?.verifyRatingsMarket,
                        failure:failure&&market?.boundary===false&&market.roundKey===entryFailure.roundKey
                          ?{reason:failure,roundKey:market.roundKey,end:market.end}:null};
                    }
                    else entryRecovery={intent,phase:'held',reason:'own_submission_unresolved',lastAttemptAt:null};
                  }
                  state='running';reason=null;publishedDiagnostic=null;activeDiagnostic=null;return status();
                }
                reason='startup_waiting_for_forecast';
              }else reason='startup_waiting_for_sources';
            }
            if(!valid()||now()>=until)break;
            await delay(250);if(!valid())return status();stageAt('provider_read');
            const readAt=now();provider=await readProvider();
            if(armOnStart&&valid()&&(now()<readAt||now()-readAt>=3000))return startStop('workflow_status_unavailable','timeout');
            if(armOnStart&&now()>=until)break;
          }
          if(valid()){stage=reason==='startup_waiting_for_forecast'?'forecast_wait':'source_wait';
            // Keep the original finite Start inert until a fresh private arm check.
            if(stage==='forecast_wait'&&forecastBinding&&anchor&&deadline!==null){
              expire();if(!valid())return status();
              const intent={...forecastBinding,anchorStart:anchor,deadline:new Date(deadline).toISOString(),limit:cycleLimit};
              const auto=automatic.status();
              if(auto.state==='disarmed'&&auto.reason==='mode_changed'&&waitingProvider(provider,intent)&&healthyInputs(provider)
                &&typeof provider.estimateValidity?.forecastCurrent==='boolean'){
                firstForecast=intent;state='paused';recoveryPending=true;reason='startup_waiting_for_forecast';
                publishedDiagnostic=null;activeDiagnostic=null;return status();
              }
            }
            return startStop(reason==='startup_waiting_for_forecast'?'startup_forecast_unavailable':'startup_data_unavailable',reason==='startup_waiting_for_forecast'?'forecast_unavailable':'source_unavailable');}
        }catch(error){if(token===generation){
          if(stage==='native_pause')recordPauseRoute(record,error);
          failDiagnostic(record,stage,error?.workflowCode);return stop('paused','workflow_start_failed',record);
        }}
        return status();
      })();
      startTask=task;task.finally(()=>{if(startTask===task)startTask=null;});return task;
    }
    function waitForRatingsStatus(){
      if(manualCheck)manualCheck.failure=null;
      state='paused';recoveryPending=true;reason='workflow_status_unavailable';
      return status();
    }
    function reconnectableRatings(){
      return ratingsOnly&&mode==='manual'&&deadline!==null&&manualCheck
        &&typeof manualCheck.verifyRatingsMarket==='function'&&transportProof?.startsWith('instance:');
    }
    async function reconcileRatingsStatus(provider,token,before){
      if(!reconnectableRatings())return null;
      const check=manualCheck,{intent}=check,safety=provider?.safety,market=safety?.ratingsOnlyMarket;
      if(continuationChange(provider,intent,true)!==null||provider.configured!==true||provider.running!==true
        ||provider.purpose!=='ratings_only'||provider.settings?.roundLimit!==cycleLimit
        ||safety?.state!=='paused'||safety.ready!==false||safety.incidentId!==intent.incidentId)return null;
      if(provider.manualRatingsReconnectPending===true&&provider.state==='waiting_for_current_data'
        &&provider.lastForecast===null)return waitForRatingsStatus();
      const next=safety.observerGeneration,changed=next!==intent.observerGeneration;
      if(changed&&(typeof next!=='string'||!next
        ||provider.manualRatingsReconnectFromGeneration!==intent.observerGeneration))return null;
      if(!changed&&ratingsReadLostAt===null&&!recoveryPending)return null;
      if(safety.ratingsOnlyReady!==true||market?.boundary!==false)return changed?waitForRatingsStatus():null;
      const verified=await check.verifyRatingsMarket(market,next).catch(()=>false);
      if(now()<before)return stop('paused','clock_changed');
      expire();
      if(token!==generation||manualCheck!==check||stopIntent)return status();
      if(!verified||now()-before>=3000){
        ratingsReadLostAt??=before;
        return waitForRatingsStatus();
      }
      if(changed){
        check.intent=Object.freeze({...intent,observerGeneration:next});
        check.id=root.crypto.randomUUID();
        check.failure=null;
        ratingsBinding={...ratingsBinding,observerGeneration:next};
      }
      return null;
    }
    function refresh(){
      expire();if(!active(state)&&!recoveryPending&&!stopIntent||state==='starting')return Promise.resolve(status());
      if(checkTask)return Promise.resolve(status());
      if(refreshTask)return refreshTask;const token=generation;
      const task=(async()=>{let statusReadAt=null;try{
        if(stopIntent)return reconcileStop();
        const before=now();statusReadAt=before;let provider=await readProvider();if(token!==generation)return status();
        if(now()<before){return stop('paused','clock_changed');}if(now()-before>=3000)throw Error('stale_status');
        statusReadAt=null;
        if(reconnectableRatings()){
          const waiting=await reconcileRatingsStatus(provider,token,before);
          if(waiting)return waiting;
          if(token!==generation)return status();
        }else if(ratingsReadLostAt!==null&&now()-ratingsReadLostAt>=5000)
          return stop('paused','workflow_status_unavailable',null,null,'provider_status_timeout');
        const autoHold=mode==='auto'&&manualContinuation?automatic.ownedRolloverHold?.():null;
        const pause=originalManualPause(provider,autoHold);
        if(pause){provider=await continueManualRatings(provider,pause,token,autoHold);if(!provider)return status();}
        else if(autoHold){awaitSuccessor();return status();}
        if(!accept(provider))return status();
        if(firstForecast)return await advanceFirstForecast(provider,token,before);
        if(ratingsOnly){
          ratingsReadLostAt=null;
          recoveryPending=acquisitionWaiting;state=recoveryPending?'paused':'running';reason=recoveryPending?'source_recovery_wait':null;
          return entryRecovery?advanceRatingsEntry(provider,token):status();
        }
        if(entryRecovery)return advanceRatingsEntry(provider,token);
        const auto=automatic.status();
        if(provider.safety?.incidentId&&provider.safety.dataRecoveryEligible!==true)return stop('paused','source_or_safety_paused');
        if(mode==='auto'&&auto.state==='completed'&&['spending_limit_reached','loss_limit_reached'].includes(auto.reason))return stop('completed',auto.reason);
        if(mode==='auto'&&!['armed','submitting'].includes(auto.state)&&!auto.recoveryPending)return stop('paused',auto.reason||'automatic_paused',null,null,auto.reason);
        if(acquisitionWaiting){state='paused';recoveryPending=true;reason='source_recovery_wait';automatic.pauseRecovery?.();return status();}
        if(mode==='auto'&&auto.recoveryPending){state='paused';recoveryPending=true;reason='source_recovery_wait';return status();}
        if(provider.safety?.ready!==true&&!provider.safety?.boundaryGrace&&!acquisitionWaiting)return stop('paused','source_or_safety_paused');
        if(recoveryPending){state='running';recoveryPending=false;readRecovery=false;}
        reason=mode==='auto'&&auto.settlementWaiting===true?auto.reason:acquisitionWaiting?'source_recovery_wait'
          :provider.state==='waiting_for_next_cycle'||mode==='auto'&&auto.reason==='pending_next_cycle'?'pending_next_cycle':null;
        return status();
      }catch{if(token===generation){
        if(statusReadAt!==null&&mode==='auto'&&manualContinuation){
          if(now()<statusReadAt)return stop('paused','clock_changed');
          expire();if(token!==generation)return status();
          if(automatic.ownedRolloverHold?.()){awaitSuccessor();return status();}
        }
        if(statusReadAt!==null&&ratingsOnly&&ratingsBinding&&transportProof?.startsWith('instance:')){
          if(now()<statusReadAt)return stop('paused','clock_changed');
          expire();if(token!==generation)return status();
          ratingsReadLostAt??=statusReadAt;
          if(!reconnectableRatings()&&now()-ratingsReadLostAt>=5000)
            return stop('paused','workflow_status_unavailable',null,null,'provider_status_timeout');
          return waitForRatingsStatus();
        }
        if(firstForecast)return stop('paused','workflow_status_unavailable');
        if(entryRecovery){
          state='paused';recoveryPending=true;reason='workflow_status_unavailable';return status();
        }
        if(ratingsOnly)return stop('paused','workflow_status_unavailable');
        automatic.pauseRecovery?.();const auto=automatic.status();
        if(mode==='auto'&&!auto.recoveryPending)return stop('paused',auto.reason||'automatic_paused',null,null,auto.reason);
        state='paused';recoveryPending=true;readRecovery=true;reason='workflow_status_unavailable';
      }return status();}})();
      refreshTask=task;task.finally(()=>{if(refreshTask===task)refreshTask=null;});return task;
    }
    function check(proposal){
      if(ratingsOnly)return 'own_submission_unresolved';
      expire();if(!started)return null;
      if(state!=='running')return state==='completed'?['spending_limit_reached','loss_limit_reached'].includes(reason)?reason:'countdown_complete':'workflow_not_running';
      if(acquisitionWaiting)return 'source_recovery_wait';
      if(!proposal||!['BUY','BUY_MORE','CLOSE'].includes(proposal.action)||typeof proposal.roundKey!=='string'
        ||!Number.isSafeInteger(proposal.quantity)||proposal.quantity<1)return 'workflow_action_unverified';
      const slot=cycle(proposal.roundKey),close=proposal.action==='CLOSE';
      if(!close&&entryPause?.market.roundKey===proposal.roundKey&&now()<Date.parse(entryPause.market.roundEnd))return 'cycle_action_limit_reached';
      if(close?slot.close:slot.close||proposal.action==='BUY'&&slot.entry)return 'cycle_action_limit_reached';
      if((close?slot.closeRetries:slot.entryRetries)>=MAX_FAILED_ATTEMPTS_PER_CYCLE)return 'cycle_attempt_limit_reached';
      if(!close&&(slot.entryContracts+proposal.quantity>limits.maxContractsPerCycle||proposal.limits?.recommendedCents>limits.maxPriceCents))return 'entry_limit_reached';
      return null;
    }
    function reserve(review,roundEnd){
      const p=review&&{...review,roundKey:review.binding?.roundKey,limits:{recommendedCents:review.limitCents}},failure=check(p);if(failure)return failure;
      if(!started)return null;
      const end=Date.parse(roundEnd);if(!Number.isFinite(end)||now()>=end||now()<end-900000)return 'round_expired';
      if(!review.verified||!Number.isFinite(review.feesCents)||review.feesCents<0||!Number.isInteger(review.limitCents)||review.limitCents<1||review.limitCents>99)return 'review_unverified';
      const close=review.action==='CLOSE',slot=cycle(p.roundKey),fees=Math.max(review.feesCents,review.quantity*2);
      const expense=close?Math.max(0,fees-slot.exitReserveCents):review.quantity*(review.limitCents+2)+fees+(slot.runningCostCharged?0:limits.runningCostCentsPerOrder);
      if(spentCents+expense>limits.maxSpendCents)return 'spending_limit_reached';
      const record={reviewId:review.id,orderId:null,roundKey:p.roundKey,close,quantity:review.quantity,limitCents:review.limitCents,expense,
        runningCost:close||slot.runningCostCharged?0:limits.runningCostCentsPerOrder,exitUsed:close?Math.min(fees,slot.exitReserveCents):0,previousEntry:slot.entry};
      // A later accepted reservation supersedes the older Manual shutdown proof.
      if(mode==='manual')finalEntryHold=null;
      if(typeof review.id==='string'&&review.id){reservations.set(review.id,record);if(reservations.size>64)reservations.delete(reservations.keys().next().value);}
      spentCents+=expense;if(close){slot.close=true;slot.exitReserveCents=Math.max(0,slot.exitReserveCents-fees);}else{slot.entry=true;slot.entryContracts+=review.quantity;slot.exitReserveCents+=2*review.quantity;slot.runningCostCharged=true;}
      return null;
    }
    // Unknown fills stay charged; a close retry still requires fresh native position and order verification.
    function undo(record,filled,{noClick=false}={}){
      const slot=cycle(record.roundKey);
      if(record.close){
        if(filled===null||filled<record.quantity){slot.close=false;slot.closeRetries++;}
        if(filled===0){spentCents=Math.max(0,spentCents-record.expense);slot.exitReserveCents+=record.exitUsed;}
        return;
      }
      if(filled===null||filled>=record.quantity)return;
      const unfilled=record.quantity-filled;
      const refund=filled===0?record.expense-record.runningCost:unfilled*(record.limitCents+2);
      spentCents=Math.max(0,spentCents-Math.max(0,refund));
      slot.entryContracts=Math.max(0,slot.entryContracts-unfilled);slot.exitReserveCents=Math.max(0,slot.exitReserveCents-2*unfilled);
      if(filled===0){
        slot.entry=record.previousEntry;
        if(!noClick)slot.entryRetries++;
      }
    }
    function retireReservation(reviewId){
      if(mode==='manual'&&finalEntryHold?.reviewId===reviewId)finalEntryHold=null;
      reservations.delete(reviewId);
    }
    function releaseReview(reviewId,{noClick=true}={}){
      const record=reservations.get(reviewId);if(!record)return false;
      retireReservation(reviewId);undo(record,0,{noClick});return true;
    }
    function settleReservation(order){
      const reviewId=order?.review?.id,orderId=order?.result?.id;
      if(typeof reviewId==='string'&&reservations.has(reviewId)&&typeof orderId==='string'&&orderId)reservations.get(reviewId).orderId=orderId;
      const record=typeof orderId==='string'&&orderId&&[...reservations.values()].find(value=>value.orderId===orderId)
        ||(typeof reviewId==='string'?reservations.get(reviewId):null);
      if(!record)return;
      if(['FILLED','SETTLED'].includes(order.kind)){reservations.delete(record.reviewId);return;}
      if(!['CANCELED','REJECTED','EXPIRED'].includes(order.kind)||order.result?.id!==record.orderId)return;
      const filled=order.result?.filledQuantity;
      retireReservation(record.reviewId);
      undo(record,Number.isSafeInteger(filled)&&filled>=0&&filled<=record.quantity?filled:null);
    }
    function entryAnalysisPaused(observation){
      const market=entryPause?.market;
      return !!market&&state==='running'&&!stopIntent&&now()<Date.parse(market.roundEnd)
        &&observation?.roundKey===market.roundKey&&observation.window?.end===market.roundEnd
        &&publicRecords.contractFingerprint(observation)===market.contractFingerprint;
    }
    async function syncEntryAnalysis(market,runMode,receipts){
      expire();
      const at=now(),end=Date.parse(market.roundEnd);
      if(state!=='running'||stopIntent||ratingsOnly||mode!==runMode||!anchor
        ||!Number.isFinite(end)||at<end-quarterMs||at>=end)return;
      const prior=entryPause?.market.roundKey===market.roundKey?entryPause:null;
      if(prior&&prior.market.contractFingerprint!==market.contractFingerprint)return;
      const accepted=receipts.find(item=>['PENDING','PARTIALLY_FILLED','FILLED'].includes(item.status)||item.filledQuantity>0);
      const canceled=!accepted&&prior&&receipts.some(item=>item.id===prior.orderId&&item.filledQuantity===0&&item.remainingQuantity===0
        &&['CANCELED','REJECTED','EXPIRED'].includes(item.status));
      if(!accepted&&!canceled)return;
      if(!prior||prior.resuming!==canceled)entryPause={market,orderId:accepted?.id??prior.orderId,resuming:canceled,attempts:0,lastAttemptAt:-Infinity,confirmed:false};
      const pause=entryPause;
      if(pause.confirmed||pause.attempts>=3||at-pause.lastAttemptAt<entryRetryMs)return;
      pause.attempts++;pause.lastAttemptAt=at;
      try{
        const provider=await controlProvider({action:canceled?'resume_entry_analysis':'pause_entry_analysis',market,anchorStart:anchor});
        if(entryPause!==pause||provider?.running!==true||provider.analysisSession?.anchorStart!==anchor)return;
        const reported=provider.entryAnalysisPause;
        if(canceled){
          const receivedAt=now();
          if(state==='running'&&receivedAt>=at&&receivedAt<end&&reported===undefined&&provider.lastForecast===null)entryPause=null;
          return;
        }
        pause.confirmed=reported?.roundKey===market.roundKey&&reported?.roundEnd===market.roundEnd
          &&reported?.contractFingerprint===market.contractFingerprint;
      }catch{}
    }
    async function observePrivate(snapshot,roundEnd,order,observation,{allowBudgetComplete=true}={}){
      if(state!=='running'||ratingsOnly)return;
      settleReservation(order);
      if(snapshot?.orders?.state!=='known')return;
      const key=snapshot.binding?.roundKey;if(typeof key!=='string')return;
      if(snapshot.position?.state==='held'&&Number.isSafeInteger(snapshot.position.quantity)&&snapshot.position.quantity>0){
        const held=cycle(key);held.entry=true;held.entryContracts=Math.max(held.entryContracts,snapshot.position.quantity);return;
      }
      if(snapshot?.position?.state!=='none')return;
      if(['submissionPendingQuantity','pendingEntryQuantity','pendingCloseQuantity'].some(key=>snapshot.orders[key]!==0))return;
      const at=Date.parse(snapshot.observedAt),binding=bindingKey(snapshot.binding),end=Date.parse(roundEnd),slot=cycles.get(key);
      const current=binding&&Number.isFinite(at)&&now()>=at&&now()-at<5000&&Number.isFinite(end)&&now()<end&&now()>=end-900000
        &&observation?.roundKey===key&&observation?.sourceUrl===snapshot.binding.sourceUrl&&observation?.window?.end===roundEnd;
      const exhausted=budgetComplete(roundEnd);
      if(allowBudgetComplete&&exhausted&&current&&!snapshot.previousRounds?.length
        &&['IDLE','PAUSED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(order?.kind)
        &&(!slot?.entry||slot.close||order.kind==='SETTLED'))return stop('completed','spending_limit_reached');
      if(exhausted)return;
      if(!slot?.entry||!slot.close||waitedRound===key)return;
      if(!Number.isFinite(end)||now()>=end)return;
      if(observation?.roundKey!==key||observation?.sourceUrl!==snapshot.binding?.sourceUrl||observation?.window?.end!==roundEnd)return;
      if(!binding||!Number.isFinite(at)||now()<at||now()-at>=5000||order?.kind!=='FILLED'
        ||order.result?.status!=='FILLED'||order.result.action!=='CLOSE'||typeof order.result.id!=='string'||!order.result.id)return;
      const token=generation;
      waitedRound=key;waitProof={roundKey:key,roundEnd:new Date(end).toISOString(),binding,anchor,deadline};reason='pending_next_cycle';
      try{await controlProvider({action:'wait_next_cycle',roundEnd:waitProof.roundEnd});}
      catch{if(token===generation){waitProof=null;await stop('paused','cycle_wait_unconfirmed');}}
    }
    function autoRecoverySource(provider){
      if(mode!=='auto'||state!=='paused'||!recoveryPending||stopIntent||ratingsOnly||entryRecovery)return null;
      if(firstForecast)return waitingProvider(provider,firstForecast)&&currentForecast(provider)?'current':'unverified';
      return transportProof?.startsWith('instance:')===true&&transport(provider.safety)===transportProof
        &&provider.analysisSession?.phase==='active'&&provider.analysisSession.anchorStart===anchor
        &&provider.analysisSession.limit===cycleLimit&&(deadline===null?provider.analysisSession.deadline===null
          :Date.parse(provider.analysisSession.deadline)===deadline&&now()<deadline)?'current':'unverified';
    }
    function waitingForNextCycle(provider,observation,snapshot){
      const session=provider?.analysisSession,at=Date.parse(snapshot?.observedAt),slot=cycles.get(observation?.roundKey);
      return state==='running'&&mode==='auto'&&waitProof!==null&&provider.running===true&&provider.state==='waiting_for_next_cycle'
        &&session?.phase==='active'&&session.anchorStart===waitProof.anchor&&session.anchorStart===anchor&&session.limit===cycleLimit
        &&(session.deadline===null?null:Date.parse(session.deadline))===waitProof.deadline
        &&(deadline===null||now()<deadline)&&observation?.roundKey===waitProof.roundKey&&observation?.window?.end===waitProof.roundEnd
        &&now()<Date.parse(waitProof.roundEnd)&&bindingKey(snapshot?.binding)===waitProof.binding
        &&Number.isFinite(at)&&now()>=at&&now()-at<5000&&snapshot.position?.state==='none'&&snapshot.orders?.state==='known'
        &&['submissionPendingQuantity','pendingEntryQuantity','pendingCloseQuantity'].every(key=>snapshot.orders[key]===0)
        &&slot?.entry===true&&slot.close===true;
    }
    function cycleStatus(key){const slot=cycles.get(key);return slot?{entryAttempted:slot.entry,entryContracts:slot.entryContracts,closeAttempted:slot.close}:null;}
    return {start,recheckBuy,stop,stopForCollectorDependency,pendingStopForStart,retainFinalAutoHold,retainManualDispatch,refresh,status,publicStatus,check,reserve,releaseReview,observePrivate,syncEntryAnalysis,entryAnalysisPaused,cycleStatus,waitingForNextCycle,autoRecoverySource,firstForecastPending};
  }
  const api={create,defaults};if(typeof module!=='undefined'){root.AutoPolicy??=require('./auto-policy.js');module.exports=api;}root.WorkflowSession=api;
})(globalThis);
