(function(root){
  'use strict';
  const Records=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  function createSourceTracker(){
    const values=new Map();
    return function observe(key,value,now=Date.now(),maxAgeMs=4999){
      const old=values.get(key),readAt=new Date(now).toISOString();
      if(value===null||value===undefined)return {lastReadAt:readAt,lastSourceUpdateAt:null,sourceStatus:'missing'};
      if(old&&now<old.read)return {lastReadAt:readAt,lastSourceUpdateAt:null,sourceStatus:'unknown'};
      const changed=old&&old.value!==value;
      const updateAt=changed?readAt:old?.lastSourceUpdateAt||null;
      values.set(key,{value,lastSourceUpdateAt:updateAt,read:now});
      if(values.size>32)values.delete(values.keys().next().value);
      return {lastReadAt:readAt,lastSourceUpdateAt:updateAt,
        sourceStatus:Records.observationTimeFresh(updateAt,now,maxAgeMs)?'fresh':updateAt?'stale':'unknown'};
    };
  }
  function pair(event,spot,request,now=Date.now()){
    const configured=Object.hasOwn(request,'intervalSeconds');
    const maxAgeMs=configured?Records.observationFreshnessMs(request.intervalSeconds):4999;
    for(const [kind,result]of [['event',event],['spot',spot]]){
      if(result?.kind!==kind||result.generation!==request.generation||result.cycleId!==request.cycleId
        ||typeof result.documentId!=='string'||!result.documentId||result.status!=='captured')return {status:'incomplete'};
      if(!Records.observationTimeFresh(result.readAt,now,maxAgeMs))return {status:'stale'};
    }
    if(!event.observation||!spot.spot)return {status:'incomplete'};
    const skew=Math.abs(Date.parse(event.readAt)-Date.parse(spot.readAt));
    if(skew>(configured?maxAgeMs:2000))return {status:'skewed'};
    if(configured&&(!Records.sourceFresh(event.observation.sourceHealth,now,maxAgeMs)||!Records.sourceFresh(spot.spot,now,maxAgeMs)
      ||!(Date.parse(spot.spot.lastSourceUpdateAt)>=Date.parse(event.observation.window?.start))
      ||!Object.values(Records.quoteStatuses(event.observation,now,maxAgeMs,true)).every(quote=>quote.status==='fresh')))
      return {status:'incomplete'};
    return {status:'paired',spot:spot.spot,observation:{...event.observation,spotContext:spot.spot,
      acquisition:{generation:request.generation,cycleId:request.cycleId,status:'paired',
        capturedAt:new Date(now).toISOString(),eventReadAt:event.readAt,spotReadAt:spot.readAt,pairSkewMs:skew}}};
  }
  const api={createSourceTracker,pair};if(typeof module!=='undefined')module.exports=api;root.Acquisition=api;
})(globalThis);
