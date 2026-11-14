'use strict';
const {parseDecision} = require('./server.cjs');
function decisionRequest(observation) {
  const window = observation?.window;
  const quotes = Array.isArray(observation?.quotes) ? observation.quotes.filter(q => typeof q === 'string' && /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/.test(q)).slice(0,2) : [];
  return {model:'~typesafe/jev-latest',state:{windowStart:window?.start || null,windowEnd:window?.end || null,quotes,spotContext:observation?.spotContext || null,unknownGaps:['Settlement rules not verified','Actual fees and probability edge unknown','Entry hold active']},questions:{action:{type:'choice',instructions:'Choose WAIT while the entry hold is active or evidence is missing. Do not infer a win probability.',criteria:{WAIT:'Entry hold or missing evidence',YES:'Only if a supported forecast and costs support yes',NO:'Only if a supported forecast and costs support no'}}}};
}
async function offlineDecision(observation, mockProvider) {
  if (typeof mockProvider !== 'function') throw Error('offline mock required');
  return {decision:parseDecision(await mockProvider(decisionRequest(observation)))};
}
function createAdapter({enabled=false,key='',fetchImpl=globalThis.fetch,now=Date.now}={}) {
  let lastCall = -Infinity;
  return async observation => {
    if (enabled !== true || !key) throw Error('provider disabled');
    if (now() - lastCall < 60000) throw Error('provider rate limited');
    lastCall = now();
    try {
      const response=await fetchImpl('https://openrouter.ai/api/alpha/decisions',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+key},body:JSON.stringify(decisionRequest(observation)),signal:AbortSignal.timeout(5000)});
      if (!response.ok) throw Error('provider failed');
      const length=Number(response.headers.get('content-length'));
      if (Number.isFinite(length) && length > 16384) throw Error('provider failed');
      const reader=response.body.getReader(); const chunks=[]; let total=0;
      while (true) { const part=await reader.read(); if (part.done) break; total+=part.value.length; if(total>16384) { await reader.cancel(); throw Error('provider failed'); } chunks.push(part.value); }
      const bytes=new Uint8Array(total); let offset=0; for(const part of chunks){bytes.set(part,offset);offset+=part.length;}
      return parseDecision(JSON.parse(new TextDecoder().decode(bytes)));
    } catch { throw Error('provider unavailable or invalid response'); }
  };
}
module.exports={decisionRequest,offlineDecision,createAdapter};
