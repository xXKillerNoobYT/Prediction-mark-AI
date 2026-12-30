(function(root){
  'use strict';
  const A=typeof module!=='undefined'?require('./auto-policy.js'):root.AutoPolicy;
  const P=typeof module!=='undefined'?require('./proposals.js'):root.Proposals;
  const clone=value=>JSON.parse(JSON.stringify(value));
  const reasonCode=value=>typeof value==='string'&&/^[a-z_]{1,80}$/.test(value)?value:'live_inputs_unavailable';
  const positive=value=>Number.isSafeInteger(value)&&value>0;
  const kinds=new Set(['IDLE','PAUSED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']);
  const counts=['submissionPendingQuantity','pendingEntryQuantity','filledEntryQuantity','pendingCloseQuantity','filledCloseQuantity'];
  const binding=value=>JSON.stringify(['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].map(key=>value?.[key]));
  const decision=p=>JSON.stringify([p?.id,p?.action,p?.side,p?.roundKey,p?.sourceUrl,p?.tabId,p?.collectorCommandId,p?.contractFingerprint,
    p?.inputFingerprint,p?.inputAsOf,p?.expiresAt,p?.bidCents,p?.askCents,p?.quantity,p?.limits?.recommendedCents,p?.probability,p?.strength,p?.sizing?.settingsFingerprint,
    p?.probabilityRatio?.numerator,p?.probabilityRatio?.denominator]);
  const entryEvidence=p=>[Date.parse(p.inputAsOf),Date.parse(p.currentQuoteObservedAt??p.quoteObservedAt)];
  const reviewKey=r=>JSON.stringify([r?.id,r?.verified,binding(r?.binding),r?.action,r?.side,r?.quantity,r?.limitCents,r?.feesCents,r?.timeInForce,r?.expiration]);
  const validLimits=A.validLimits;
  // Routine, non-financial conditions: the run stays armed and re-evaluates on the next tick.
  const SKIPPABLE=new Set(['private_data_stale','context_read_stale','fresh_observed_quotes_required','forecast_unavailable_or_changed',
    'automatic_context_unavailable','order_pending']);
  const RESTING_MS=120000,CUTOFF_MARGIN_MS=30000,CANCEL_CONFIRM_MS=30000,RETRY_COOLDOWN_MS=10000,MAX_FAILED_ATTEMPTS_PER_CYCLE=3,MAX_CANCEL_ATTEMPTS=3;
  const LIVE=['PENDING','PARTIALLY_FILLED'],TERMINAL=['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'];
  const filledOf=(order,quantity)=>['FILLED','SETTLED'].includes(order?.kind)?quantity
    :Number.isSafeInteger(order?.result?.filledQuantity)&&order.result.filledQuantity>=0&&order.result.filledQuantity<=quantity?order.result.filledQuantity:null;
  function create({read,request,reportIssue=()=>{},onComplete=()=>{},now=Date.now,executionPolicy='buy_hold',receiptStage=()=>null,requireLossEvidence=false}){
    const policy=['buy_hold','managed'].includes(executionPolicy)?executionPolicy:null;
    const privateView=c=>policy==='buy_hold'&&c?.privateReply?.executionBook
      ?P.appContext(c.privateReply,now())||{scope:'app-owned-entry',position:{state:'unknown'},orders:{state:'unknown'}}:c?.privateReply?.snapshot;
    const actionAllowed=p=>policy==='managed'||policy==='buy_hold'&&p?.action==='BUY';
    const holding=s=>policy==='buy_hold'&&s?.position?.state==='held';
    let state='disarmed',reason='not_armed',limits=null,generation=0,busy=null,lastContext=null,session=null,lastClock=null,pending=null;
    let expiredGeneration=null;
    let lastReview=null;
    let recoveryPending=false,settlementWaiting=false,ownedHold=null,cancelUnsentCommit=null,entryEvaluation=null,lastSubmissionStage=null;
    const retryAt={entry:null,close:null};
    const entryReviewMisses=new Map();
    function rememberEntryMiss(p){entryReviewMisses.set(p.side,{roundKey:p.roundKey,evidence:entryEvidence(p)});}
    function coolingDown(proposal,roundKey,at){
      const retry=retryAt[actionClass(proposal)];
      return retry?.roundKey===roundKey&&at<retry.until;
    }
    const actionClass=p=>p?.action==='CLOSE'?'close':'entry';
    let progress={spentCents:0,reservedCents:0,contracts:0,submittedOrders:0,elapsedRounds:0};
    const consumed=new Set();
    const cycles=new Map();
    function cycle(key){
      if(!cycles.has(key)){cycles.set(key,{entryAttempted:false,entryContracts:0,closeAttempted:false,exitReserveCents:0,runningCostCharged:false,
        entryRetries:0,closeRetries:0,closeSkips:0});
        if(cycles.size>32)cycles.delete(cycles.keys().next().value);}
      return cycles.get(key);
    }
    function lossEvidence(c,runId){
      const proof=c?.lossBudget,book=c?.privateReply?.executionBook,at=now();
      return proof&&typeof proof.runId==='string'&&proof.runId&&proof.runId===(runId??book?.activeRun?.runId)
        &&proof.runId===book?.activeRun?.runId&&book.activeRun.mode==='auto'&&book.activeRun.closedAt===null
        &&proof.ledgerId===book.ledgerId&&proof.revision===book.revision&&Number.isSafeInteger(proof.exposureCents)
        &&Number.isSafeInteger(proof.checkedAt)&&at>=proof.checkedAt&&at-proof.checkedAt<5000?proof:null;
    }
    function lossBlock(c,additional=0){
      if(limits.maxLossCents===undefined)return null;
      const proof=lossEvidence(c,session.lossRunId);
      const total=proof?.exposureCents+additional;
      if(!proof||!Number.isSafeInteger(additional)||additional<0||!Number.isSafeInteger(total))return 'loss_budget_unverified';
      return proof.exposureCents>=limits.maxLossCents||total>limits.maxLossCents?'loss_limit_reached':null;
    }
    function entryLimit(p){return progress.submittedOrders>=limits.maxOrders||progress.contracts+(p?.quantity||0)>limits.maxContracts
      ||progress.spentCents>=limits.maxSpendCents||p?.quantity>(limits.maxContractsPerCycle??Number.MAX_SAFE_INTEGER)
      ||p?.limits?.recommendedCents>(limits.maxPriceCents??99);}
    function entryExceedsBudget(p,c){
      if(!p||p.action==='CLOSE')return false;
      const exitFee=A.planningExitFeeCents(c.settlementFeeCents),cost=A.roundRunningCost(c.runningCostEstimate,new Date(Date.parse(c.roundEnd)-900000).toISOString(),now());
      if(exitFee===null)return false;
      const running=cycle(c.roundKey).runningCostCharged?0:Math.max(limits.runningCostCentsPerOrder,cost??0);
      return progress.spentCents+p.quantity*(p.limits?.recommendedCents+2+exitFee)+running>limits.maxSpendCents;
    }
    function budgetComplete(c){
      const s=privateView(c),slot=cycle(c.roundKey);
      const exit=A.planningExitFeeCents(c.settlementFeeCents);
      // Later quarters may be cheaper; only the configured running-cost floor is irreducible.
      const exhausted=progress.spentCents>=limits.maxSpendCents||exit!==null
        &&limits.maxSpendCents-progress.spentCents<Math.ceil(1+2+exit+limits.runningCostCentsPerOrder);
      return exhausted&&progress.reservedCents===0&&!pending
        &&s.position.state==='none'&&!s.previousRounds?.length
        &&(!slot.entryAttempted||slot.closeAttempted||c.privateReply.order?.kind==='SETTLED');
    }
    function executionUncertain(value){const reply=value?.privateReply||value;
      return ['UNKNOWN','SUBMITTING'].includes(reply?.order?.kind)||['own_submission_unresolved','own_ledger_unavailable','legacy_own_submission_unresolved'].includes(reply?.executionBook?.reason)
        ||(policy==='buy_hold'&&reply?.executionBook?reply.executionBook.currentRound?.ownOrders:reply?.snapshot?.orders)?.submissionPendingQuantity>0;}
    function haltUncertainty(value,token,roundKey){
      if(!executionUncertain(value)||token!==generation&&!expiredReply(token))return false;
      stopUncertain(roundKey||value?.roundKey||session?.roundKey,token);return true;
    }
    async function readContext(token,roundKey){
      const value=clone(await read());
      if(token===generation)lastContext=value;
      haltUncertainty(value,token,roundKey);
      return value;
    }
    async function requestPrivate(event,proposal,extra,token,roundKey){
      if(event==='PREPARE'&&!actionAllowed(proposal))return {order:{kind:'PAUSED',reason:'automatic_action_not_allowed'}};
      const reply=await request(event,proposal,extra);haltUncertainty(reply,token,roundKey);return reply;
    }
    function privateProblem(c,{review=false,pendingReceipt=false}={}){
      if(executionUncertain(c))return 'execution_uncertain';
      const reply=c?.privateReply,s=privateView(c),at=Date.parse(s?.observedAt);
      if(s?.scope==='app-owned-entry'&&s.book?.state!=='ready')return s.book?.reason||'own_ledger_unavailable';
      if(!Number.isFinite(at)||now()<at||now()-at>=5000)return 'private_data_stale';
      if(!s?.binding||s.binding.roundKey!==c.roundKey||!s.binding.documentId||!s.binding.contractFingerprint)return 'private_identity_unverified';
      if(!['none','held'].includes(s.position?.state)||s.orders?.state!=='known'
        ||counts.some(key=>!Number.isSafeInteger(s.orders[key])||s.orders[key]<0))return 'private_state_unknown';
      if(s.position.state==='held'&&(!positive(s.position.quantity)||!['YES','NO'].includes(s.position.side)))return 'private_state_unknown';
      if(!pendingReceipt&&(s.orders.pendingEntryQuantity||s.orders.pendingCloseQuantity))return 'order_pending';
      if(review?reply.order?.kind!=='REVIEW_READY':!kinds.has(reply.order?.kind)&&!(pendingReceipt&&['PENDING','PARTIALLY_FILLED'].includes(reply.order?.kind)))return 'order_not_idle';
      if(reply.order?.reason==='manual_edit'||reply.status?.reason==='manual_edit')return 'manual_edit';
      return null;
    }
    function problem(c,options={}){
      if(!policy)return 'automatic_policy_invalid';
      if(executionUncertain(c))return 'execution_uncertain';
      if(!c||c.ready!==true)return reasonCode(c?.reason);
      if(typeof c.sessionId!=='string'||!c.sessionId||typeof c.roundKey!=='string'||!c.roundKey
        ||typeof c.sizingFingerprint!=='string'||!c.sizingFingerprint||!positive(c.elapsedRounds))return 'session_unverified';
      const end=Date.parse(c.roundEnd),deadline=c.sessionDeadline===null?null:Date.parse(c.sessionDeadline);
      if(!Number.isFinite(end)||now()>=end||now()<end-900000)return 'round_expired';
      if(c.sessionDeadline!==null&&(!Number.isFinite(deadline)||now()>=deadline))return 'session_expired';
      if(!Number.isSafeInteger(c.roundLimit)||c.roundLimit<0)return 'round_limit_unverified';
      if(c.roundLimit>0&&c.elapsedRounds>c.roundLimit)return 'round_limit_reached';
      return privateProblem(c,options);
    }
    function armedProblem(c,options={}){
      const failure=problem(c,options);if(failure)return failure;
      if(lastClock!==null&&now()<lastClock)return 'clock_changed';lastClock=now();
      if(c.sessionId!==session.id)return 'session_changed';
      if(c.sizingFingerprint!==session.sizing)return 'sizing_changed';
      if(c.sessionDeadline!==session.providerDeadline||c.roundLimit!==session.providerRoundLimit)return 'session_changed';
      if(c.elapsedRounds<progress.elapsedRounds)return 'session_changed';
      progress.elapsedRounds=c.elapsedRounds;
      if(now()>=session.deadline||limits.roundLimit>0&&c.elapsedRounds>limits.roundLimit)return 'session_expired';
      session.resumedSuccessor=null;
      if(session.roundKey!==c.roundKey)session.formScope=c.autoForm?.scope;
      session.lastRoundEnd=Date.parse(c.roundEnd);
      session.roundKey=c.roundKey;session.roundEnd=c.roundEnd;session.instrumentId=c.instrumentId;session.binding=binding(privateView(c).binding);
      return null;
    }
    function settlementWaitAllowed(c,allowCleared=false){
      const s=c?.privateReply?.snapshot,prior=s?.previousRounds||[];
      const awaiting=c?.settlementWait===true&&prior.length>0&&prior.every(value=>value.status==='settlement_pending'
        &&value.identityVerified===true&&kinds.has(value.orderKind));
      const cleared=allowCleared&&prior.length===0&&c?.reason==='forecast_unavailable_or_changed';
      return c?.settlementContextReady===true&&s?.position?.state==='none'&&(awaiting||cleared);
    }
    function status(context){
      if(context)lastContext=context;
      const lastReceipt=lastReview&&lastSubmissionStage&&receiptStage(lastReview.id,lastReview.fingerprint,lastReview.roundKey);
      const armContext=settlementWaitAllowed(lastContext)?{...lastContext,ready:true}:lastContext;
      return {state,reason,recoveryPending,settlementWaiting,canArm:!ownedHold&&!recoveryPending&&!busy&&!['armed','submitting'].includes(state)&&!problem(armContext),
        limits:limits?clone(limits):null,progress:{...progress},cycle:lastContext?.roundKey?clone(cycle(lastContext.roundKey)):null,
        ...(state==='armed'&&session?.lossRunId?{entryClickRunId:session.lossRunId}:{}),
        ...(lastSubmissionStage?{lastSubmissionStage}:{}),
        ...(lastReceipt?{lastReceipt}:{}),
        ...((state==='paused'||state==='disarmed'&&lastSubmissionStage==='execution_uncertain')
          &&reason==='execution_uncertain'&&lastReceipt==='awaiting_receipt'&&lastReview.diagnostic
          ?{receiptDiagnostic:lastReview.diagnostic}:{}),
        ...(entryEvaluation&&now()>=entryEvaluation.evaluatedAt&&now()<entryEvaluation.expiresAt?{entryEvaluation:clone(entryEvaluation)}:{})};
    }
    function stop(next,why){
      const active=state==='armed'||state==='submitting'||recoveryPending,settlingIncident=state==='paused'&&reason==='execution_uncertain',code=reasonCode(why);
      if(code==='mode_changed')lastSubmissionStage=null;
      else if(code==='execution_uncertain'&&state==='submitting'&&lastSubmissionStage==='commit_requested')lastSubmissionStage='execution_uncertain';
      generation++;ownedHold=null;recoveryPending=false;settlementWaiting=false;entryEvaluation=null;state=next;reason=code;
      if(active)Promise.resolve().then(()=>request('PAUSE',undefined,{reason:code})).catch(()=>{});
      const completedGeneration=generation;
      if((active||settlingIncident)&&next==='completed')Promise.resolve().then(()=>{
        if(generation===completedGeneration&&state==='completed')return onComplete();
      }).catch(()=>{});
      return status();
    }
    function disarm(why='user_disarmed'){return stop('disarmed',why);}
    function retainOwnedRollover(result,context,token){
      const hold=result?.ownedRolloverHold,start=Date.parse(hold?.windowStart),end=Date.parse(hold?.windowEnd),at=now();
      if(token!==generation||policy!=='buy_hold'||state!=='submitting'||!hold||result.order?.kind!=='UNKNOWN'
        ||result.executionBook?.reason!=='own_submission_unresolved'||result.executionBook.currentRound?.roundKey!==context.roundKey
        ||hold.roundKey!==context.roundKey||hold.roundKey!==session.roundKey||hold.windowEnd!==context.roundEnd
        ||typeof hold.attemptId!=='string'||!hold.attemptId||typeof hold.runId!=='string'||!hold.runId
        ||start%900000!==0||end-start!==900000||at<start||at>=end||end>=session.deadline||at<lastClock)return false;
      uncertain(hold.roundKey);stop('paused','execution_uncertain');ownedHold=Object.freeze({...hold});return true;
    }
    function ownedRolloverHold(){
      const at=now();
      // The held attempt is inert. It can only be consumed for the immediately following quarter.
      return ownedHold&&state==='paused'&&at>=lastClock&&at<session.deadline&&at<Date.parse(ownedHold.windowEnd)+900000?ownedHold:null;
    }
    function resumeOwnedRollover(hold,successor){
      const start=Date.parse(successor?.start),end=Date.parse(successor?.end),at=now();
      if(!hold||ownedRolloverHold()!==hold||busy||pending||hold.windowEnd!==successor?.start
        ||end-start!==900000||at<start||at>=end||typeof successor.roundKey!=='string'||!successor.roundKey
        ||successor.roundKey===hold.roundKey||typeof successor.exchangeContractId!=='string'||!successor.exchangeContractId)return false;
      // Public verification can finish before the original ticket is replaced.
      // Remember only this successor until the first successful private check.
      session.resumedSuccessor={roundKey:successor.roundKey,instrumentId:successor.exchangeContractId,end};
      if(lastReview)delete lastReview.diagnostic;
      ownedHold=null;state='armed';reason=null;return true;
    }
    function pauseRecovery(){
      if(state==='submitting'&&cancelUnsentCommit?.()!==true){
        uncertain(lastContext?.roundKey);return stop('paused','execution_uncertain');
      }
      if(!['armed','submitting'].includes(state)&&!recoveryPending)return status();
      if(!recoveryPending){const token=++generation;Promise.resolve().then(()=>requestPrivate('PAUSE',undefined,{reason:'source_recovery_wait'},token,session?.roundKey)).catch(()=>{});}
      state='paused';recoveryPending=true;entryEvaluation=null;reason='source_recovery_wait';return status();
    }
    function awaitingForm(c){
      const at=now(),form=c.autoForm,order=c.privateReply?.order;
      const canWait=state==='armed'&&!recoveryPending
        ||state==='paused'&&recoveryPending&&!pending&&!form?.consumed;
      if(!form?.missing||policy!=='buy_hold'||!canWait||settlementWaiting
        ||!session.formScope||form.scope!==session.formScope||c.roundKey!==session.roundKey
        ||c.instrumentId!==session.instrumentId||c.roundEnd!==session.roundEnd||c.elapsedRounds!==progress.elapsedRounds
        ||c.sessionId!==session.id||c.sizingFingerprint!==session.sizing||c.sessionDeadline!==session.providerDeadline
        ||c.roundLimit!==session.providerRoundLimit||at<lastClock||at>=session.lastRoundEnd||at>=session.deadline)return false;
      if(pending)return form.consumed&&pending.roundKey===c.roundKey&&receiptMatches(order,pending)
        &&['PENDING','PARTIALLY_FILLED','FILLED'].includes(order.kind);
      return form.consumed?order?.kind==='FILLED'&&cycle(c.roundKey).entryAttempted
        :['IDLE','PAUSED'].includes(order?.kind)&&!cycle(c.roundKey).entryAttempted;
    }
    function passiveReadLost(c){
      const reply=c.privateReply,at=now();
      return recoveryPending&&policy==='buy_hold'&&!pending&&!settlementWaiting&&progress.submittedOrders===0
        &&c.ready===false&&c.reason==='private_state_unverified'
        &&reply?.status?.kind==='UNKNOWN'&&reply.status.reason==='private_read_unavailable'
        &&Object.keys(reply).length===1&&Object.keys(reply.status).length===2
        &&c.sessionId===session.id&&c.sessionDeadline===session.providerDeadline&&c.roundLimit===session.providerRoundLimit
        &&c.sizingFingerprint===session.sizing&&c.elapsedRounds===progress.elapsedRounds
        &&typeof c.instrumentId==='string'&&!!c.instrumentId&&c.instrumentId===session.instrumentId
        &&c.roundKey===session.roundKey&&c.roundEnd===session.roundEnd&&at>=lastClock&&at<session.lastRoundEnd&&at<session.deadline;
    }
    function recovering(c){
      if(!session||!(c.acquisitionGrace===true||c.dataRecoveryPending===true||c.forecastRefreshPending===true||c.collectorLag===true)
        ||c.sessionId!==session.id||c.sizingFingerprint!==session.sizing||now()<lastClock||now()>=session.deadline
        ||c.sessionDeadline!==session.providerDeadline||c.roundLimit!==session.providerRoundLimit)return false;
      if(c.collectorLag===true&&(!recoveryPending||pending||c.elapsedRounds!==progress.elapsedRounds
        ||c.roundKey!==session.roundKey||c.roundEnd!==session.roundEnd||binding(c.privateReply?.snapshot?.binding)!==session.binding))return false;
      if(c.acquisitionGrace===true&&(c.roundKey!==session.roundKey||c.roundEnd!==session.roundEnd
        ||binding(c.privateReply?.snapshot?.binding)!==session.binding||!(Date.parse(c.recoveryDeadline)>now()&&Date.parse(c.recoveryDeadline)-now()<=5000)))return false;
      return !privateProblem(c,{pendingReceipt:!!pending,review:c.privateReply?.order?.kind==='REVIEW_READY'});
    }
    async function arm(value,acceptsRound){
      if(ownedHold||recoveryPending||busy||state==='armed'||state==='submitting')return status();
      if(!policy){state='paused';reason='automatic_policy_invalid';return status();}
      if(!validLimits(value)||value.maxLossCents!==undefined&&!positive(value.maxLossCents)){
        reason='limits_required';return status();
      }
      const requested=clone(value);
      if(requireLossEvidence)requested.maxLossCents??=requested.maxSpendCents;
      const token=++generation;let c;expiredGeneration=null;
      try{c=await readContext(token);}catch{if(token===generation){state='paused';reason='context_unavailable';}return status();}
      if(token!==generation)return status();
      if(acceptsRound&&!acceptsRound(c?.roundKey))return disarm('observation_session_changed');
      lastContext=c;
      const wait=settlementWaitAllowed(c),failure=problem(wait?{...c,ready:true}:c);if(failure){state='paused';reason=failure;return status();}
      if(requested.roundLimit>0&&c.elapsedRounds>requested.roundLimit){state='completed';reason='round_limit_reached';return status();}
      const loss=requested.maxLossCents!==undefined?lossEvidence(c):null;
      if(requested.maxLossCents!==undefined&&!loss){state='paused';reason='own_ledger_unavailable';return status();}
      limits=requested;lastSubmissionStage=null;consumed.clear();lastClock=now();pending=null;retryAt.entry=null;retryAt.close=null;
      entryReviewMisses.clear();
      const localDeadline=limits.roundLimit===0?Infinity:Date.parse(c.roundEnd)+(limits.roundLimit-c.elapsedRounds)*900000;
      session={id:c.sessionId,lossRunId:loss?.runId,formScope:c.autoForm?.scope,sizing:c.sizingFingerprint,providerDeadline:c.sessionDeadline,providerRoundLimit:c.roundLimit,lastRoundEnd:Date.parse(c.roundEnd),
        roundKey:c.roundKey,roundEnd:c.roundEnd,instrumentId:c.instrumentId,binding:binding(privateView(c).binding),
        deadline:Math.min(localDeadline,c.sessionDeadline===null?Infinity:Date.parse(c.sessionDeadline))};
      progress={spentCents:0,reservedCents:0,contracts:0,submittedOrders:0,elapsedRounds:c.elapsedRounds};
      state='armed';settlementWaiting=wait;reason=wait?'settlement_pending':null;return status();
    }
    function setEntryRating(minRating){
      if(!Number.isInteger(minRating)||minRating<1||minRating>10
        ||!['armed','submitting'].includes(state)&&!recoveryPending||minRating===limits.minRating)return;
      limits={...limits,minRating};
      entryEvaluation=null;
    }
    function actionBlock(p,c,at=now()){
      const s=privateView(c);
      if(!p)return 'proposal_unavailable';
      if(!actionAllowed(p))return 'automatic_action_not_allowed';
      if(p.roundKey!==c.roundKey)return 'contract_changed';
      if(p.action==='BUY'&&c.privateReply?.snapshot?.ticket?.reviewOnlyUnverified===true)return 'review_control_unavailable';
      if(p.quoteStateVerified===false)return 'quote_state_unverified';
      if(p.action==='BUY'){
        const gate=P.entryDecision(p,limits.minRating,at);
        if(!gate.eligible)return gate.blocker;
      }
      if(p.action!=='BUY'&&p.action!=='CLOSE'&&Number.isInteger(p.strength)&&p.strength<limits.minRating
        &&A.publicEligible(p,{minRating:1},at))return 'strength_below_entry_threshold';
      if(p.action!=='BUY'&&!A.publicEligible(p,limits,at))return reasonCode(p.reasons?.[0]||'no_eligible_opportunity');
      if(consumed.has(p.id))return 'entry_already_attempted';
      const current=cycle(c.roundKey);
      if((p.action==='CLOSE'?current.closeRetries:current.entryRetries)>=MAX_FAILED_ATTEMPTS_PER_CYCLE)return 'entry_limit_reached';
      if(coolingDown(p,c.roundKey,at))return 'retry_cooldown';
      const lastMiss=p.action==='CLOSE'?null:entryReviewMisses.get(p.side);
      if(lastMiss?.roundKey===c.roundKey&&!entryEvidence(p).some((stamp,i)=>Number.isFinite(stamp)&&stamp<=at
        &&(!Number.isFinite(lastMiss.evidence[i])||stamp>lastMiss.evidence[i])))return 'fresh_entry_evidence_required';
      const shared=c.workflowCycle,entryUsed=current.entryAttempted||shared?.entryAttempted;
      const entryContracts=Math.max(current.entryContracts,shared?.entryContracts||0);
      if(p.action==='CLOSE'?current.closeAttempted||shared?.closeAttempted
        :current.closeAttempted||shared?.closeAttempted||p.action==='BUY'&&entryUsed)return 'entry_already_attempted';
      if(p.action!=='CLOSE'){
        if(entryContracts+p.quantity>(limits.maxContractsPerCycle??Number.MAX_SAFE_INTEGER)||entryLimit(p))return 'entry_limit_reached';
        if(entryExceedsBudget(p,c))return 'spending_limit_reached';
        const loss=lossBlock(c,p.quantity*(p.limits?.recommendedCents+2));
        if(loss)return loss;
      }
      if(['tabId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].some(key=>p[key]!==s.binding[key]))return 'private_identity_unverified';
      if(p.action==='CLOSE')return s.position.state==='held'&&s.position.side===p.side&&positive(s.position.availableCloseQuantity)
        &&p.quantity<=s.position.availableCloseQuantity&&p.quantity<=s.position.quantity?null:'position_needs_verification';
      return (s.position.state==='none'&&p.action==='BUY'||s.position.state==='held'&&s.position.side===p.side&&p.action==='BUY_MORE')
        ?null:'position_needs_verification';
    }
    const eligible=(p,c)=>actionBlock(p,c)===null;
    function evaluatedEntry(c,decisions,selected,at){
      const market=privateView(c)?.binding;
      if(market?.roundKey!==c.roundKey||!market.contractFingerprint)return null;
      const sides={YES:{score:null,blocker:'proposal_unavailable'},NO:{score:null,blocker:'proposal_unavailable'}};
      let expiresAt=at+3000;
      for(const {proposal,blocker} of decisions){
        if(proposal.action!=='BUY'||!Object.hasOwn(sides,proposal.side)
          ||proposal.roundKey!==c.roundKey||proposal.contractFingerprint!==market.contractFingerprint)continue;
        const score=proposal.strength,expiry=Date.parse(proposal.expiresAt),quote=Date.parse(proposal.currentQuoteObservedAt??proposal.quoteObservedAt);
        const current=Number.isInteger(score)&&score>=1&&score<=10&&expiry>at&&proposal.publicInputsReady===true;
        if(current)expiresAt=Math.min(expiresAt,expiry,Number.isFinite(quote)?quote+5000:Infinity);
        sides[proposal.side]={score:current?score:null,blocker};
      }
      return {roundKey:c.roundKey,contractFingerprint:market.contractFingerprint,instrumentId:c.instrumentId??null,
        evaluatedAt:at,expiresAt,minRating:limits.minRating,
        state:'evaluated',selectedSide:selected?.action==='BUY'?selected.side:null,sides};
    }
    function reviewProblem(r,p,before){
      return !r?.verified||typeof r.id!=='string'||!r.id||binding(r.binding)!==binding(before.privateReply.snapshot.binding)
        ||r.action!==p.action||r.side!==p.side||r.quantity!==p.quantity||r.limitCents!==p.limits.recommendedCents
        ||!Number.isFinite(r.feesCents)||r.feesCents<0||r.timeInForce!=='Good till date'
        ||!Number.isFinite(Date.parse(r.preparedAt))||now()<Date.parse(r.preparedAt)||now()-Date.parse(r.preparedAt)>=5000;
    }
    function uncertain(roundKey){try{Promise.resolve(reportIssue({roundKey})).catch(()=>{});}catch{}}
    function receiptMatches(order,expected){
      const item=order?.result;
      return item&&typeof item.id==='string'&&item.id.length>0&&item.id.length<=500&&(!expected.orderId||item.id===expected.orderId)
        &&item.side===expected.side&&item.action===expected.action&&item.quantity===expected.quantity&&item.limitCents===expected.limitCents
        &&item.status===order.kind;
    }
    // Return reservations for contracts that verifiably did not trade. Unknown fills stay charged.
    function release(record,filled){
      const slot=cycle(record.roundKey);
      if(filled===null||filled<record.quantity)retryAt[record.isClose?'close':'entry']={roundKey:record.roundKey,until:now()+RETRY_COOLDOWN_MS};
      if(record.isClose){
        if(filled===null||filled<record.quantity){slot.closeAttempted=false;slot.closeRetries++;}
        if(filled===0){progress.spentCents=Math.max(0,progress.spentCents-record.reserved);slot.exitReserveCents+=record.exitCredit;}
        return;
      }
      if(filled===null||filled>=record.quantity)return;
      const unfilled=record.quantity-filled;
      const refund=filled===0?record.reserved-record.runningCost:Math.floor(unfilled*(record.limitCents+record.exitReservePerContract));
      progress.spentCents=Math.max(0,progress.spentCents-Math.max(0,refund));progress.contracts=Math.max(0,progress.contracts-unfilled);
      slot.entryContracts=Math.max(0,slot.entryContracts-unfilled);slot.exitReserveCents=Math.max(0,slot.exitReserveCents-record.exitReservePerContract*unfilled);
      if(filled===0){slot.entryAttempted=record.previousEntryAttempted;slot.entryRetries++;}
    }
    async function skip(code,c,token,proposal){
      if(proposal.action==='CLOSE'){
        const slot=cycle(c.roundKey);
        slot.closeSkips++;
        retryAt.close={roundKey:c.roundKey,until:slot.closeSkips>=MAX_FAILED_ATTEMPTS_PER_CYCLE?Date.parse(c.roundEnd):now()+RETRY_COOLDOWN_MS};
      }else if(code!=='entry_threshold_changed')rememberEntryMiss(proposal);
      try{await requestPrivate('PAUSE',undefined,{reason:code},token,c.roundKey);}catch{}
      if(token===generation&&(state==='armed'||state==='submitting')){if(countdownComplete())return finishCountdown();state='armed';reason=code;}
      return status();
    }
    function restingDeadline(roundEnd){
      const end=Date.parse(roundEnd);
      return Math.max(now()+5000,Math.min(end-CUTOFF_MARGIN_MS,now()+RESTING_MS));
    }
    async function cancelResting(token){
      const record=pending;record.canceling=true;record.cancelAttempts=(record.cancelAttempts||0)+1;
      record.deadline=now()+CANCEL_CONFIRM_MS;reason='order_cancel_pending';
      const prepared=await requestPrivate('PREPARE_CANCEL',undefined,{orderId:record.orderId},token,record.roundKey);
      if(token!==generation)return status();
      const r=prepared?.order?.review;
      if(prepared?.order?.kind!=='REVIEW_READY'||r?.verified!==true||r.action!=='CANCEL'||r.orderId!==record.orderId||typeof r.id!=='string'||!r.id){
        // The order may have filled meanwhile; the next read reconciles it. Retry the cancel a bounded number of times.
        record.canceling=false;record.deadline=now()+RETRY_COOLDOWN_MS;return status();
      }
      const committed=await requestPrivate('COMMIT',undefined,{reviewId:r.id},token,record.roundKey);
      if(token!==generation)return status();
      const kind=committed?.order?.kind;
      if(kind==='PAUSED'){record.canceling=false;record.deadline=now()+RETRY_COOLDOWN_MS;return status();}
      if(![...LIVE,...TERMINAL].includes(kind)){uncertain(record.roundKey);return stop('paused','execution_uncertain');}
      return status();
    }
    // After an attempted cancel the controller may hold the cancel review (or PAUSED) instead of the order receipt;
    // then the order is read from the native "Your orders" list by its exact id and terms.
    function pendingReceipt(c){
      const order=c?.privateReply?.order;
      if(receiptMatches(order,pending))return order;
      if(!pending.cancelAttempts||!(order?.kind==='PAUSED'||order?.review?.action==='CANCEL'))return order;
      const orders=c?.privateReply?.snapshot?.orders,found=orders?.state==='known'?(orders.items||[]).filter(item=>item?.id===pending.orderId):[];
      const candidate=found.length===1?{kind:found[0].status,result:found[0]}:null;
      return candidate&&receiptMatches(candidate,pending)?candidate:order;
    }
    async function reconcilePending(c,token){
      const order=pendingReceipt(c),identity= c?.privateReply?.snapshot?.binding;
      if(c?.roundKey!==pending.roundKey||binding(identity)!==pending.binding
        ||!receiptMatches(order,pending)||![...LIVE,...TERMINAL].includes(order?.kind)){
        uncertain(pending.roundKey);return stop('paused','execution_uncertain');
      }
      const failure=armedProblem(c,{pendingReceipt:true});if(failure){
        if(failure==='execution_uncertain'){uncertain(pending.roundKey);return stop('paused',failure);}
        if(!SKIPPABLE.has(failure))return stop('paused',failure);
        // Keep managing the resting order on fresh private evidence even while forecasts or quotes are briefly unavailable.
        const privateFailure=privateProblem(c,{pendingReceipt:true});
        if(privateFailure==='execution_uncertain'){uncertain(pending.roundKey);return stop('paused',privateFailure);}
        if(privateFailure){reason=privateFailure;return status();}
      }
      if(LIVE.includes(order.kind)){
        if(now()<pending.deadline){reason=pending.canceling?'order_cancel_pending':'order_pending';return status();}
        if(pending.canceling||pending.cancelAttempts>=MAX_CANCEL_ATTEMPTS){uncertain(pending.roundKey);return stop('paused','execution_uncertain');}
        return cancelResting(token);
      }
      const record=pending;pending=null;
      release(record,filledOf(order,record.quantity));
      reason=['FILLED','SETTLED'].includes(order.kind)?holding(privateView(c))?'holding_to_settlement':null:'order_'+order.kind.toLowerCase();return status();
    }
    function countdownComplete(){return session&&Number.isFinite(session.deadline)&&now()>=session.deadline;}
    function expiredReply(token){return token===expiredGeneration&&state==='completed';}
    function finishCountdown(code=reason==='execution_uncertain'?'execution_uncertain':'round_limit_reached'){
      // A native response can still arrive. Only that generation may settle its accounting.
      if(state==='completed')return status();
      if(state==='submitting'&&cancelUnsentCommit){
        // Only the native dispatcher can prove the request never reserved or submitted.
        try{cancelUnsentCommit();}catch{}
      }
      expiredGeneration=generation;return stop('completed',code);
    }
    function stopUncertain(key,token){
      if(expiredReply(token)){
        if(reason!=='execution_uncertain'){uncertain(key);reason='execution_uncertain';}
        if(lastSubmissionStage==='commit_requested')lastSubmissionStage='execution_uncertain';
        return status();
      }
      uncertain(key);return countdownComplete()?finishCountdown('execution_uncertain'):stop('paused','execution_uncertain');
    }
    async function run(click){
      if(state==='paused'&&reason==='execution_uncertain'&&countdownComplete())return finishCountdown();
      if(state!=='armed'&&!recoveryPending)return status();const token=generation;let c,submitted=false;
      try{
        if(countdownComplete())return finishCountdown();
        c=await readContext(token);if(token!==generation)return status();
        if(countdownComplete())return finishCountdown();
        if(lossBlock(c)==='loss_limit_reached')return stop('completed','loss_limit_reached');
        entryEvaluation=null;
        if(recoveryPending&&c.reason==='native_pause_pending')return status();
        if(passiveReadLost(c)){lastClock=now();reason='source_recovery_wait';return status();}
        if(awaitingForm(c)){
          session.waitingForForm=true;lastClock=now();reason='private_state_unverified';return status();
        }
        const recoveredForm=recoveryPending&&session.waitingForForm===true;
        if(session.waitingForForm){
          const same=c.roundKey===session.roundKey;
          if(same){
            const consumed=c.autoForm?.consumed&&cycle(c.roundKey).entryAttempted;
            if(c.autoForm?.scope!==session.formScope||c.elapsedRounds!==progress.elapsedRounds||c.roundEnd!==session.roundEnd
              ||binding(c.privateReply?.snapshot?.binding)!==session.binding||!c.autoForm.verified&&!consumed)
              return stop('paused','current_market_unverified');
          }else if(now()<session.lastRoundEnd||!c.autoForm?.verified&&!c.verifiedSuccessorTicketWait){
            return stop('paused','current_market_unverified');
          }
          session.waitingForForm=false;
        }
        if(recoveryPending&&c.roundKey===session.roundKey&&(c.ready===true||c.privateReply?.snapshot?.binding)
          &&(binding(c.privateReply?.snapshot?.binding)!==session.binding||session.instrumentId&&c.instrumentId!==session.instrumentId))
          return stop('paused','current_market_unverified');
        const cutoff=session.lastRoundEnd,recoveryDeadline=Date.parse(c.recoveryDeadline);
        const resumed=session.resumedSuccessor;
        const ticketDeadline=resumed&&resumed.roundKey===c.roundKey&&resumed.instrumentId===c.instrumentId
          &&resumed.end===Date.parse(c.roundEnd)?resumed.end:cutoff+120000;
        // Only the previously verified ticket may lag one adjacent public market. No proposal is executable here.
        if(!pending&&c.verifiedSuccessorTicketWait===true&&c.sessionId===session.id&&c.sessionDeadline===session.providerDeadline
          &&c.roundLimit===session.providerRoundLimit&&c.sizingFingerprint===session.sizing&&c.roundKey!==session.roundKey
          &&Date.parse(c.roundEnd)===cutoff+900000&&now()>=cutoff&&now()<Math.min(ticketDeadline,session.deadline)
          &&now()>=lastClock&&binding(c.privateReply?.snapshot?.binding)===session.binding
          &&[null,'private_state_unverified','forecast_unavailable_or_changed','previous_round_unresolved'].includes(c.reason)
          &&kinds.has(c.privateReply?.order?.kind)&&c.privateReply?.status?.kind==='OFF'
          &&c.privateReply.order.reason!=='manual_edit'&&c.privateReply.status.reason!=='manual_edit'){
          lastClock=now();reason='successor_ticket_pending';return status();
        }
        if(recovering(c)){lastClock=now();return pauseRecovery();}
        if(!pending&&c.boundaryGrace===true&&c.sessionId===session.id&&c.sizingFingerprint===session.sizing
          &&Number.isFinite(cutoff)&&recoveryDeadline===cutoff+120000&&now()>=cutoff&&now()<recoveryDeadline&&now()<session.deadline){
          reason='rollover_wait';return status();
        }
        if(pending&&policy==='buy_hold'&&c.privateReply?.executionBook){
          const book=c.privateReply.executionBook;
          if(book.state==='ready'&&pending.roundKey!==c.roundKey&&book.priorOwnedRounds?.some(item=>item.roundKey===pending.roundKey
            &&item.brokerOrderId===pending.orderId&&['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(item.state)))pending=null;
          else if(book.state==='ready'&&pending.roundKey===c.roundKey&&['PENDING','PARTIALLY_FILLED'].includes(c.privateReply.order?.kind)){
            const failure=armedProblem(c,{pendingReceipt:true});if(failure&&!SKIPPABLE.has(failure))return stop('paused',failure);
            reason=failure||'order_pending';return status();
          }
        }
        if(pending)return reconcilePending(c,token);
        if(settlementWaitAllowed(c,settlementWaiting)){
          const failure=armedProblem({...c,ready:true});if(failure)return stop('paused',failure);
          settlementWaiting=true;reason=c.settlementWait?'settlement_pending':'settlement_forecast_wait';return status();
        }
        const failure=armedProblem(c);if(failure){
          if(!SKIPPABLE.has(failure))return stop('paused',failure);
          settlementWaiting=false;reason=failure;return status();
        }
        if(recoveryPending){
          state='armed';recoveryPending=false;reason=null;
          // Let the workflow confirm its running state before the next accepted pair can prepare an order.
          if(recoveredForm)return status();
        }
        settlementWaiting=false;
        if(budgetComplete(c))return stop('completed','spending_limit_reached');
        if(holding(privateView(c))){reason='holding_to_settlement';return status();}
        if(c.waitingForNextCycle===true){
          if(privateView(c).position.state!=='none'||!c.workflowCycle?.entryAttempted||!c.workflowCycle?.closeAttempted)
            return stop('paused','cycle_wait_unverified');
          reason='pending_next_cycle';return status();
        }
        const proposals=Array.isArray(c.proposals)?c.proposals:[];
        const evaluatedAt=now();
        const decisions=proposals.map(proposal=>({proposal,blocker:actionBlock(proposal,c,evaluatedAt)}));
        const eligibleProposals=decisions.filter(item=>item.blocker===null).map(item=>item.proposal);
        const p=click?eligibleProposals.find(proposal=>proposal.action==='BUY'&&proposal.side===click.side
          &&proposal.id===click.proposalId&&proposal.bidCents===click.bidCents&&proposal.askCents===click.askCents
          &&proposal.quantity===click.quantity&&proposal.limits.recommendedCents===click.limitCents
          &&c.privateReply.snapshot?.binding?.documentId===click.documentId&&evaluatedAt<click.expiresAt)
          :eligibleProposals
          .sort((a,b)=>b.scenarioEdgeCents*b.quantity-a.scenarioEdgeCents*a.quantity)[0]||null;
        entryEvaluation=evaluatedEntry(c,decisions,p,evaluatedAt);
        if(click&&!p)return status();
        if(!p){reason=decisions.some(item=>item.blocker==='review_control_unavailable')?'review_control_unavailable'
          :proposals.some(value=>A.publicEligible(value,limits,now())&&coolingDown(value,c.roundKey,now()))?'retry_cooldown'
          :proposals.some(value=>value.quoteStateVerified===false)?'quote_state_unverified'
          :(cycle(c.roundKey).entryAttempted||c.workflowCycle?.entryAttempted)&&privateView(c).position.state==='none'?'pending_next_cycle'
          :proposals.some(value=>A.publicEligible(value,limits,now())&&entryExceedsBudget(value,c))?'spending_limit_reached'
          :decisions.find(item=>['loss_limit_reached','loss_budget_unverified'].includes(item.blocker))?.blocker
            ??(proposals.some(value=>value.action!=='CLOSE'&&entryLimit(value))?'entry_limit_reached':'no_eligible_opportunity');return status();}
        const frozen=clone(p),original=decision(p),selectedRating=limits.minRating;
        const prepared=await requestPrivate('PREPARE',frozen,{},token,c.roundKey);
        if(token!==generation)return status();
        if(countdownComplete())return finishCountdown();
        if(!prepared?.order)return stop('paused','context_unavailable');
        if(prepared.order.reason==='source_recovery_wait'){
          const recovery=await readContext(token,c.roundKey);if(token!==generation)return status();
          if(countdownComplete())return finishCountdown();
          if(recovering(recovery))return pauseRecovery();
        }
        if(prepared?.order?.kind!=='REVIEW_READY'||reviewProblem(prepared.order.review,frozen,c))return skip('review_unverified',c,token,frozen);
        const r=clone(prepared.order.review),reviewIdentity=reviewKey(r);
        const fresh=await readContext(token,c.roundKey);if(token!==generation)return status();
        if(countdownComplete())return finishCountdown();
        if(recovering(fresh)){await requestPrivate('PAUSE',undefined,{reason:'source_recovery_wait'},token,c.roundKey);if(token===generation)return pauseRecovery();return status();}
        const changed=armedProblem(fresh,{review:true});if(changed)return SKIPPABLE.has(changed)?skip(changed,c,token,frozen):stop('paused',changed);
        if(fresh.roundKey!==c.roundKey||binding(privateView(fresh).binding)!==binding(privateView(c).binding))return skip('contract_changed',c,token,frozen);
        if(holding(privateView(fresh)))return skip('holding_to_settlement',c,token,frozen);
        const current=Array.isArray(fresh.proposals)?fresh.proposals.find(q=>q.id===frozen.id):null;
        if(frozen.action==='BUY'&&selectedRating!==limits.minRating&&actionBlock(current,fresh)==='strength_below_entry_threshold')
          return skip('entry_threshold_changed',c,token,frozen);
        if(!eligible(current,fresh)||decision(current)!==original)return skip('proposal_changed',c,token,frozen);
        if(fresh.privateReply.order?.kind!=='REVIEW_READY'||reviewKey(fresh.privateReply.order.review)!==reviewIdentity
          ||reviewProblem(fresh.privateReply.order.review,frozen,fresh))return skip('review_changed',c,token,frozen);
        const gross=frozen.quantity*r.limitCents,isClose=frozen.action==='CLOSE';
        if(!Number.isSafeInteger(gross))return stop('paused','review_total_unverified');
        const roundCost=isClose?0:A.roundRunningCost(fresh.runningCostEstimate,new Date(Date.parse(fresh.roundEnd)-900000).toISOString(),now());
        const exitReserve=isClose?0:A.planningExitFeeCents(fresh.settlementFeeCents);
        if(exitReserve===null)return stop('paused','settlement_fee_unverified');
        const runningCost=isClose||cycle(c.roundKey).runningCostCharged?0:Math.max(limits.runningCostCentsPerOrder,roundCost??0);
        const planningFees=Math.max(r.feesCents,2*frozen.quantity)+exitReserve*frozen.quantity;
        const expense=planningFees+runningCost;
        const reviewed={action:frozen.action,quantity:frozen.quantity,priceCents:r.limitCents,probability:frozen.probability,
          probabilityRatio:frozen.probabilityRatio,feesCents:r.feesCents,reserveCents:exitReserve};
        const marginal=A.marginalValue(reviewed);
        const currentCycle=cycle(c.roundKey),exitCredit=isClose?Math.min(currentCycle.exitReserveCents,planningFees):0;
        const reserved=Math.ceil((isClose?0:gross)+expense-exitCredit);
        if(!Number.isFinite(marginal)||marginal<=0)return skip('reviewed_edge_not_positive',c,token,frozen);
        if(!isClose&&limits.minRating>5){
          // Subtract the required edge per contract before converting the exact
          // marginal to a number. The actual Review fee applies to the whole order.
          const required=A.entryEdgeFloor(limits.minRating);
          if(!Number.isInteger(required))return skip('strength_below_entry_threshold',c,token,frozen);
          const excess=A.marginalValue({...reviewed,priceCents:r.limitCents+required});
          if(!Number.isFinite(excess)||excess<0)return skip('strength_below_entry_threshold',c,token,frozen);
        }
        if(!isClose){
          const noHeadroom=lossBlock(fresh,gross+r.feesCents);
          if(noHeadroom)return skip(noHeadroom,c,token,frozen);
        }
        if(!Number.isSafeInteger(reserved)||reserved<0)return stop('paused','review_total_unverified');
        if(progress.spentCents+reserved>limits.maxSpendCents){
          await requestPrivate('PAUSE',undefined,{reason:'spending_limit_reached'},token,c.roundKey);if(token!==generation)return status();
          reason='spending_limit_reached';return status();
        }
        if(!actionAllowed(frozen)||!actionAllowed(current))return skip('automatic_action_not_allowed',c,token,frozen);
        const record={roundKey:c.roundKey,isClose,quantity:frozen.quantity,limitCents:r.limitCents,reserved,runningCost,exitCredit,
          exitReservePerContract:exitReserve,previousEntryAttempted:currentCycle.entryAttempted};
        const beforeCommit={progress:{...progress},cycle:{...currentCycle}};
        consumed.add(frozen.id);progress.reservedCents=reserved;if(!isClose)progress.contracts+=frozen.quantity;progress.submittedOrders++;
        if(isClose){currentCycle.closeAttempted=true;currentCycle.exitReserveCents-=exitCredit;}
        else{currentCycle.entryAttempted=true;currentCycle.entryContracts+=frozen.quantity;currentCycle.exitReserveCents+=exitReserve*frozen.quantity;currentCycle.runningCostCharged=true;}
        state='submitting';reason=null;submitted=true;lastSubmissionStage='commit_requested';
        lastReview={id:r.id,fingerprint:r.fingerprint,roundKey:c.roundKey};
        let canceledForRecovery=false;
        const result=await request('COMMIT',frozen,{reviewId:r.id,...(frozen.action==='BUY'?{entryMinRating:limits.minRating}:{})},cancelBeforeReservation=>{
          cancelUnsentCommit=()=>{
            if(token!==generation||cancelBeforeReservation()!==true)return false;
            canceledForRecovery=true;
            lastSubmissionStage='not_clicked';
            progress=beforeCommit.progress;
            Object.assign(currentCycle,beforeCommit.cycle);
            if(!isClose){consumed.delete(frozen.id);rememberEntryMiss(frozen);}
            return true;
          };
        });
        cancelUnsentCommit=null;
        if(canceledForRecovery)return recoveryPending&&countdownComplete()?finishCountdown():status();
        if(token===generation&&result?.order?.kind==='PAUSED'&&result.order.noClickConfirmed===true
          &&result.order.reason==='entry_threshold_changed'){
          lastSubmissionStage='not_clicked';progress=beforeCommit.progress;Object.assign(currentCycle,beforeCommit.cycle);
          consumed.delete(frozen.id);
          return skip(result.order.reason,c,token,frozen);
        }
        progress.spentCents+=reserved;progress.reservedCents=0;
        // An attempted submission stays charged before its uncertain reply revokes authority.
        if(token===generation&&result?.order?.kind==='UNKNOWN'&&result.order.reason==='own_submission_unresolved')
          lastReview.diagnostic=result.order.receiptDiagnostic;
        if(retainOwnedRollover(result,c,token))return status();
        if(haltUncertainty(result,token,c.roundKey))return status();
        const kind=result?.order?.kind;
        if(token!==generation&&!expiredReply(token))return status();
        if(!['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED','PENDING','PARTIALLY_FILLED','PAUSED'].includes(kind))return stopUncertain(c.roundKey,token);
        if(kind==='PAUSED'&&(policy==='buy_hold'||result?.executionBook)&&result.order.noClickConfirmed!==true)return stopUncertain(c.roundKey,token);
        if(['PENDING','PARTIALLY_FILLED'].includes(kind)){
          const expected={roundKey:c.roundKey,binding:binding(privateView(c).binding),side:frozen.side,
            action:frozen.action==='CLOSE'?'CLOSE':'BUY',quantity:frozen.quantity,limitCents:r.limitCents,
            deadline:restingDeadline(c.roundEnd)};
          if(!receiptMatches(result.order,expected))return stopUncertain(c.roundKey,token);
          lastSubmissionStage=kind==='PENDING'?'pending_receipt':'partial_receipt';
          pending={...expected,...record,orderId:result.order.result.id};if(countdownComplete()||expiredReply(token))return finishCountdown();
          state='armed';reason='order_pending';return status();
        }
        if(kind==='PAUSED'){
          lastSubmissionStage=result.order.noClickConfirmed===true?'not_clicked':null;
          if(!isClose&&result.order.noClickConfirmed===true){
            const analysisCost=result.order.reason==='entry_threshold_changed'?0:runningCost;
            progress={...beforeCommit.progress,spentCents:beforeCommit.progress.spentCents+analysisCost};
            Object.assign(currentCycle,beforeCommit.cycle,{runningCostCharged:beforeCommit.cycle.runningCostCharged||analysisCost>0});
            consumed.delete(frozen.id);
          }else release(record,0);
          if(countdownComplete()||expiredReply(token))return finishCountdown();
          if(result.order.reason==='loss_budget_unverified')return stop('paused',result.order.reason);
          state='armed';
          const failure=['loss_limit_reached','entry_threshold_changed'].includes(result.order.reason)?result.order.reason:'submission_not_confirmed';
          return skip(failure,c,token,frozen);
        }
        lastSubmissionStage=kind==='FILLED'?'filled_receipt':'terminal_receipt';
        release(record,filledOf(result.order,record.quantity));
        if(countdownComplete()||expiredReply(token))return finishCountdown();
        state='armed';reason=['FILLED','SETTLED'].includes(kind)?holding(privateView({privateReply:result}))?'holding_to_settlement':null:'order_'+kind.toLowerCase();return status();
      }catch{
        if(submitted){
          progress.spentCents+=progress.reservedCents;progress.reservedCents=0;
          if(token===generation||expiredReply(token))return stopUncertain(c?.roundKey,token);
          uncertain(c?.roundKey);
        }else if(token===generation){if(countdownComplete())return finishCountdown();stop('paused','context_unavailable');}
        return status();
      }finally{cancelUnsentCommit=null;}
    }
    function tick(click){
      if(busy){
        if(state==='completed')return Promise.resolve(status());
        if((state==='armed'||state==='submitting'||recoveryPending||state==='paused'&&reason==='execution_uncertain')
          &&countdownComplete())return Promise.resolve(finishCountdown());
        return busy;
      }
      busy=run(click).finally(()=>{busy=null;});return busy;
    }
    function buy(click){
      const at=now();
      if(busy||state!=='armed'||!session?.lossRunId||click.runId!==session.lossRunId
        ||!['YES','NO'].includes(click.side)||typeof click.documentId!=='string'||!click.documentId
        ||!Number.isSafeInteger(click.expiresAt)||click.expiresAt<=at||click.expiresAt>at+2000)return status();
      return tick(click);
    }
    return {arm,disarm,tick,buy,status,setEntryRating,pauseRecovery,ownedRolloverHold,resumeOwnedRollover};
  }
  const api={create,validLimits};if(typeof module!=='undefined')module.exports=api;root.AutoSession=api;
})(globalThis);
