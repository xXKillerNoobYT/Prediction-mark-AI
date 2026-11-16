(function(root){
  'use strict';
  const clone=value=>JSON.parse(JSON.stringify(value));
  const reasonCode=value=>typeof value==='string'&&/^[a-z_]{1,80}$/.test(value)?value:'live_inputs_unavailable';
  const positive=value=>Number.isSafeInteger(value)&&value>0;
  const kinds=new Set(['IDLE','PAUSED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']);
  const counts=['submissionPendingQuantity','pendingEntryQuantity','filledEntryQuantity','pendingCloseQuantity','filledCloseQuantity'];
  const binding=value=>JSON.stringify(['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].map(key=>value?.[key]));
  const decision=p=>JSON.stringify([p?.id,p?.action,p?.side,p?.roundKey,p?.sourceUrl,p?.tabId,p?.collectorCommandId,p?.contractFingerprint,
    p?.inputFingerprint,p?.inputAsOf,p?.expiresAt,p?.quantity,p?.limits?.recommendedCents,p?.probability,p?.strength,p?.sizing?.settingsFingerprint]);
  const reviewKey=r=>JSON.stringify([r?.id,r?.verified,binding(r?.binding),r?.action,r?.side,r?.quantity,r?.limitCents,r?.feesCents,r?.timeInForce,r?.expiration]);
  function validLimits(v){
    return v&&Object.keys(v).sort().join(',')==='maxContracts,maxOrders,maxSpendCents,minRating,roundLimit,runningCostCentsPerOrder'
      &&['maxSpendCents','maxContracts','maxOrders'].every(key=>positive(v[key]))
      &&Number.isSafeInteger(v.roundLimit)&&v.roundLimit>=0
      &&Number.isInteger(v.minRating)&&v.minRating>=1&&v.minRating<=10
      &&Number.isFinite(v.runningCostCentsPerOrder)&&v.runningCostCentsPerOrder>=0;
  }
  function create({read,request,reportIssue=()=>{},onComplete=()=>{},now=Date.now}){
    let state='disarmed',reason='not_armed',limits=null,generation=0,busy=null,lastContext=null,session=null,lastClock=null,pending=null;
    let progress={spentCents:0,reservedCents:0,contracts:0,submittedOrders:0,elapsedRounds:0};
    const consumed=new Set();
    function privateProblem(c,{review=false,pendingReceipt=false}={}){
      const reply=c?.privateReply,s=reply?.snapshot,at=Date.parse(s?.observedAt);
      if(!Number.isFinite(at)||now()<at||now()-at>=5000)return 'private_data_stale';
      if(!s?.binding||s.binding.roundKey!==c.roundKey||!s.binding.documentId||!s.binding.contractFingerprint)return 'private_identity_unverified';
      if(!['none','held'].includes(s.position?.state)||s.orders?.state!=='known'
        ||counts.some(key=>!Number.isSafeInteger(s.orders[key])||s.orders[key]<0))return 'private_state_unknown';
      if(s.position.state==='held'&&(!positive(s.position.quantity)||!['YES','NO'].includes(s.position.side)))return 'private_state_unknown';
      if(!pendingReceipt&&(s.orders.submissionPendingQuantity||s.orders.pendingEntryQuantity||s.orders.pendingCloseQuantity))return 'order_pending';
      if(reply.order?.kind==='UNKNOWN'||reply.order?.kind==='SUBMITTING')return 'execution_uncertain';
      if(review?reply.order?.kind!=='REVIEW_READY':!kinds.has(reply.order?.kind)&&!(pendingReceipt&&['PENDING','PARTIALLY_FILLED'].includes(reply.order?.kind)))return 'order_not_idle';
      if(reply.order?.reason==='manual_edit'||reply.status?.reason==='manual_edit')return 'manual_edit';
      return null;
    }
    function problem(c,options={}){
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
      session.lastRoundEnd=Date.parse(c.roundEnd);
      return null;
    }
    function status(context){
      if(context)lastContext=context;
      return {state,reason,canArm:!busy&&!['armed','submitting'].includes(state)&&!problem(lastContext),
        limits:limits?clone(limits):null,progress:{...progress}};
    }
    function stop(next,why){
      const active=state==='armed'||state==='submitting',code=reasonCode(why);
      generation++;state=next;reason=code;
      if(active)Promise.resolve().then(()=>request('PAUSE',undefined,{reason:code})).catch(()=>{});
      if(active&&next==='completed')Promise.resolve().then(()=>onComplete()).catch(()=>{});
      return status();
    }
    function disarm(why='user_disarmed'){return stop('disarmed',why);}
    async function arm(value){
      if(busy||state==='armed'||state==='submitting')return status();
      if(!validLimits(value)){reason='limits_required';return status();}
      const requested=clone(value);
      const token=++generation;let c;
      try{c=clone(await read());}catch{if(token===generation){state='paused';reason='context_unavailable';}return status();}
      if(token!==generation)return status();lastContext=c;
      const failure=problem(c);if(failure){state='paused';reason=failure;return status();}
      if(requested.roundLimit>0&&c.elapsedRounds>requested.roundLimit){state='completed';reason='round_limit_reached';return status();}
      limits=requested;consumed.clear();lastClock=now();pending=null;
      const localDeadline=limits.roundLimit===0?Infinity:Date.parse(c.roundEnd)+(limits.roundLimit-c.elapsedRounds)*900000;
      session={id:c.sessionId,sizing:c.sizingFingerprint,providerDeadline:c.sessionDeadline,providerRoundLimit:c.roundLimit,lastRoundEnd:Date.parse(c.roundEnd),
        deadline:Math.min(localDeadline,c.sessionDeadline===null?Infinity:Date.parse(c.sessionDeadline))};
      progress={spentCents:0,reservedCents:0,contracts:0,submittedOrders:0,elapsedRounds:c.elapsedRounds};
      state='armed';reason=null;return status();
    }
    function eligible(p,c){
      const s=c.privateReply.snapshot;
      if(p?.eligible!==true||!['BUY','BUY_MORE','CLOSE'].includes(p.action)||!['YES','NO'].includes(p.side)
        ||typeof p.id!=='string'||!p.id||consumed.has(p.id)||!positive(p.quantity)
        ||!Number.isInteger(p.limits?.recommendedCents)||p.limits.recommendedCents<1||p.limits.recommendedCents>99
        ||!Number.isInteger(p.strength)||p.strength<limits.minRating||p.strength>10
        ||!Number.isFinite(p.scenarioEdgeCents)||p.scenarioEdgeCents<=0||!Number.isFinite(p.probability)||p.probability<0||p.probability>1
        ||!Number.isFinite(Date.parse(p.expiresAt))||now()>=Date.parse(p.expiresAt)||p.roundKey!==c.roundKey)return false;
      if(['tabId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].some(key=>p[key]!==s.binding[key]))return false;
      if(p.action==='CLOSE')return s.position.state==='held'&&s.position.side===p.side&&positive(s.position.availableCloseQuantity)
        &&p.quantity<=s.position.availableCloseQuantity&&p.quantity<=s.position.quantity;
      return s.position.state==='none'&&p.action==='BUY'||s.position.state==='held'&&s.position.side===p.side&&p.action==='BUY_MORE';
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
    function reconcilePending(c){
      const order=c?.privateReply?.order,identity= c?.privateReply?.snapshot?.binding;
      if(c?.roundKey!==pending.roundKey||binding(identity)!==pending.binding||now()>=pending.deadline
        ||!receiptMatches(order,pending)||!['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(order?.kind)){
        uncertain(pending.roundKey);return stop('paused','execution_uncertain');
      }
      const failure=armedProblem(c,{pendingReceipt:true});if(failure){
        if(failure==='execution_uncertain')uncertain(pending.roundKey);return stop('paused',failure);
      }
      if(['PENDING','PARTIALLY_FILLED'].includes(order.kind)){reason='order_pending';return status();}
      pending=null;
      if(order.kind!=='FILLED')return stop('paused','order_'+order.kind.toLowerCase());
      if(progress.submittedOrders>=limits.maxOrders||progress.contracts>=limits.maxContracts||progress.spentCents>=limits.maxSpendCents)
        return stop('completed','session_limit_reached');
      reason=null;return status();
    }
    async function run(){
      if(state!=='armed')return status();const token=generation;let c,submitted=false;
      try{
        c=clone(await read());if(token!==generation)return status();lastContext=c;
        const cutoff=session.lastRoundEnd,recoveryDeadline=Date.parse(c.recoveryDeadline);
        if(!pending&&c.boundaryGrace===true&&c.sessionId===session.id&&c.sizingFingerprint===session.sizing
          &&Number.isFinite(cutoff)&&recoveryDeadline===cutoff+120000&&now()>=cutoff&&now()<recoveryDeadline&&now()<session.deadline){
          reason='rollover_wait';return status();
        }
        if(pending)return reconcilePending(c);
        const failure=armedProblem(c);if(failure)return stop('paused',failure);
        if(progress.submittedOrders>=limits.maxOrders||progress.contracts>=limits.maxContracts||progress.spentCents>=limits.maxSpendCents)
          return stop('completed','session_limit_reached');
        const proposals=Array.isArray(c.proposals)?c.proposals:[];
        const p=proposals.filter(p=>eligible(p,c)).sort((a,b)=>b.scenarioEdgeCents*b.quantity-a.scenarioEdgeCents*a.quantity)[0];
        if(!p){reason='no_eligible_opportunity';return status();}
        if(progress.contracts+p.quantity>limits.maxContracts)return stop('completed','contract_limit_reached');
        const frozen=clone(p),original=decision(p),prepared=await request('PREPARE',frozen,{});
        if(token!==generation)return status();
        if(prepared?.order?.kind!=='REVIEW_READY'||reviewProblem(prepared.order.review,frozen,c))return stop('paused','review_unverified');
        const r=clone(prepared.order.review),reviewIdentity=reviewKey(r);
        const fresh=clone(await read());if(token!==generation)return status();lastContext=fresh;
        const changed=armedProblem(fresh,{review:true});if(changed)return stop('paused',changed);
        if(fresh.roundKey!==c.roundKey||binding(fresh.privateReply.snapshot.binding)!==binding(c.privateReply.snapshot.binding))return stop('paused','contract_changed');
        const current=Array.isArray(fresh.proposals)?fresh.proposals.find(q=>q.id===frozen.id):null;
        if(!eligible(current,fresh)||decision(current)!==original)return stop('paused','proposal_changed');
        if(fresh.privateReply.order?.kind!=='REVIEW_READY'||reviewKey(fresh.privateReply.order.review)!==reviewIdentity
          ||reviewProblem(fresh.privateReply.order.review,frozen,fresh))return stop('paused','review_changed');
        const gross=frozen.quantity*r.limitCents,expense=r.feesCents+limits.runningCostCentsPerOrder;
        if(!Number.isSafeInteger(gross))return stop('paused','review_total_unverified');
        const marginal=frozen.action==='CLOSE'?gross-frozen.quantity*frozen.probability*100-expense
          :frozen.quantity*frozen.probability*100-gross-expense;
        const reserved=Math.ceil((frozen.action==='CLOSE'?0:gross)+expense);
        if(!Number.isFinite(marginal)||marginal<=0)return stop('paused','reviewed_edge_not_positive');
        if(!Number.isSafeInteger(reserved)||reserved<0||progress.spentCents+reserved>limits.maxSpendCents)return stop('completed','spending_limit_reached');
        consumed.add(frozen.id);progress.reservedCents=reserved;progress.contracts+=frozen.quantity;progress.submittedOrders++;
        state='submitting';reason=null;submitted=true;
        const result=await request('COMMIT',frozen,{reviewId:r.id});
        progress.spentCents+=reserved;progress.reservedCents=0;
        const kind=result?.order?.kind;
        if(!['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED','PENDING','PARTIALLY_FILLED','PAUSED'].includes(kind)){
          uncertain(c.roundKey);if(token===generation)stop('paused','execution_uncertain');return status();
        }
        if(token!==generation)return status();
        if(['PENDING','PARTIALLY_FILLED'].includes(kind)){
          const expected={roundKey:c.roundKey,binding:binding(c.privateReply.snapshot.binding),side:frozen.side,
            action:frozen.action==='CLOSE'?'CLOSE':'BUY',quantity:frozen.quantity,limitCents:r.limitCents,
            deadline:Math.min(Date.parse(c.roundEnd),now()+120000)};
          if(!receiptMatches(result.order,expected)){uncertain(c.roundKey);return stop('paused','execution_uncertain');}
          pending={...expected,orderId:result.order.result.id};state='armed';reason='order_pending';return status();
        }
        if(kind!=='FILLED')return stop('paused',kind==='PAUSED'?'submission_not_confirmed':'order_'+kind.toLowerCase());
        if(progress.submittedOrders>=limits.maxOrders||progress.contracts>=limits.maxContracts||progress.spentCents>=limits.maxSpendCents)
          return stop('completed','session_limit_reached');
        state='armed';reason=null;return status();
      }catch{
        if(submitted){progress.spentCents+=progress.reservedCents;progress.reservedCents=0;uncertain(c?.roundKey);}
        if(token===generation)stop('paused',submitted?'execution_uncertain':'context_unavailable');
        return status();
      }
    }
    function tick(){if(busy)return busy;busy=run().finally(()=>{busy=null;});return busy;}
    return {arm,disarm,tick,status};
  }
  const api={create,validLimits};if(typeof module!=='undefined')module.exports=api;root.AutoSession=api;
})(globalThis);
