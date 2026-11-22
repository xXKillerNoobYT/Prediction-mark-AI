'use strict';
const MAX_CONTEXT_BYTES=49152;
const GROUPS=[['lastMinuteSamples','observedAt'],['hourMinuteBars','at'],['fiveMinuteShortBars','at']];
function groups(packet){return [packet.priceHistory?.lastMinuteSamples,packet.priceHistory?.hourMinuteBars?.values,packet.priceHistory?.fiveMinuteShortBars?.values];}
function retained(values,field){
  const times=(values||[]).map(value=>value?.[field]).filter(value=>typeof value==='string'&&Number.isFinite(Date.parse(value))).sort();
  return {count:values?.length||0,from:times[0]||null,to:times.at(-1)||null,complete:false};
}
function measuredBytes(packet){
  for(let i=0;i<8;i++){
    const size=Buffer.byteLength(JSON.stringify(packet));
    if(!packet.packetBudget||packet.packetBudget.serializedBytes===size)return size;
    packet.packetBudget.serializedBytes=size;
  }
  throw Error('context budget exceeded');
}
function fitContextBudget(input){
  let packet=input.packetBudget?{...input,packetBudget:{...input.packetBudget,maxBytes:MAX_CONTEXT_BYTES}}:input;
  if(measuredBytes(packet)<=MAX_CONTEXT_BYTES)return packet;
  packet=structuredClone(packet);
  const previous=packet.contextRetention?.droppedOldest||{};
  const retention=packet.contextRetention={method:'drop-oldest-optional-history',droppedOldest:{},retained:{}};
  const values=groups(packet);
  for(const [index,[name,field]] of GROUPS.entries()){
    retention.droppedOldest[name]=Number.isSafeInteger(previous[name])&&previous[name]>=0?previous[name]:0;
    retention.retained[name]=retained(values[index],field);
  }
  for(const [index,[name,field]] of GROUPS.entries()){
    const items=values[index];
    while(Array.isArray(items)&&items.length&&measuredBytes(packet)>MAX_CONTEXT_BYTES){
      items.shift();retention.droppedOldest[name]++;
      retention.retained[name]=retained(items,field);
      if(name==='lastMinuteSamples'){
        const kept=retention.retained[name];
        packet.priceHistory.lastMinuteCoverage={...packet.priceHistory.lastMinuteCoverage,
          sampleCount:kept.count,from:kept.from,to:kept.to,complete:false};
      }
    }
  }
  if(measuredBytes(packet)>MAX_CONTEXT_BYTES)throw Error('context budget exceeded');
  return packet;
}
module.exports={fitContextBudget,MAX_CONTEXT_BYTES};
