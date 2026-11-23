(function(root){
  'use strict';
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
  const active=new Set(['SUBMITTING','PENDING','PARTIALLY_FILLED','UNKNOWN']);
  const terminal=new Set(['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']);
  const identity=value=>JSON.stringify([value?.tabId,value?.documentId,value?.collectorCommandId,value?.roundKey,value?.sourceUrl,value?.contractFingerprint]);
  const capacity=s=>JSON.stringify([s?.position,s?.orders,S.fingerprint(s?.orderSizing)],
    (key,value)=>key==='observedAt'?undefined:value);
  function reviewFingerprint(r){
    return JSON.stringify([identity(r?.binding),r?.action,r?.side,r?.quantity,r?.limitCents,r?.feesCents,r?.timeInForce,r?.expiration,r?.orderId]);
  }
  function create({adapter,now=Date.now}){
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
    function validate(p,s){
      if(!s?.binding||!p||p.sourceUrl!==s.binding.sourceUrl||p.roundKey!==s.binding.roundKey
        ||p.tabId!==s.binding.tabId||p.collectorCommandId!==s.binding.collectorCommandId
        ||p.contractFingerprint!==s.contractFingerprint)return 'contract_changed';
      if(!Number.isFinite(Date.parse(s.observedAt))||now()-Date.parse(s.observedAt)<0||now()-Date.parse(s.observedAt)>=5000)return 'account_observation_stale';
      if(s.orders?.state!=='known')return 'account_state_unknown';
      if(p.action==='CANCEL'){
        const items=s.orders.items?.filter(item=>item.id===p.orderId&&['PENDING','PARTIALLY_FILLED'].includes(item.status));
        return items?.length===1?null:'cancel_order_unavailable';
      }
      if(!['none','held'].includes(s.position?.state))return 'account_state_unknown';
      if(p.eligible!==true||!['BUY','BUY_MORE','CLOSE'].includes(p.action)||!['YES','NO'].includes(p.side))return 'proposal_unavailable';
      const quote=s.quotes?.[p.side],price=p.action==='CLOSE'?quote?.bid:quote?.ask;
      if(s.liveUsable!==true||(p.action==='CLOSE'?quote?.bidStatus??quote?.status:quote?.askStatus??quote?.status)!=='fresh'||!Number.isFinite(price)||price<0||price>100)return 'live_inputs_unavailable';
      if(p.action==='CLOSE'&&p.limits?.recommendedCents>price)return 'close_bid_unavailable';
      if(!Number.isFinite(Date.parse(p.expiresAt))||now()>=Date.parse(p.expiresAt))return 'proposal_expired';
      if(!Number.isInteger(p.limits?.recommendedCents)||p.limits.recommendedCents<1||p.limits.recommendedCents>99)return 'invalid_limit';
      if(s.orders.submissionPendingQuantity>0)return 'submission_pending';
      if(p.action==='CLOSE'){
        const available=Number.isInteger(s.position.availableCloseQuantity)?Math.min(s.position.availableCloseQuantity,s.position.quantity-s.orders.pendingCloseQuantity):null;
        if(s.position.state!=='held'||s.position.side!==p.side||!Number.isSafeInteger(available)||available<1||p.quantity!==available)return 'close_quantity_changed';
      }else{
        const sizingError=S.validateProposal(p,s.orderSizing);if(sizingError)return sizingError;
        if(s.position.state==='held'&&s.position.side!==p.side)return 'opposite_position_held';
        if(s.orders.pendingEntryQuantity>0||s.orders.pendingCloseQuantity>0)return 'order_pending';
        const exposure=S.entryExposureProblem(s.orders,p.side,p.roundKey);if(exposure)return exposure;
      }
      return null;
    }
    async function prepare(p,tabId){
      const cancelPending=p?.action==='CANCEL'&&['PENDING','PARTIALLY_FILLED'].includes(state.kind)
        &&intent?.action!=='CANCEL'&&p.orderId===state.result?.id&&identity(p)===identity(state.review?.binding);
      if(active.has(state.kind)&&!cancelPending||state.kind==='PREPARING'||suspended)return status();
      const token=++generation;
      const before=adapter.readAccount(tabId),error=validate(p,before);
      if(error){if(!cancelPending)abandonReview(error);return status();}
      if(cancelPending)suspended={state,intent,baseline,reviewCapacity};
      intent=JSON.parse(JSON.stringify(p));
      baseline=(before.orders.items||[]).map(item=>item.id).filter(Boolean);
      state={kind:'PREPARING',reason:null};
      const canContinue=()=>token===generation&&validate(intent,adapter.readAccount(tabId))===null;
      try{
        const review=p.action==='CANCEL'?await adapter.prepareCancel(p.orderId,tabId,canContinue):await adapter.prepare(p,tabId,canContinue);
        if(token!==generation)return status();
        const after=adapter.readAccount(tabId);
        const mismatch=validate(p,after)||S.reviewError(p,after.orderSizing,review)||!review?.verified||identity(review.binding)!==identity(before.binding)
          ||review.action!==p.action||p.action!=='CANCEL'&&(review.side!==p.side||review.quantity!==p.quantity||review.limitCents!==p.limits.recommendedCents
            ||!Number.isFinite(review.feesCents)||review.feesCents<0||review.timeInForce!=='Good till date')
          ||p.action==='CANCEL'&&review.orderId!==p.orderId;
        if(mismatch){abandonReview(typeof mismatch==='string'?mismatch:review?.reason||'review_not_verified');return status();}
        reviewCapacity=capacity(after);
        const frozen=JSON.parse(JSON.stringify({...review,sizing:intent.sizing||null,id:`${now()}-${++serial}`,fingerprint:reviewFingerprint(review),preparedAt:new Date(now()).toISOString()}));
        state={kind:'REVIEW_READY',reason:null,review:frozen};
      }catch{if(token===generation)abandonReview('preparation_failed');}
      return status();
    }
    async function prepareCancel(orderId,tabId){
      const s=adapter.readAccount(tabId),item=s.orders?.items?.find(item=>item.id===orderId);
      return prepare({action:'CANCEL',orderId,side:item?.side,quantity:item?.remainingQuantity,...s.binding},tabId);
    }
    async function submit(reviewId,tabId){
      if(state.kind!=='REVIEW_READY'||state.review.id!==reviewId||submitted.has(reviewId))return status();
      const review=state.review,s=adapter.readAccount(tabId),current=adapter.readReview(tabId,intent.action);
      const error=validate(intent,s)||S.reviewError(intent,s.orderSizing,current);
      if(error||identity(s.binding)!==identity(review.binding)||!current?.verified||reviewFingerprint(current)!==review.fingerprint||capacity(s)!==reviewCapacity){
        abandonReview(error||'review_changed');return status();
      }
      submitted.add(reviewId);suspended=null;state={kind:'SUBMITTING',reason:null,review};
      try{
        const result=await adapter.submit(review,tabId);
        state={kind:result?.clicked===true?'UNKNOWN':'PAUSED',reason:result?.clicked===true?'submission_unconfirmed':result?.reason||'submission_not_started',review};
      }catch{state={kind:'UNKNOWN',reason:'submission_response_lost',review};}
      return reconcile(tabId);
    }
    function reconcile(tabId){
      const snapshot=adapter.readAccount(tabId);
      if(state.kind==='REVIEW_READY'){
        const actual=adapter.readReview(tabId,intent.action),reason=validate(intent,snapshot);
        if(reason||identity(snapshot.binding)!==identity(state.review.binding)||!actual?.verified||reviewFingerprint(actual)!==state.review.fingerprint||capacity(snapshot)!==reviewCapacity){
          abandonReview(reason||'review_changed');
        }
      }
      if(active.has(state.kind)&&state.review&&snapshot.binding?.roundKey===state.review.binding.roundKey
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
  const api={create,reviewFingerprint};if(typeof module!=='undefined')module.exports=api;root.OrderController=api;
})(globalThis);
