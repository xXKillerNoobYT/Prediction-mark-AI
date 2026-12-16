(function(root){
  'use strict';
  const RUN_RETENTION_THRESHOLD=32,MAX_CENTS=2000000000,MAX_QUANTITY=1000000;
  const uncertain=new Set(['RESERVED','DISPATCHED','UNKNOWN']),pending=new Set(['PENDING','PARTIALLY_FILLED']);
  const terminal=new Set(['NO_CLICK','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']);
  const statuses=new Set([...uncertain,...pending,...terminal]);
  const fail=reason=>{throw Error(reason);};
  const integer=(value,min=0,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(value)&&value>=min&&value<=max;
  const text=(value,max=4096)=>typeof value==='string'&&value.length>0&&value.length<=max;
  const id=value=>text(value,120)&&/^[A-Za-z0-9_:-]+$/.test(value);
  const keys=(value,names)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===names.split(' ').sort().join(',');
  function freeze(value){if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;}
  const copy=value=>JSON.parse(JSON.stringify(value));
  const node=typeof module!=='undefined'&&!!module.exports;
  const Market=node?require('./market.js'):root.Market;
  const Public=node?require('./public-records.js'):root.PublicRecords;
  const Proof=node?require('./public-settlement-proof.js'):root.PublicSettlementProof;
  const quarterClock=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
  function currentEntryMarket(binding,market,at){
    if(!market||!integer(at)||!binding||!['sourceUrl','roundKey','contractFingerprint'].every(k=>text(binding[k])&&binding[k]===market.binding?.[k]))return null;
    const capture=Public?.sanitizeAcquisition(market.observation?.acquisition);
    if(capture?.status!=='paired'||capture.pairSkewMs>2000||capture.eventReadAt!==market.observation.sourceHealth?.lastReadAt
      ||![capture.eventReadAt,capture.spotReadAt,capture.capturedAt].every(t=>at>=Date.parse(t)&&at-Date.parse(t)<5000))return null;
    return Proof?.captureIdentity(market.observation,binding,at)??null;
  }
  function historicalWindow(attempt,context,window,at){
    const saved=context?.attempt,old=context?.marketWindow;
    if(!old||!saved||!integer(saved.expiresAt,saved.createdAt+1,at)
      ||['attemptId','contractFingerprint','reviewFingerprint','accountScope','quantity','createdAt'].some(k=>saved[k]!==attempt[k])
      ||!Market.validDestination(old,window,at))return null;
    const start=Date.parse(old.start),end=Date.parse(old.end);
    return integer(start)&&start%900000===0&&end===start+900000&&attempt.createdAt>=start&&attempt.createdAt<end
      ?{start,end,window:old}:null;
  }
  function verifiedHistoricalAttempt(attempt,history){
    const {start,end,window:old}=history;
    try{
      const original=JSON.parse(attempt.contractFingerprint),threshold=original.threshold;
      if(Market.roundKey(old,threshold,attempt.sourceUrl)!==attempt.roundKey)return false;
      const clock=t=>quarterClock.format(t).replace(/\s+/gu,' ');
      const title='BTC 15 min · '+clock(start).replace(/ (?:EST|EDT)$/,'')+'–'+clock(end);
      const terms=Market.parseAbout('Will the price of Bitcoin be at or above the $'+threshold+' target price? '+original.terms.condition,title,old);
      if(!terms||terms.threshold!==threshold)return false;
      const contract={roundKey:attempt.roundKey,sourceUrl:attempt.sourceUrl,threshold,terms};
      // PR52 persisted the About parser's key order. Both encodings must describe this exact reconstructed contract.
      return attempt.contractFingerprint===Public.contractFingerprint(contract)||attempt.contractFingerprint===JSON.stringify(contract);
    }catch{return false;}
  }
  function matchedHistoricalReceipt(attempt,receipt){
    return attempt.state!=='NO_CLICK'&&attempt.brokerOrderId!==null&&receipt?.status===attempt.state
      &&receipt.ownership==='native-submit-correlated'&&receipt.feeCents===attempt.confirmedFeeCents
      &&receipt.feeUnit===(receipt.feeCents===null?null:'cents')
      &&['attemptId','brokerOrderId','accountScope','contractFingerprint','reviewFingerprint','receiptSequence',
        'filledQuantity','remainingQuantity','observedAt','receivedAt','sourceUpdatedAt'].every(key=>receipt[key]===attempt[key]);
  }
  function priorAttempts(s,binding,evidence,at){
    if(!s.attempts.length||!Array.isArray(evidence?.contexts)||evidence.contexts.length!==s.attempts.length)return null;
    const identity=currentEntryMarket(binding,evidence.market,at);
    if(!identity)return null;
    const contexts=new Map(evidence.contexts.map(c=>[c?.attempt?.attemptId,c]));
    if(!s.attempts.every(a=>contexts.has(a.attemptId)))return null;
    const unresolved=new Set(),receipted=[],historical=new Set();
    if(s.attempts.some(a=>Date.parse(contexts.get(a.attemptId).marketWindow?.start)===Date.parse(identity.window.start)
        &&['sourceUrl','roundKey','contractFingerprint'].some(k=>a[k]!==binding[k])))
      return {currentConflict:true,unresolved,receipted,historical};
    for(const attempt of s.attempts){
      const context=contexts.get(attempt.attemptId),history=historicalWindow(attempt,context,identity.window,at);
      if(!history)continue;
      // The original permit has expired. Its window proves age even without the old instrument identity.
      if(['manual','auto'].includes(evidence.mode)&&attempt.roundKey!==binding.roundKey)historical.add(attempt.attemptId);
      if(!verifiedHistoricalAttempt(attempt,history))continue;
      if(uncertain.has(attempt.state))unresolved.add(attempt.attemptId);
      else if(matchedHistoricalReceipt(attempt,context.receipt))receipted.push(attempt.attemptId);
    }
    return {unresolved,receipted,historical};
  }
  function amounts(a){
    const notional=a.filledQuantity*a.limitCents,overhead=a.reservedCents-a.quantity*a.limitCents,fee=a.confirmedFeeCents??0;
    const exposure=a.reservedCents+Math.max(0,fee-overhead);
    if(uncertain.has(a.state)||pending.has(a.state)||a.state!=='NO_CLICK'&&a.confirmedFeeCents===null)
      return {debit:notional+fee,reserved:exposure-notional-fee};
    return {debit:a.filledQuantity?notional+Math.max(overhead,fee):fee,reserved:0};
  }
  const consumedQuantity=a=>uncertain.has(a.state)||pending.has(a.state)?a.quantity:a.filledQuantity;
  const liability=attempts=>attempts.reduce((sum,a)=>{const n=amounts(a);return sum+n.debit+n.reserved;},0);
  function assertState(s){
    if(!keys(s,'schema ledgerId accountScope revision declaredCapCents createdAt updatedAt runs attempts')||s.schema!=='owned-entry-ledger/v1'
      ||!id(s.ledgerId)||!id(s.accountScope)||!integer(s.revision)||!integer(s.declaredCapCents,1,MAX_CENTS)
      ||!integer(s.createdAt)||!integer(s.updatedAt,s.createdAt)||!Array.isArray(s.runs)
      ||!Array.isArray(s.attempts))fail('ledger_invalid');
    const runs=new Map(),attempts=new Set(),reviews=new Set(),orders=new Set();let open=0;
    for(const r of s.runs){
      if(!keys(r,'runId mode maxSpendCents maxContractsPerCycle maxPriceCents quantitySettingsFingerprint openedAt closedAt')
        ||!id(r.runId)||runs.has(r.runId)||!['manual','auto'].includes(r.mode)||!integer(r.maxSpendCents,1,MAX_CENTS)
        ||!integer(r.maxContractsPerCycle,1,MAX_QUANTITY)||!integer(r.maxPriceCents,1,99)||!text(r.quantitySettingsFingerprint)
        ||!integer(r.openedAt,s.createdAt,s.updatedAt)||r.closedAt!==null&&!integer(r.closedAt,r.openedAt,s.updatedAt))fail('ledger_run_invalid');
      if(r.closedAt===null)open++;runs.set(r.runId,r);
    }
    if(open>1)fail('ledger_run_invalid');
    for(const a of s.attempts){
      const r=runs.get(a.runId);
      if(!keys(a,'attemptId reviewId runId roundKey accountScope contractFingerprint reviewFingerprint quantitySettingsFingerprint tabId documentId collectorCommandId sourceUrl action side quantity limitCents feesCents reservedCents confirmedFeeCents createdAt updatedAt state brokerOrderId receiptSequence filledQuantity remainingQuantity observedAt receivedAt sourceUpdatedAt')
        ||!id(a.attemptId)||attempts.has(a.attemptId)||!id(a.reviewId)||reviews.has(a.reviewId)||!r||!text(a.roundKey)
        ||a.accountScope!==s.accountScope||!text(a.contractFingerprint)||!text(a.reviewFingerprint)||!integer(a.tabId,1)
        ||!text(a.documentId,120)||!integer(a.collectorCommandId)||!text(a.sourceUrl,1000)||!/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(a.sourceUrl)
        ||a.quantitySettingsFingerprint!==r.quantitySettingsFingerprint||a.action!=='BUY'||!['YES','NO'].includes(a.side)
        ||!integer(a.quantity,1,r.maxContractsPerCycle)||!integer(a.limitCents,1,r.maxPriceCents)
        ||!integer(a.feesCents,0,MAX_CENTS)||!integer(a.reservedCents,a.quantity*a.limitCents+a.feesCents,MAX_CENTS)
        ||!integer(a.createdAt,r.openedAt,s.updatedAt)||!integer(a.updatedAt,a.createdAt,s.updatedAt)||!statuses.has(a.state)
        ||!integer(a.filledQuantity,0,a.quantity)||!integer(a.remainingQuantity,0,a.quantity))fail('ledger_attempt_invalid');
      if(a.brokerOrderId!==null&&(!id(a.brokerOrderId)||orders.has(a.brokerOrderId))||a.receiptSequence!==null&&!integer(a.receiptSequence))fail('ledger_receipt_invalid');
      if((a.brokerOrderId===null)!==(a.receiptSequence===null))fail('ledger_receipt_invalid');
      if(a.brokerOrderId!==null&&(a.observedAt===null||a.receivedAt===null||a.sourceUpdatedAt===null)
        ||a.brokerOrderId===null&&(a.filledQuantity!==0||a.confirmedFeeCents!==null)
        ||a.confirmedFeeCents!==null&&!integer(a.confirmedFeeCents,0,MAX_CENTS))fail('ledger_receipt_invalid');
      if(a.observedAt!==null&&(!integer(a.observedAt,a.createdAt,a.updatedAt)||!integer(a.receivedAt,a.observedAt,a.updatedAt))
        ||a.observedAt===null&&a.receivedAt!==null||a.sourceUpdatedAt!==null&&(!integer(a.sourceUpdatedAt,a.createdAt,a.observedAt)||a.brokerOrderId===null))fail('ledger_receipt_invalid');
      if(pending.has(a.state)&&a.remainingQuantity!==a.quantity-a.filledQuantity
        ||a.state==='PENDING'&&a.filledQuantity!==0||a.state==='PARTIALLY_FILLED'&&(a.filledQuantity===0||a.filledQuantity===a.quantity)
        ||terminal.has(a.state)&&a.remainingQuantity!==0||['FILLED','SETTLED'].includes(a.state)&&a.filledQuantity!==a.quantity
        ||['NO_CLICK','REJECTED'].includes(a.state)&&a.filledQuantity!==0
        ||a.state==='NO_CLICK'&&a.brokerOrderId!==null||!uncertain.has(a.state)&&a.state!=='NO_CLICK'&&a.brokerOrderId===null)fail('ledger_quantity_invalid');
      attempts.add(a.attemptId);reviews.add(a.reviewId);if(a.brokerOrderId)orders.add(a.brokerOrderId);
    }
    if(!integer(liability(s.attempts)))fail('ledger_cap_invalid');
  }
  function validate(s){try{assertState(s);return true;}catch{return false;}}
  function restore(s){assertState(s);return freeze(copy(s));}
  function initialize({ledgerId,accountScope,declaredCapCents,at}){
    return restore({schema:'owned-entry-ledger/v1',ledgerId,accountScope,revision:0,declaredCapCents,createdAt:at,updatedAt:at,runs:[],attempts:[]});
  }
  function checked(s,e){assertState(s);if(e.expectedRevision!==s.revision)fail('revision_changed');if(!integer(e.at,s.updatedAt))fail('clock_invalid');}
  function changed(s,e,update){const next=copy(s);update(next);next.revision++;next.updatedAt=e.at;return restore(next);}
  function entrySummary(s,binding,evidence,at){
    assertState(s);let reservedCents=0,debitedCents=0,ownedOpenQuantity=0;
    const prior=evidence&&priorAttempts(s,binding,evidence,at);
    const historical=a=>prior?.historical.has(a.attemptId)===true;
    const priorUnresolved=s.attempts.some(a=>uncertain.has(a.state)&&historical(a));
    for(const a of s.attempts){const n=amounts(a);reservedCents+=n.reserved;debitedCents+=n.debit;if(a.state!=='SETTLED')ownedOpenQuantity+=a.filledQuantity;}
    return freeze({scope:'app-owned-entry',ledgerId:s.ledgerId,revision:s.revision,declaredCapCents:s.declaredCapCents,
      reservedCents,debitedCents,liabilityCents:reservedCents+debitedCents,availableDeclaredCents:Math.max(0,s.declaredCapCents-reservedCents-debitedCents),
      ownedOpenQuantity,...(prior?.unresolved.size||priorUnresolved?{priorMarketSubmissionHeld:true,priorAttemptIds:[...prior.unresolved]}:{}),
      ...(prior?.historical.size?{historicalAttemptIds:[...prior.historical]}:{}),
      ...(prior?.receipted.length?{priorReceiptAttemptIds:prior.receipted}:{}),
      blockedReason:prior?.currentConflict?'own_quarter_identity_changed'
        :s.attempts.some(a=>uncertain.has(a.state)&&!prior?.unresolved.has(a.attemptId)&&!historical(a))?'own_submission_unresolved'
        :reservedCents+debitedCents>s.declaredCapCents?'declared_cap_exceeded'
        :s.runs.some(r=>{
          const orders=s.attempts.filter(a=>a.runId===r.runId);
          return (r.closedAt===null||orders.some(a=>!historical(a)))&&liability(orders)>r.maxSpendCents;
        })?'run_cap_exceeded'
        :s.attempts.some(a=>terminal.has(a.state)&&a.state!=='NO_CLICK'&&a.confirmedFeeCents===null&&!historical(a))?'own_fees_unknown'
        :s.attempts.some(a=>pending.has(a.state))?'own_order_pending':null});
  }
  const summarize=s=>entrySummary(s);
  function beginRun(s,e,evidence){
    checked(s,e);const r={runId:e.runId,mode:e.mode,maxSpendCents:e.maxSpendCents,maxContractsPerCycle:e.maxContractsPerCycle,
      maxPriceCents:e.maxPriceCents,quantitySettingsFingerprint:e.quantitySettingsFingerprint,openedAt:e.at,closedAt:null};
    const prior=s.runs.find(v=>v.runId===e.runId);
    if(prior){if(JSON.stringify({...prior,openedAt:e.at,closedAt:null})!==JSON.stringify(r))fail('run_conflict');return s;}
    const view=entrySummary(s,evidence?.market?.binding,evidence,e.at);
    const blocked=view.blockedReason;if(['own_submission_unresolved','declared_cap_exceeded','run_cap_exceeded','own_fees_unknown'].includes(blocked))fail(blocked);
    if(view.priorMarketSubmissionHeld&&s.attempts.some(a=>pending.has(a.state)&&a.confirmedFeeCents===null
      &&!view.historicalAttemptIds?.includes(a.attemptId)))fail('own_fees_unknown');
    if(s.runs.some(v=>v.closedAt===null))fail('run_already_open');
    return changed(s,e,next=>{
      if(next.runs.length>=RUN_RETENTION_THRESHOLD){
        const referenced=new Set(s.attempts.map(a=>a.runId));
        next.runs=next.runs.filter(run=>run.closedAt===null||referenced.has(run.runId));
      }
      next.runs.push(r);
    });
  }
  function stopRun(s,e){checked(s,e);const index=s.runs.findIndex(r=>r.runId===e.runId);if(index<0)fail('run_unknown');if(s.runs[index].closedAt!==null)return s;
    return changed(s,e,next=>{next.runs[index].closedAt=e.at;});}
  function entryAdmission(s,candidate,evidence){
    const c=candidate&&typeof candidate==='object'&&!Array.isArray(candidate)?candidate:{};
    const summary=entrySummary(s,c,evidence,c.at);
    const current=s.attempts.filter(a=>a.roundKey===c.roundKey),currentRoundConsumedQuantity=current.reduce((n,a)=>n+consumedQuantity(a),0);
    const reservationCents=Object.hasOwn(c,'reservedCents')?c.reservedCents:c.quantity*c.limitCents+c.feesCents;
    const view={ledgerId:s.ledgerId,revision:s.revision,runId:id(c.runId)?c.runId:null,roundKey:text(c.roundKey)?c.roundKey:null,
      currentRoundConsumedQuantity,reservationCents:integer(reservationCents,0,MAX_CENTS)?reservationCents:null,availableDeclaredCents:summary.availableDeclaredCents,
      ...(summary.priorMarketSubmissionHeld?{priorMarketSubmissionHeld:true}:{}),
      ...(summary.historicalAttemptIds?.length?{historicalAccounting:true}:{})};
    const result=reason=>freeze({...view,allowed:reason===null,reason});
    if(s.attempts.some(a=>a.attemptId===c.attemptId))return result('attempt_already_reserved');
    if(s.attempts.some(a=>a.reviewId===c.reviewId))return result('review_already_used');
    if(summary.blockedReason&&summary.blockedReason!=='own_order_pending')return result(summary.blockedReason);
    if(current.some(a=>pending.has(a.state)))return result('own_order_pending');
    if(s.attempts.some(a=>pending.has(a.state)&&a.confirmedFeeCents===null&&!summary.historicalAttemptIds?.includes(a.attemptId)))return result('own_fees_unknown');
    const r=s.runs.find(v=>v.runId===c.runId);if(!r||r.closedAt!==null)return result('run_not_open');
    if(c.quantitySettingsFingerprint!==r.quantitySettingsFingerprint)return result('quantity_settings_changed');
    if(!text(c.roundKey)||!['YES','NO'].includes(c.side)||Object.hasOwn(c,'action')&&c.action!=='BUY'
      ||!integer(c.quantity,1,MAX_QUANTITY)||!integer(c.limitCents,1,99)||!integer(c.feesCents,0,MAX_CENTS)
      ||!integer(reservationCents,c.quantity*c.limitCents+c.feesCents,MAX_CENTS))return result('reservation_invalid');
    if(c.limitCents>r.maxPriceCents)return result('price_cap_exceeded');
    if(currentRoundConsumedQuantity+c.quantity>r.maxContractsPerCycle)return result('cycle_quantity_exceeded');
    if(summary.liabilityCents+reservationCents>s.declaredCapCents)return result('declared_cap_exceeded');
    if(liability(s.attempts.filter(a=>a.runId===c.runId))+reservationCents>r.maxSpendCents)return result('run_cap_exceeded');
    return result(null);
  }
  function reserveAttempt(s,e,evidence){
    checked(s,e);
    const fields='attemptId reviewId runId roundKey accountScope contractFingerprint reviewFingerprint quantitySettingsFingerprint tabId documentId collectorCommandId sourceUrl action side quantity limitCents feesCents reservedCents'.split(' ');
    const prior=s.attempts.find(a=>a.attemptId===e.attemptId);
    if(prior){if(fields.some(key=>prior[key]!==e[key]))fail('attempt_conflict');return s;}
    const admission=entryAdmission(s,e,evidence);if(!admission.allowed)fail(admission.reason);
    const a={...Object.fromEntries(fields.map(key=>[key,e[key]])),confirmedFeeCents:null,createdAt:e.at,updatedAt:e.at,state:'RESERVED',brokerOrderId:null,receiptSequence:null,
      filledQuantity:0,remainingQuantity:e.quantity,observedAt:null,receivedAt:null,sourceUpdatedAt:null};
    return changed(s,e,next=>next.attempts.push(a));
  }
  function find(s,e){const index=s.attempts.findIndex(a=>a.attemptId===e.attemptId);if(index<0)fail('attempt_unknown');return index;}
  function markDispatched(s,e){checked(s,e);const index=find(s,e),a=s.attempts[index];if(a.state==='DISPATCHED')return s;if(a.state!=='RESERVED')fail('dispatch_not_available');
    return changed(s,e,next=>{next.attempts[index].state='DISPATCHED';next.attempts[index].updatedAt=e.at;});}
  function markUnknown(s,e){checked(s,e);const index=find(s,e);if(s.attempts[index].state==='UNKNOWN')return s;
    return changed(s,e,next=>{next.attempts[index].state='UNKNOWN';next.attempts[index].updatedAt=e.at;});}
  function freshProof(a,e){
    if(['accountScope','contractFingerprint','reviewFingerprint'].some(key=>a[key]!==e[key]))fail('receipt_identity_changed');
    if(!integer(e.observedAt,a.createdAt,e.at)||!integer(e.receivedAt,e.observedAt,e.at)||e.at-e.observedAt>=5000)fail('receipt_stale');
  }
  function applyNoClick(s,e){
    checked(s,e);const index=find(s,e),a=s.attempts[index];freshProof(a,e);
    if(e.kind!=='affirmed-no-click'||e.clicked!==false||typeof e.dispatched!=='boolean')fail('no_click_unverified');
    if(a.brokerOrderId!==null||a.filledQuantity>0||!uncertain.has(a.state)&&a.state!=='NO_CLICK')fail('no_click_conflicts_with_receipt');
    if(a.state==='NO_CLICK')return s;
    return changed(s,e,next=>Object.assign(next.attempts[index],{state:'NO_CLICK',remainingQuantity:0,observedAt:e.observedAt,receivedAt:e.receivedAt,updatedAt:e.at}));
  }
  function applyOwnedReceipt(s,e){
    checked(s,e);const index=find(s,e),a=s.attempts[index];freshProof(a,e);
    const hasFee=Object.hasOwn(e,'feeCents'),hasUnit=Object.hasOwn(e,'feeUnit');
    if(hasFee!==hasUnit||hasFee&&!((e.feeCents===null&&e.feeUnit===null)||(integer(e.feeCents,0,MAX_CENTS)&&e.feeUnit==='cents')))fail('receipt_invalid');
    const confirmedFeeCents=hasFee?e.feeCents:null;
    if(e.ownership!=='native-submit-correlated'||!id(e.brokerOrderId)||!integer(e.receiptSequence)
      ||!['UNKNOWN',...pending,...terminal].filter(v=>v!=='NO_CLICK').includes(e.status)
      ||!integer(e.filledQuantity,0,a.quantity)||!integer(e.remainingQuantity,0,a.quantity)
      ||!integer(e.sourceUpdatedAt,a.createdAt,e.observedAt))fail('receipt_invalid');
    if(a.state==='NO_CLICK'||a.brokerOrderId!==null&&a.brokerOrderId!==e.brokerOrderId
      ||s.attempts.some((v,i)=>i!==index&&v.brokerOrderId===e.brokerOrderId))fail('receipt_identity_changed');
    if(a.receiptSequence!==null&&(e.receiptSequence<a.receiptSequence||e.sourceUpdatedAt<a.sourceUpdatedAt)
      ||a.confirmedFeeCents!==null&&(confirmedFeeCents===null||confirmedFeeCents<a.confirmedFeeCents)
      ||e.filledQuantity<a.filledQuantity)fail('receipt_regression');
    if(a.receiptSequence===e.receiptSequence){
      if(a.state!==e.status||a.filledQuantity!==e.filledQuantity||a.remainingQuantity!==e.remainingQuantity||a.sourceUpdatedAt!==e.sourceUpdatedAt||a.confirmedFeeCents!==confirmedFeeCents)fail('receipt_conflict');
      return s;
    }
    if(terminal.has(a.state)&&!(e.status===a.state&&e.filledQuantity===a.filledQuantity)
      &&!(a.state==='FILLED'&&e.status==='SETTLED'&&e.filledQuantity===a.quantity))fail('receipt_regression');
    return changed(s,e,next=>Object.assign(next.attempts[index],{state:e.status,brokerOrderId:e.brokerOrderId,receiptSequence:e.receiptSequence,
      filledQuantity:e.filledQuantity,remainingQuantity:e.remainingQuantity,confirmedFeeCents,observedAt:e.observedAt,receivedAt:e.receivedAt,sourceUpdatedAt:e.sourceUpdatedAt,updatedAt:e.at}));
  }
  function decreaseCap(s,e){checked(s,e);if(!integer(e.declaredCapCents,1,MAX_CENTS)||e.declaredCapCents>s.declaredCapCents)fail('cap_increase_forbidden');
    if(e.declaredCapCents<liability(s.attempts))fail('cap_below_liability');if(e.declaredCapCents===s.declaredCapCents)return s;
    return changed(s,e,next=>{next.declaredCapCents=e.declaredCapCents;});}
  function updateDeclaredCap(s,e){
    checked(s,e);
    if(!integer(e.declaredCapCents,1,MAX_CENTS))fail('working_budget_amount_invalid');
    if(e.declaredCapCents===s.declaredCapCents)return s;
    return changed(s,e,next=>{next.declaredCapCents=e.declaredCapCents;});
  }
  const api={initialize,restore,validate,beginRun,stopRun,entryAdmission,reserveAttempt,markDispatched,markUnknown,applyNoClick,applyOwnedReceipt,decreaseCap,updateDeclaredCap,summarize,entrySummary,currentEntryMarket,verifiedHistoricalAttempt};
  if(typeof module!=='undefined')module.exports=api;root.OwnOrders=api;
})(globalThis);
