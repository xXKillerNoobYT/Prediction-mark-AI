'use strict';
function decisionRequest(observation) {
  const window = observation?.window;
  return {model:'~typesafe/jev-latest',state:{windowStart:window?.start || null,windowEnd:window?.end || null,quotes:Array.isArray(observation?.quotes) ? observation.quotes.slice(0,2) : [],unknownGaps:['Settlement rules not verified','Actual fees and probability edge unknown','Entry hold active']},questions:{action:{type:'choice',instructions:'Choose WAIT while the entry hold is active or evidence is missing. Do not infer a win probability.',criteria:{WAIT:'Entry hold or missing evidence',YES:'Only if a verified edge and costs support yes',NO:'Only if a verified edge and costs support no'}}}};
}
async function offlineDecision(observation, mockProvider) {
  if (typeof mockProvider !== 'function') throw Error('offline mock required');
  const request=decisionRequest(observation);
  const raw=await mockProvider(request);
  const decision=require('./server.cjs').parseDecision(raw);
  return {decision, effectiveAction:'WAIT'};
}
module.exports={decisionRequest,offlineDecision};
