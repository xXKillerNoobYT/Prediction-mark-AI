'use strict';
const copy=value=>structuredClone(value);
const amount=value=>Number.isFinite(value)&&value>=0&&value<=1e9;
const iso=value=>new Date(value).toISOString();
function createKeyCostStudy({readUsage=null,now=Date.now,timeoutMs=1300}={}){
  let sequence=0,study=null,pending=null;
  const counters=value=>({calls:Number.isSafeInteger(value?.calls)&&value.calls>=0?value.calls:null,
    reportedCostDollars:amount(value?.reportedCost)?value.reportedCost:null,
    requestInFlight:value?.requestInFlight===true,
    unknownBillingEvents:Number.isSafeInteger(value?.unknownBillingEvents)&&value.unknownBillingEvents>=0?value.unknownBillingEvents:null});
  function status(){return study?copy(study):{schemaVersion:'key-cost-study/v1',state:'idle',currency:'USD',
    attribution:'whole_key_usage_not_exclusive_to_this_app',billingVerified:false,keyUsageDeltaObserved:false};}
  async function read(){
    if(typeof readUsage!=='function')return {status:'unknown',reason:'usage_reader_unavailable'};
    const start=now();let timer;
    try{
      const result=await Promise.race([Promise.resolve().then(readUsage),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),timeoutMs);})]);
      const at=Date.parse(result?.observedAt);
      if(result?.status!=='known'||!amount(result.usageDollars)||!Number.isFinite(at)||at<start||at>now()||now()<start)
        return {status:'unknown',reason:'usage_unverified'};
      return {status:'known',usageDollars:result.usageDollars,observedAt:iso(at)};
    }catch{return {status:'unknown',reason:'usage_unavailable'};}
    finally{clearTimeout(timer);}
  }
  function invalidate(reason='key_changed'){
    sequence++;pending=null;
    if(study){study.state='invalidated';study.reason=reason==='key_changed'?reason:'study_invalidated';study.billingVerified=false;study.keyUsageDeltaObserved=false;study.keyUsageDeltaDollars=null;}
    return status();
  }
  function begin(id,local){
    if(typeof id!=='string'||!/^\d{1,16}$/.test(id))return Promise.reject(Error('invalid study id'));
    if(study?.id===id)return pending||Promise.resolve(status());
    const token=++sequence,start=now();
    study={schemaVersion:'key-cost-study/v1',id,state:'capturing_start',currency:'USD',startedAt:iso(start),endedAt:null,
      start:null,end:null,keyUsageDeltaDollars:null,reportedCostDeltaDollars:null,requestDelta:null,
      localStart:counters(local),localEnd:null,attribution:'whole_key_usage_not_exclusive_to_this_app',
      billingVerified:false,keyUsageDeltaObserved:false,reconciled:false,reason:'baseline_pending'};
    const task=(async()=>{const result=await read();if(sequence!==token)return status();
      study.start=result;if(study.state==='capturing_start')study.state='recording';
      study.reason=result.status==='known'?'collecting':'baseline_unavailable';return status();})();
    pending=task;void task.finally(()=>{if(pending===task)pending=null;});return task;
  }
  function end(id,local){
    if(!study||study.id!==id||study.state==='invalidated')return Promise.resolve(status());
    if(study.state==='capturing_end')return pending;
    if(study.state==='completed')return Promise.resolve(status());
    const previous=pending,token=sequence;study.state='capturing_end';
    const task=(async()=>{
      if(previous)await previous;if(sequence!==token||study.id!==id)return status();
      study.state='capturing_end';study.localEnd=counters(local);const result=await read();
      if(sequence!==token||study.id!==id)return status();
      study.end=result;study.endedAt=iso(now());study.state='completed';
      const a=study.localStart,b=study.localEnd;
      study.chargesMayBePending=a.unknownBillingEvents===null||b.unknownBillingEvents===null||a.requestInFlight||b.requestInFlight
        ||b.unknownBillingEvents!==a.unknownBillingEvents||a.calls===null||b.calls===null||b.calls<a.calls
        ||a.reportedCostDollars===null||b.reportedCostDollars===null||b.reportedCostDollars<a.reportedCostDollars;
      study.requestDelta=a.calls!==null&&b.calls!==null&&b.calls>=a.calls?b.calls-a.calls:null;
      study.reportedCostDeltaDollars=a.reportedCostDollars!==null&&b.reportedCostDollars!==null&&b.reportedCostDollars>=a.reportedCostDollars
        ?b.reportedCostDollars-a.reportedCostDollars:null;
      if(study.start?.status==='known'&&result.status==='known'&&Date.parse(result.observedAt)>=Date.parse(study.start.observedAt)
        &&result.usageDollars>=study.start.usageDollars){
        study.keyUsageDeltaDollars=result.usageDollars-study.start.usageDollars;study.keyUsageDeltaObserved=true;
        study.reconciled=!study.chargesMayBePending&&study.reportedCostDeltaDollars!==null&&Math.abs(study.keyUsageDeltaDollars-study.reportedCostDeltaDollars)<.000001;
        study.reason=study.chargesMayBePending?'charges_may_be_pending':study.reconciled?'reported_costs_match_key_delta':'key_delta_not_reconciled';
      }else study.reason='billing_delta_unverified';
      return status();
    })();pending=task;void task.finally(()=>{if(pending===task)pending=null;});return task;
  }
  return {begin,end,invalidate,status};
}
module.exports={createKeyCostStudy};
