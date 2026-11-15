(function(root){
  'use strict';
  function createSourceTracker(){
    const values=new Map();
    return function observe(key,value,now=Date.now()){
      const old=values.get(key),readAt=new Date(now).toISOString();
      if(value===null||value===undefined)return {lastReadAt:readAt,lastSourceUpdateAt:null,sourceStatus:'missing'};
      const changed=old&&old.value!==value;
      const updateAt=changed?readAt:old?.lastSourceUpdateAt||null;
      values.set(key,{value,lastSourceUpdateAt:updateAt});
      if(values.size>32)values.delete(values.keys().next().value);
      const age=now-Date.parse(updateAt);
      return {lastReadAt:readAt,lastSourceUpdateAt:updateAt,
        sourceStatus:updateAt&&age>=0&&age<5000?'fresh':updateAt?'stale':'unknown'};
    };
  }
  function pair(event,spot,request,now=Date.now()){
    for(const [kind,result]of [['event',event],['spot',spot]]){
      if(result?.kind!==kind||result.generation!==request.generation||result.cycleId!==request.cycleId
        ||typeof result.documentId!=='string'||!result.documentId||result.status!=='captured')return {status:'incomplete'};
      const age=now-Date.parse(result.readAt);
      if(!(age>=0&&age<5000))return {status:'stale'};
    }
    if(!event.observation||!spot.spot)return {status:'incomplete'};
    const skew=Math.abs(Date.parse(event.readAt)-Date.parse(spot.readAt));
    if(skew>2000)return {status:'skewed'};
    return {status:'paired',spot:spot.spot,observation:{...event.observation,spotContext:spot.spot,
      acquisition:{generation:request.generation,cycleId:request.cycleId,status:'paired',
        capturedAt:new Date(now).toISOString(),eventReadAt:event.readAt,spotReadAt:spot.readAt,pairSkewMs:skew}}};
  }
  const api={createSourceTracker,pair};if(typeof module!=='undefined')module.exports=api;root.Acquisition=api;
})(globalThis);
