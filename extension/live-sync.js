(function(root){
  'use strict';
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
  const key=b=>JSON.stringify([b?.tabId,b?.documentId,b?.collectorCommandId,b?.roundKey,b?.sourceUrl,b?.side,b?.mode,b?.mappingId,b?.threshold]);
  function create({read,write,now=Date.now}) {
    let enabled=false,generation=0,state={kind:'OFF',reason:'disabled'},binding=null,lastAsOf=-Infinity,lastWrite=null,lastProposal=null,riskLimit=null,deadlineTimer=null,sizingFingerprint=null;
    function pause(reason){generation++;if(deadlineTimer!==null)clearTimeout(deadlineTimer);deadlineTimer=null;state={kind:enabled?'PAUSED':'OFF',reason};return status();}
    function status(){return {...state,generation};}
    function setEnabled(value){enabled=value===true;if(!enabled){binding=null;lastWrite=null;lastProposal=null;pause('disabled');}return status();}
    function validate(p,s,initial=false) {
      if(p?.initialBuyQuoteProof||p?.reviewOnlyId)return 'native_entry_quote_unverified';
      if(p?.sessionDeadline&&now()>=Date.parse(p.sessionDeadline))return 'analysis_session_complete';
      const currentQuoteAt=s?.currentQuoteObservedAt!==undefined?s.currentQuoteObservedAt:p?.currentQuoteObservedAt;
      if(currentQuoteAt!==undefined&&(!Number.isFinite(Date.parse(currentQuoteAt))
        ||now()-Date.parse(currentQuoteAt)<0||now()-Date.parse(currentQuoteAt)>=5000))return 'current_quote_stale';
      if(!p||p.eligible!==true||!['BUY','CLOSE'].includes(p.mode)||!Number.isInteger(p.threshold)||p.threshold<1||p.threshold>10
        ||p.threshold!==s?.threshold||p.mode==='BUY'&&(!Number.isInteger(p.strength)||p.strength<p.threshold||p.strength>10)||p.quoteKind!=='observed')return 'proposal_unavailable';
      if(S.validateProposal(p,s?.orderSizing))return 'sizing_settings_changed';
      if(!Number.isSafeInteger(p.quantity)||p.quantity<1||!p.limits||!Object.values(p.limits).every(value=>Number.isInteger(value)&&value>=1&&value<=99)
        ||p.limits.minimumCents>p.limits.recommendedCents||p.limits.recommendedCents>p.limits.maximumCents)return 'quantity_or_limit_unavailable';
      if(![p.inputAsOf,p.expiresAt,p.quoteObservedAt].every(value=>Number.isFinite(Date.parse(value)))
        ||Date.parse(p.inputAsOf)>now()||now()>=Date.parse(p.expiresAt)||Date.parse(p.expiresAt)>Date.parse(p.quoteObservedAt)+30000
        ||now()-Date.parse(p.quoteObservedAt)>=30000||Date.parse(p.quoteObservedAt)>now())return 'proposal_stale';
      if(!s?.ticket?.verified)return s?.ticket?.reason||'mapping_unavailable';
      if(s.ticket.stage!=='ENTRY')return 'review_or_submission_boundary';
      if(s.binding.roundKey!==p.roundKey||s.binding.sourceUrl!==p.sourceUrl||s.binding.side!==p.side||s.binding.mode!==p.mode
        ||s.binding.tabId!==p.tabId||s.binding.collectorCommandId!==p.collectorCommandId)return 'binding_changed';
      if(p.contractFingerprint? s.contractFingerprint!==p.contractFingerprint:typeof p.inputFingerprint!=='string'||s.inputFingerprint!==p.inputFingerprint)return 'market_inputs_changed';
      if(s.orders?.state!=='known'||!['submissionPendingQuantity','pendingEntryQuantity','filledEntryQuantity','pendingCloseQuantity','filledCloseQuantity']
        .every(field=>Number.isSafeInteger(s.orders[field])&&s.orders[field]>=0))return 'order_state_unknown';
      if(s.orders.submissionPendingQuantity>0)return 'order_submission_pending';
      if(!Number.isFinite(Date.parse(s.observedAt))||now()-Date.parse(s.observedAt)<0||now()-Date.parse(s.observedAt)>=5000)return 'private_snapshot_stale';
      const q=s.ticket.quantity;
      if(q!==p.quantity&&!(initial&&(q===null||q===0)))return 'user_quantity_exceeds_or_changes_cap';
      if(p.mode==='BUY') {
        if(!['none','held'].includes(s.position?.state)||s.position.state==='held'&&s.position.side!==p.side)return 'matching_position_required';
        if(s.orders.pendingEntryQuantity>0||s.orders.pendingCloseQuantity>0)return 'order_pending';
      }else {
        if(s.position?.state!=='held'||s.position.side!==p.side)return 'matching_position_required';
        const available=Math.min(s.position.availableCloseQuantity,s.position.quantity-s.orders.pendingCloseQuantity);
        if(!Number.isInteger(available)||available<p.quantity)return 'close_quantity_unavailable';
      }
      return null;
    }
    function apply(proposal,explicit,requestExpiresAt=Infinity) {
      if(!(now()<requestExpiresAt))return pause('request_expired');
      if(!enabled)return status();
      if(!explicit&&!['ARMED','SYNCING'].includes(state.kind))return status();
      const s=read();
      if(!explicit&&sizingFingerprint!==S.fingerprint(s?.orderSizing))return pause('sizing_settings_changed');
      if(!explicit&&(!s?.ticket?.verified||s.ticket.stage!=='ENTRY'||key(binding)!==key(s.binding)))return pause('form_or_binding_changed');
      if(!explicit&&lastWrite!==null&&lastWrite!==JSON.stringify([s.ticket.quantity,s.ticket.limitCents]))return pause('form_edited');
      if(!explicit&&proposal&&(binding.side!==proposal.side||binding.mode!==proposal.mode||binding.roundKey!==proposal.roundKey
        ||binding.collectorCommandId!==proposal.collectorCommandId||binding.tabId!==proposal.tabId))return pause('binding_changed');
      const reason=validate(proposal,s,explicit);
      if(reason){
        if(!explicit&&['proposal_unavailable','proposal_stale','current_quote_stale','market_inputs_changed'].includes(reason)){
          lastProposal=proposal;state={kind:'ARMED',reason};return status();
        }
        return pause(reason);
      }
      if(explicit){
        sizingFingerprint=S.fingerprint(s.orderSizing);
        generation++;binding={...s.binding};lastAsOf=-Infinity;lastWrite=null;riskLimit=proposal.mode==='BUY'?proposal.limits.maximumCents:proposal.limits.minimumCents;state={kind:'ARMED',reason:null};
        if(deadlineTimer!==null)clearTimeout(deadlineTimer);
        const deadline=Date.parse(proposal.sessionDeadline);
        if(Number.isFinite(deadline)){deadlineTimer=setTimeout(()=>pause('analysis_session_complete'),Math.max(0,deadline-now()));deadlineTimer.unref?.();}
      }
      if(key(binding)!==key(s.binding))return pause('binding_changed');
      if(proposal.mode==='BUY'&&proposal.limits.recommendedCents>riskLimit||proposal.mode==='CLOSE'&&proposal.limits.recommendedCents<riskLimit){state={kind:'ARMED',reason:'original_user_price_bound'};return status();}
      const asOf=Date.parse(proposal.inputAsOf);
      if(asOf<lastAsOf)return pause('older_proposal');
      const expected=JSON.stringify([proposal.quantity,proposal.limits.recommendedCents]);
      if(lastWrite===expected&&s.ticket.quantity===proposal.quantity&&s.ticket.limitCents===proposal.limits.recommendedCents){lastAsOf=asOf;lastProposal=proposal;state={kind:'SYNCING',reason:null};return status();}
      const token=generation;
      try {
        const result=write({quantity:proposal.quantity,limitCents:proposal.limits.recommendedCents},s,()=>{
          const current=read();return now()<requestExpiresAt&&token===generation&&enabled&&validate(proposal,current,explicit)===null&&key(binding)===key(current?.binding);
        });
        if(token!==generation)return status();
        if(result!==true)return pause('partial_or_uncertain_write');
        const after=read();
        if(validate(proposal,after)||key(binding)!==key(after.binding)||after.ticket.quantity!==proposal.quantity||after.ticket.limitCents!==proposal.limits.recommendedCents)return pause('partial_or_uncertain_write');
        lastAsOf=asOf;lastWrite=expected;lastProposal=proposal;state={kind:'SYNCING',reason:null};
      }catch{return pause('partial_or_uncertain_write');}
      return status();
    }
    function inspect() {
      if(['ARMED','SYNCING'].includes(state.kind)) {
        const s=read();
        const reason=validate(lastProposal,s);
        if(!s?.ticket?.verified||s.ticket.stage!=='ENTRY'||key(binding)!==key(s.binding))pause('form_or_binding_changed');
        else if(reason){if(['proposal_unavailable','proposal_stale','current_quote_stale','market_inputs_changed'].includes(reason))state={kind:'ARMED',reason};else pause(reason);}
        else if(lastWrite!==JSON.stringify([s.ticket.quantity,s.ticket.limitCents]))pause('form_edited');
      }
      return status();
    }
    return {status,setEnabled,pause,inspect,arm:(p,expiry)=>apply(p,true,expiry),update:(p,expiry)=>apply(p,false,expiry)};
  }
  const api={create};if(typeof module!=='undefined')module.exports=api;root.LiveSync=api;
})(globalThis);
