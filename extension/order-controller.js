(function(root){
  'use strict';
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
  const A=typeof module!=='undefined'?require('./auto-policy.js'):root.AutoPolicy;
  const active=new Set(['SUBMITTING','PENDING','PARTIALLY_FILLED','UNKNOWN']);
  const terminal=new Set(['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']);
  const unresolvedAppEntry=new Set(['RESERVED','DISPATCHED','UNKNOWN']);
  const identity=value=>JSON.stringify([value?.tabId,value?.documentId,value?.collectorCommandId,value?.roundKey,value?.sourceUrl,value?.contractFingerprint]);
  const capacity=s=>JSON.stringify([s?.position,s?.orders,S.fingerprint(s?.orderSizing)],
    (key,value)=>key==='observedAt'?undefined:value);
  function reviewFingerprint(r){
    return JSON.stringify([identity(r?.binding),r?.action,r?.side,r?.quantity,r?.limitCents,r?.feesCents,r?.timeInForce,r?.expiration,r?.orderId]);
  }
  function ownedReviewTarget(book,review){
    return typeof review?.id==='string'?book?.readTargets?.find(target=>target.reviewId===review.id
      &&target.reviewFingerprint===review.fingerprint&&target.roundKey===review.binding?.roundKey):null;
  }
  function reviewedEntryProblem(proposal,review){
    if(proposal?.action!=='BUY'||proposal.eligibilityScope!=='app-owned-entry')return null;
    const reserve=proposal.exitFeeReserveCents;
    if(typeof A?.marginalValue!=='function'||typeof A?.planningExitFeeCents!=='function'
      ||!Number.isFinite(proposal.probability)||!Number.isFinite(reserve)||A.planningExitFeeCents(reserve)!==reserve)return 'reviewed_edge_unverified';
    const value=A.marginalValue({action:'BUY',quantity:review?.quantity,priceCents:review?.limitCents,probability:proposal.probability,
      probabilityRatio:proposal.probabilityRatio,feesCents:review?.feesCents,reserveCents:reserve});
    return !Number.isFinite(value)?'reviewed_edge_unverified':value>0?null:'reviewed_edge_not_positive';
  }
  function earlierAppAttempt(book,attempt,now){
    if(attempt?.historical===true){
      // Only the worker's historical projection can separate an unresolved
      // earlier attempt from this cycle. Its reservation remains in the ledger.
      const run=book?.activeRun,proof=book?.autoEntry,current=book?.currentRound?.roundKey;
      const armed=run?.mode==='auto'&&proof?.mode==='auto'&&proof.runId===run.runId
        &&Number.isInteger(proof.minRating)&&proof.minRating>=1&&proof.minRating<=10;
      return (armed||run?.mode==='manual'&&proof==null)&&run.closedAt===null
        &&book.historicalAccounting===true&&unresolvedAppEntry.has(attempt.state)
        &&[run.runId,current,attempt.roundKey].every(key=>typeof key==='string'&&key.trim().length>0)
        &&attempt.roundKey!==current;
    }
    return book?.priorMarketSubmissionHeld===true&&unresolvedAppEntry.has(attempt?.state)
      &&attempt.roundKey!==book.currentRound?.roundKey&&typeof attempt.sourceUrl==='string'
      &&typeof attempt.contractFingerprint==='string'&&typeof attempt.reviewFingerprint==='string'
      &&book.priorOrderMarkets?.some(market=>market.roundKey===attempt.roundKey&&Date.parse(market.end)<=now);
  }
  function appEntryProblem(book,s,p,now,permit=null){
    if(book?.schema!=='app-owned-entry/v1'||book.scope!=='app-owned-entry'||book.authority!=='projection-only'
      ||!Number.isSafeInteger(book.revision)||typeof book.ledgerId!=='string'||!book.ledgerId
      ||!Number.isFinite(book.validatedAt)||now<book.validatedAt||now-book.validatedAt>=5000)return 'own_ledger_unavailable';
    if(book.currentRound?.roundKey!==s.binding?.roundKey||book.currentRound?.contractFingerprint!==s.contractFingerprint)return 'own_contract_conflict';
    const run=book.activeRun,orders=book.currentRound.ownOrders;
    if(!run||run.closedAt!==null||run.quantitySettingsFingerprint!==S.fingerprint(s.orderSizing))return 'own_run_unavailable';
    const permitted=permit?.scope==='app-owned-entry'&&permit.ledgerId===book.ledgerId&&permit.revision===book.revision
      &&typeof permit.attemptId==='string'&&typeof permit.submitRequestId==='string'&&identity(permit.binding)===identity(s.binding)
      &&Number.isFinite(permit.issuedAt)&&permit.issuedAt<=now&&Number.isFinite(permit.expiresAt)&&now<permit.expiresAt;
    if(permit!==null&&!permitted)return 'own_permit_unverified';
    if(permitted){
      if(book.reason!=='own_submission_unresolved'||orders?.submissionPendingQuantity!==p.quantity
        ||book.priorOwnedRounds?.some(a=>unresolvedAppEntry.has(a.state)&&!earlierAppAttempt(book,a,now)))return 'own_submission_unresolved';
    }else if(book.state!=='ready'||book.reason||book.currentRound.initialBuyBlockedReason)return book.reason||book.currentRound.initialBuyBlockedReason||'own_ledger_unavailable';
    if(!orders||!['submissionPendingQuantity','pendingEntryQuantity','filledEntryQuantity','pendingCloseQuantity','filledCloseQuantity'].every(key=>Number.isSafeInteger(orders[key])&&orders[key]>=0))return 'own_ledger_unavailable';
    if(!permitted&&orders.submissionPendingQuantity)return 'own_submission_unresolved';
    if(!permitted&&(orders.state!=='known'||book.currentRound.ownPosition?.state!=='none'))return 'own_cycle_entry_consumed';
    if(orders.pendingEntryQuantity||orders.pendingCloseQuantity||orders.filledEntryQuantity)return 'own_cycle_entry_consumed';
    if(!Number.isSafeInteger(run.maxContractsPerCycle)||p.quantity>run.maxContractsPerCycle||p.limits?.recommendedCents>run.maxPriceCents)return 'entry_limit_reached';
    if(!permitted&&(!Number.isSafeInteger(book.budget?.availableDeclaredCents)||p.quantity*p.limits.recommendedCents>book.budget.availableDeclaredCents))return 'declared_cap_exceeded';
    if(!permitted&&!A.matchesEntryHistory(p,book))return 'entry_history_changed';
    return null;
  }
  function create({adapter,now=Date.now,readExecutionBook=()=>null}){
    let state={kind:'IDLE',reason:null},generation=0,serial=0,intent=null,baseline=[],reviewCapacity=null,suspended=null;
    const submitted=new Set();
    const status=()=>JSON.parse(JSON.stringify(state));
    function abandonReview(reason){
      if(suspended){
        ({state,intent,baseline,reviewCapacity}=suspended);suspended=null;
        state={...state,reason,paused:true};
      }else {state={kind:'PAUSED',reason};intent=null;}
    }
    function pause(reason='user_pause'){
      generation++;
      if(active.has(state.kind))state={...state,reason,paused:true};
      else abandonReview(reason);
      return status();
    }
    function validate(p,s,permit=null){
      if(!s?.binding||!p||p.sourceUrl!==s.binding.sourceUrl||p.roundKey!==s.binding.roundKey
        ||p.tabId!==s.binding.tabId||p.collectorCommandId!==s.binding.collectorCommandId
        ||p.contractFingerprint!==s.contractFingerprint)return 'contract_changed';
      if(!Number.isFinite(Date.parse(s.observedAt))||now()-Date.parse(s.observedAt)<0||now()-Date.parse(s.observedAt)>=5000)return 'account_observation_stale';
      if(p.action==='BUY'&&s.ticket?.reviewOnlyUnverified===true)return 'review_control_unavailable';
      const app=p.action==='BUY'&&p.eligibilityScope==='app-owned-entry';
      if(app){
        const problem=appEntryProblem(readExecutionBook(),s,p,now(),permit);if(problem)return problem;
        // The permit callback also runs while collecting a receipt. Seeing our
        // own fill after the click must not invalidate that observation.
        if(!permit&&S.currentEntrySeen(s))return 'current_entry_already_attempted';
      }
      if(!app&&s.orders?.state!=='known')return 'account_state_unknown';
      if(p.action==='CANCEL'){
        const items=s.orders.items?.filter(item=>item.id===p.orderId&&['PENDING','PARTIALLY_FILLED'].includes(item.status));
        return items?.length===1?null:'cancel_order_unavailable';
      }
      if(!app&&!['none','held'].includes(s.position?.state))return 'account_state_unknown';
      if(p.eligible!==true||!['BUY','BUY_MORE','CLOSE'].includes(p.action)||!['YES','NO'].includes(p.side))return 'proposal_unavailable';
      const quote=s.quotes?.[p.side],price=p.action==='CLOSE'?quote?.bid:quote?.ask;
      if(s.liveUsable!==true||(p.action==='CLOSE'?quote?.bidStatus??quote?.status:quote?.askStatus??quote?.status)!=='fresh'||!Number.isFinite(price)||price<0||price>100)return 'live_inputs_unavailable';
      if(p.action==='CLOSE'&&p.limits?.recommendedCents>price)return 'close_bid_unavailable';
      if(!Number.isFinite(Date.parse(p.expiresAt))||now()>=Date.parse(p.expiresAt))return 'proposal_expired';
      if(!Number.isInteger(p.limits?.recommendedCents)||p.limits.recommendedCents<1||p.limits.recommendedCents>99)return 'invalid_limit';
      if(!app&&s.orders.submissionPendingQuantity>0)return 'submission_pending';
      if(p.action==='CLOSE'){
        const available=Number.isInteger(s.position.availableCloseQuantity)?Math.min(s.position.availableCloseQuantity,s.position.quantity-s.orders.pendingCloseQuantity):null;
        if(s.position.state!=='held'||s.position.side!==p.side||!Number.isSafeInteger(available)||available<1||p.quantity!==available)return 'close_quantity_changed';
      }else{
        const sizingError=S.validateProposal(p,s.orderSizing);if(sizingError)return sizingError;
        if(app)return null;
        if(s.position.state==='held'&&s.position.side!==p.side)return 'opposite_position_held';
        if(s.orders.pendingEntryQuantity>0||s.orders.pendingCloseQuantity>0)return 'order_pending';
        const exposure=S.entryExposureProblem(s.orders,p.side,p.roundKey);if(exposure)return exposure;
      }
      return null;
    }
    async function prepare(p,tabId){
      const book=readExecutionBook(),target=ownedReviewTarget(book,state.review);
      const prior=target&&['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(target.state);
      const oldBinding=state.review?.binding;
      const historical=state.kind==='UNKNOWN'&&book?.priorOwnedRounds?.some(row=>earlierAppAttempt(book,row,now())
        &&row.roundKey===oldBinding?.roundKey&&row.sourceUrl===oldBinding.sourceUrl
        &&row.contractFingerprint===oldBinding.contractFingerprint&&row.reviewFingerprint===state.review.fingerprint
        &&(row.historical!==true||row.reviewId===state.review.id));
      const priorOwned=p?.action==='BUY'&&p.eligibilityScope==='app-owned-entry'&&book?.state==='ready'
        &&book.currentRound?.roundKey===p.roundKey&&state.review?.eligibilityScope==='app-owned-entry'
        &&oldBinding?.roundKey!==p.roundKey&&!suspended&&(prior||historical);
      const cancelPending=p?.action==='CANCEL'&&['PENDING','PARTIALLY_FILLED'].includes(state.kind)
        &&intent?.action!=='CANCEL'&&p.orderId===state.result?.id&&identity(p)===identity(state.review?.binding);
      if(active.has(state.kind)&&!cancelPending&&!priorOwned||state.kind==='PREPARING'||suspended)return status();
      const token=++generation;
      const before=adapter.readAccount(tabId),error=validate(p,before);
      if(error){if(!cancelPending&&!priorOwned)abandonReview(error);return status();}
      if(priorOwned){state={kind:'IDLE',reason:'previous_app_order_retained'};intent=null;}
      if(cancelPending)suspended={state,intent,baseline,reviewCapacity};
      intent=JSON.parse(JSON.stringify(p));
      baseline=(before.orders?.items||[]).map(item=>item.id).filter(Boolean);
      state={kind:'PREPARING',reason:null};
      const canContinue=()=>token===generation&&validate(intent,adapter.readAccount(tabId))===null;
      try{
        const review=p.action==='CANCEL'?await adapter.prepareCancel(p.orderId,tabId,canContinue):await adapter.prepare(p,tabId,canContinue);
        if(token!==generation)return status();
        const after=adapter.readAccount(tabId);
        const mismatch=validate(p,after)||!review?.verified||S.reviewError(p,after.orderSizing,review)||reviewedEntryProblem(p,review)||identity(review.binding)!==identity(before.binding)
          ||review.action!==p.action||p.action!=='CANCEL'&&(review.side!==p.side||review.quantity!==p.quantity||review.limitCents!==p.limits.recommendedCents
            ||!Number.isFinite(review.feesCents)||review.feesCents<0||review.timeInForce!=='Good till date')
          ||p.action==='CANCEL'&&review.orderId!==p.orderId;
        if(mismatch){abandonReview(typeof mismatch==='string'?mismatch:review?.reason||'review_not_verified');return status();}
        reviewCapacity=p.eligibilityScope==='app-owned-entry'?null:capacity(after);
        const frozen=JSON.parse(JSON.stringify({...review,...(intent.action==='BUY'&&typeof intent.id==='string'&&intent.id?{proposalId:intent.id}:{}),sizing:intent.sizing||null,eligibilityScope:intent.eligibilityScope||'verified-private-context',id:`${now()}-${++serial}`,fingerprint:reviewFingerprint(review),preparedAt:new Date(now()).toISOString()}));
        state={kind:'REVIEW_READY',reason:null,review:frozen};
      }catch{if(token===generation)abandonReview('preparation_failed');}
      return status();
    }
    async function prepareCancel(orderId,tabId){
      const s=adapter.readAccount(tabId),item=s.orders?.items?.find(item=>item.id===orderId);
      return prepare({action:'CANCEL',orderId,side:item?.side,quantity:item?.remainingQuantity,...s.binding},tabId);
    }
    async function submit(reviewId,tabId,permit=null,executionGeneration=null){
      if(state.kind!=='REVIEW_READY'||state.review.id!==reviewId||submitted.has(reviewId))return status();
      const review=state.review,s=adapter.readAccount(tabId),current=adapter.readReview(tabId,intent.action);
      const app=intent.eligibilityScope==='app-owned-entry',token=generation;
      const permitVerified=!app||permit?.reviewId===reviewId&&permit.reviewFingerprint===review.fingerprint
        &&['action','side','quantity','limitCents','feesCents'].every(key=>permit[key]===review[key])
        &&Number.isSafeInteger(executionGeneration)&&permit.binding?.generation===executionGeneration
        &&Number.isFinite(permit.issuedAt)&&permit.issuedAt<=now()&&permit.issuedAt<permit.expiresAt&&typeof adapter.submitOwned==='function';
      const error=validate(intent,s,permit)||S.reviewError(intent,s.orderSizing,current)||reviewedEntryProblem(intent,current)||!permitVerified&&'own_permit_unverified';
      const sameDocument=identity(s.binding)===identity(review.binding);
      // A new settlement invalidates the reviewed entry before any click. Keep
      // this out of post-click receipt collection, where a fill is expected.
      const changedReview=reviewFingerprint(current)!==review.fingerprint||app&&!A.matchesEntryHistory(intent,readExecutionBook());
      const entrySeen=app&&S.currentEntrySeen(s);
      if(error||!sameDocument||!current?.verified||changedReview||entrySeen||!app&&capacity(s)!==reviewCapacity){
        const observedAt=now(),preClickRefusal=app&&!error&&sameDocument&&current?.verified===true&&(changedReview||entrySeen)
          &&identity(current.binding)===identity(review.binding)
          &&observedAt>=permit.issuedAt&&observedAt<permit.expiresAt
          ?{attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId,generation:executionGeneration,observedAt}:null;
        abandonReview(error||(!changedReview&&entrySeen?'current_entry_already_attempted':'review_changed'));
        // Return proof only to the command that verified the refusal before a click.
        return preClickRefusal?{...status(),preClickRefusal}:status();
      }
      submitted.add(reviewId);suspended=null;state={kind:'SUBMITTING',reason:null,review};
      let receiptDiagnostic;
      try{
        const result=app?await adapter.submitOwned(review,tabId,permit,()=>token===generation&&validate(intent,adapter.readAccount(tabId),permit)===null):await adapter.submit(review,tabId);
        state={kind:result?.clicked===true?'UNKNOWN':'PAUSED',reason:result?.clicked===true?'submission_unconfirmed':result?.reason||'submission_not_started',review};
        if(app&&result){
          const {receiptDiagnostic:diagnostic,...nativeOutcome}=result;
          state.nativeOutcome=nativeOutcome;receiptDiagnostic=diagnostic;
        }
      }catch{state={kind:'UNKNOWN',reason:'submission_response_lost',review};}
      const result=reconcile(tabId);
      return receiptDiagnostic&&token===generation?{...result,receiptDiagnostic}:result;
    }
    function reconcile(tabId){
      const snapshot=adapter.readAccount(tabId);
      if(intent?.eligibilityScope==='app-owned-entry'&&state.review){
        const book=readExecutionBook(),target=ownedReviewTarget(book,state.review);
        if(book?.scope==='app-owned-entry'&&Number.isFinite(book.validatedAt)&&now()>=book.validatedAt&&now()-book.validatedAt<5000
          &&target?.lastReceipt&&['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(target.state))
          state={...state,kind:target.state,reason:null,result:{id:target.brokerOrderId,action:'BUY',side:target.side,quantity:target.quantity,limitCents:target.limitCents,
            status:target.state,filledQuantity:target.lastReceipt.filledQuantity,remainingQuantity:target.lastReceipt.remainingQuantity},scope:'app-owned-entry'};
      }
      if(state.kind==='REVIEW_READY'){
        const actual=adapter.readReview(tabId,intent.action),reason=validate(intent,snapshot)||reviewedEntryProblem(intent,actual);
        if(reason||identity(snapshot.binding)!==identity(state.review.binding)||!actual?.verified||reviewFingerprint(actual)!==state.review.fingerprint||intent.eligibilityScope!=='app-owned-entry'&&capacity(snapshot)!==reviewCapacity){
          abandonReview(reason||'review_changed');
        }
      }
      if(intent?.eligibilityScope!=='app-owned-entry'&&active.has(state.kind)&&state.review&&snapshot.binding?.roundKey===state.review.binding.roundKey
        &&snapshot.binding?.sourceUrl===state.review.binding.sourceUrl&&snapshot.contractFingerprint===state.review.binding.contractFingerprint
        &&snapshot.orders?.state==='known'){
        const items=(snapshot.orders.items||[]).filter(item=>intent.action==='CANCEL'?item.id===intent.orderId
          :item.id&&!baseline.includes(item.id)&&item.side===intent.side&&item.action===(intent.action==='CLOSE'?'CLOSE':'BUY')
            &&item.quantity===intent.quantity&&item.limitCents===intent.limits.recommendedCents);
        if(items.length===1){
          const item=items[0];
          state={...state,kind:terminal.has(item.status)||['PENDING','PARTIALLY_FILLED'].includes(item.status)?item.status:'UNKNOWN',
            reason:item.status==='SUBMITTING'?'submission_unconfirmed':null,result:item};
        }
      }
      return {...status(),snapshot};
    }
    return {prepare,prepareCancel,submit,reconcile,pause,status};
  }
  const api={create,reviewFingerprint,appEntryProblem};if(typeof module!=='undefined')module.exports=api;root.OrderController=api;
})(globalThis);
