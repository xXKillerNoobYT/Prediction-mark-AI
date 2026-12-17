(function(root){
'use strict';

const states=new WeakMap();
const ATTEMPT=['attemptId','accountScope','contractFingerprint','reviewFingerprint','quantity','createdAt','expiresAt','binding','adapterId','submitRequestId'];
const BINDING=['documentId','collectorCommandId','generation'];
const RECEIPT=['attemptId','brokerOrderId','accountScope','contractFingerprint','reviewFingerprint','receiptSequence','status','filledQuantity','remainingQuantity','ownership','observedAt','receivedAt','sourceUpdatedAt'];
const PROVENANCE=['adapterId','requestId','kind','binding','requestStartedAt','observedAt','receivedAt'];
const JOURNAL=['kind','ledgerId','revision','attemptId','brokerOrderId','accountScope','contractFingerprint','reviewFingerprint','receiptSequence','validatedAt'];
const FACTS=['status','filledQuantity','remainingQuantity','feeCents','feeUnit'];
const TERMINAL=new Set(['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']);

function record(value,required,optional=[]){
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  try{
    const proto=Object.getPrototypeOf(value);
    if(proto!==null&&(Object.getPrototypeOf(proto)!==null||Object.getOwnPropertyDescriptor(proto,'constructor')?.value?.name!=='Object'))return false;
    const keys=Reflect.ownKeys(value),allowed=new Set([...required,...optional]);
    return keys.every(key=>typeof key==='string'&&allowed.has(key)&&Object.hasOwn(Object.getOwnPropertyDescriptor(value,key),'value'))&&required.every(key=>Object.hasOwn(value,key));
  }catch{return false;}
}
function text(value,max=256){return typeof value==='string'&&value.length>0&&value.length<=max&&value.trim()===value&&!/[\u0000-\u001f\u007f]/.test(value);}
function integer(value){return Number.isSafeInteger(value)&&value>=0;}
function binding(value){return record(value,BINDING)&&text(value.documentId)&&integer(value.collectorCommandId)&&integer(value.generation);}
function sameBinding(a,b){return binding(a)&&binding(b)&&BINDING.every(key=>a[key]===b[key]);}
function snapshot(attempt,last,reason,status,revoked=false,context={binding:attempt.binding,reconcileOnly:false}){
  const state=Object.freeze({
    attempt,brokerOrderId:last?.brokerOrderId??null,receiptSequence:last?.receiptSequence??0,
    status,reason,revoked,filledQuantity:last?.filledQuantity??0,remainingQuantity:last?.remainingQuantity??attempt.quantity,
    observedAt:last?.observedAt??null,receivedAt:last?.receivedAt??null,sourceUpdatedAt:last?.sourceUpdatedAt??null,
    feeCents:last?.feeCents??null,feeUnit:last?.feeUnit??null,reconcileOnly:context.reconcileOnly
  });
  states.set(state,{attempt,last,context});
  return state;
}
function unknown(state,reason){
  const saved=states.get(state);
  return saved?snapshot(saved.attempt,saved.last,reason,'UNKNOWN',state.revoked,saved.context):null;
}
function attemptValid(input,now){
  return record(input,ATTEMPT)&&integer(now)&&integer(input.createdAt)&&integer(input.expiresAt)&&input.createdAt<=now&&input.createdAt<input.expiresAt&&
    integer(input.quantity)&&input.quantity>0&&binding(input.binding)&&
    ['attemptId','accountScope','adapterId','submitRequestId'].every(key=>text(input[key]))&&
    ['contractFingerprint','reviewFingerprint'].every(key=>text(input[key],4096));
}
function copyAttempt(input){return Object.freeze({...input,binding:Object.freeze({...input.binding})});}
function begin(input,now){
  if(!attemptValid(input,now)||now>=input.expiresAt)return null;
  return snapshot(copyAttempt(input),null,'awaiting_ack','UNKNOWN');
}
function normalized(row){
  if(!record(row,RECEIPT,['feeCents','feeUnit'])||!text(row.brokerOrderId)||!integer(row.receiptSequence)||row.receiptSequence===0||
    row.ownership!=='native-submit-correlated'||!integer(row.filledQuantity)||!integer(row.remainingQuantity)||
    !['observedAt','receivedAt','sourceUpdatedAt'].every(key=>integer(row[key])))return null;
  const hasFee=Object.hasOwn(row,'feeCents'),hasUnit=Object.hasOwn(row,'feeUnit');
  if(hasFee!==hasUnit||hasFee&&!((row.feeCents===null&&row.feeUnit===null)||(integer(row.feeCents)&&row.feeUnit==='cents')))return null;
  return Object.freeze({...row,feeCents:hasFee?row.feeCents:null,feeUnit:hasUnit?row.feeUnit:null});
}
function provenanceValid(attempt,row,proof,currentBinding,now,expectedBinding=attempt.binding){
  return record(proof,PROVENANCE)&&integer(now)&&text(proof.requestId)&&proof.adapterId===attempt.adapterId&&
    (proof.kind==='submit_ack'||proof.kind==='own_order_read')&&
    sameBinding(proof.binding,expectedBinding)&&sameBinding(currentBinding,expectedBinding)&&
    ['requestStartedAt','observedAt','receivedAt'].every(key=>integer(proof[key]))&&
    proof.observedAt===row.observedAt&&proof.receivedAt===row.receivedAt&&
    attempt.createdAt<=proof.requestStartedAt&&proof.requestStartedAt<=row.observedAt&&row.observedAt<=row.receivedAt&&row.receivedAt<=now&&
    now-row.observedAt<5000&&now-row.receivedAt<5000&&attempt.createdAt<=row.sourceUpdatedAt&&row.sourceUpdatedAt<=row.observedAt;
}
function quantitiesValid(row,quantity){
  const filled=row.filledQuantity,remaining=row.remainingQuantity;
  switch(row.status){
    case 'ACKNOWLEDGED':case 'PENDING':return filled===0&&remaining===quantity;
    case 'PARTIALLY_FILLED':return filled>0&&filled<quantity&&remaining===quantity-filled;
    case 'FILLED':case 'SETTLED':return filled===quantity&&remaining===0;
    case 'CANCELED':case 'EXPIRED':return filled<quantity&&remaining===0;
    case 'REJECTED':return filled===0&&remaining===0;
    default:return false;
  }
}
function sameFacts(a,b){
  const statusUncertain=a.status==='UNKNOWN'||a.status==='ACKNOWLEDGED'&&b.status==='PENDING';
  return FACTS.every(key=>key==='status'&&statusUncertain||a[key]===b[key]);
}
function sameReceipt(a,b){return [...RECEIPT,'feeCents','feeUnit'].every(key=>a[key]===b[key]);}
function advances(last,row){
  if(row.observedAt<last.observedAt||row.receivedAt<last.receivedAt||row.sourceUpdatedAt<last.sourceUpdatedAt||row.filledQuantity<last.filledQuantity)return false;
  if(row.sourceUpdatedAt===last.sourceUpdatedAt&&!sameFacts(last,row))return false;
  if(last.feeCents!==null&&(row.feeCents===null||row.feeCents<last.feeCents))return false;
  return !TERMINAL.has(last.status)||last.status===row.status||last.status==='FILLED'&&row.status==='SETTLED';
}
function accept(state,input,proof,currentBinding,now){
  const saved=states.get(state);
  if(!saved)return null;
  if(state.revoked)return state;
  const {attempt,last,context}=saved,row=normalized(input);
  if(!row||!['attemptId','accountScope','contractFingerprint','reviewFingerprint'].every(key=>row[key]===attempt[key])||
    !provenanceValid(attempt,row,proof,currentBinding,now,context.binding)||context.reconcileOnly&&proof.kind!=='own_order_read'
    ||last&&proof.kind==='submit_ack'&&proof.requestId!==attempt.submitRequestId)return unknown(state,'receipt_unverified');
  if(last&&row.brokerOrderId!==last.brokerOrderId)return unknown(state,'order_identity_mismatch');
  if(last&&row.receiptSequence<=last.receiptSequence){
    return row.receiptSequence===last.receiptSequence&&sameReceipt(last,row)?state:unknown(state,'receipt_sequence_conflict');
  }
  if(!quantitiesValid(row,attempt.quantity)||last&&!advances(last,row))return unknown(state,'order_state_unknown');
  if(!last){
    if(proof.kind!=='submit_ack'||proof.requestId!==attempt.submitRequestId||now>=attempt.expiresAt)return unknown(state,'submission_unverified');
    return snapshot(attempt,row,row.status==='ACKNOWLEDGED'?'submission_acknowledged':'native_submit_observed',row.status==='ACKNOWLEDGED'?'UNKNOWN':row.status,false,context);
  }
  if(proof.kind!=='own_order_read'||row.status==='ACKNOWLEDGED')return unknown(state,'receipt_unverified');
  return snapshot(attempt,row,'own_order_observed',row.status,false,context);
}
function resumeKnown(anchor,input,journal,proof,currentBinding,now){
  if(!record(anchor,['ledgerId','revision','attempt','receipt'])||!text(anchor.ledgerId)||!integer(anchor.revision)||
    !attemptValid(anchor.attempt,now)||!binding(currentBinding)||!record(journal,JOURNAL))return null;
  const attempt=copyAttempt(anchor.attempt),last=normalized(anchor.receipt);
  if(!last||!['attemptId','accountScope','contractFingerprint','reviewFingerprint'].every(key=>last[key]===attempt[key])||
    !(quantitiesValid(last,attempt.quantity)||last.status==='UNKNOWN'&&last.filledQuantity<=attempt.quantity&&last.remainingQuantity<=attempt.quantity-last.filledQuantity)||
    !(attempt.createdAt<=last.sourceUpdatedAt&&last.sourceUpdatedAt<=last.observedAt&&last.observedAt<=last.receivedAt&&last.receivedAt<=now)||
    journal.kind!=='validated-own-journal'||journal.ledgerId!==anchor.ledgerId||journal.revision!==anchor.revision||
    !['attemptId','accountScope','contractFingerprint','reviewFingerprint'].every(key=>journal[key]===attempt[key])||
    journal.brokerOrderId!==last.brokerOrderId||journal.receiptSequence!==last.receiptSequence||
    !integer(journal.validatedAt)||journal.validatedAt<last.receivedAt||journal.validatedAt>now||now-journal.validatedAt>=5000)return null;
  const context={binding:Object.freeze({...currentBinding}),reconcileOnly:true};
  return accept(snapshot(attempt,last,'reconciliation_required','UNKNOWN',false,context),input,proof,currentBinding,now);
}
function observePage(state,rows,proof,currentBinding,now){
  if(!states.has(state))return null;
  if(state.revoked)return state;
  if(!state.brokerOrderId||!Array.isArray(rows)||rows.length>256)return unknown(state,'own_order_unobserved');
  let selected=null;
  for(let index=0;index<rows.length;index++){
    const item=Object.getOwnPropertyDescriptor(rows,String(index));
    if(!item||!Object.hasOwn(item,'value'))return unknown(state,'own_order_unobserved');
    const row=item.value;
    if(!row||typeof row!=='object')return unknown(state,'own_order_unobserved');
    const id=Object.getOwnPropertyDescriptor(row,'brokerOrderId');
    if(!id||!Object.hasOwn(id,'value'))return unknown(state,'own_order_unobserved');
    if(id.value===state.brokerOrderId){
      if(selected)return unknown(state,'own_order_ambiguous');
      selected=row;
    }
  }
  return selected?accept(state,selected,proof,currentBinding,now):unknown(state,'own_order_unobserved');
}
function revoke(state){
  const saved=states.get(state);
  return saved?snapshot(saved.attempt,saved.last,'revoked','UNKNOWN',true,saved.context):null;
}

const api={begin,accept,observePage,revoke,resumeKnown};
if(typeof module!=='undefined'&&module.exports)module.exports=api;
root.OwnOrderReceipt=api;
})(globalThis);
