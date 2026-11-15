'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const P=require('../extension/public-records.js');
const {fixture}=require('./provider-session.test.cjs');
function pair() {
  const f=fixture(), at=new Date(f.now()).toISOString();
  const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const spot={price:'$63,800.00',observedAt:at,...health};
  const observation=P.sanitizeObservation({...f.current(),spotContext:spot,sourceHealth:health,
    acquisition:{generation:'synthetic-generation',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,status:'paired'}});
  return {observation,spot,now:f.now()};
}
test('paired capture requires source updates, matching reads, and a bounded skew',()=>{
  const {observation,spot,now}=pair();
  const read=(o=observation,s=spot,time=now)=>P.snapshot(o,s,false,'unknown',time);
  assert.equal(read().liveUsable,true);
  assert.equal(read(observation,spot,now+5000).liveUsable,false);
  assert.equal(read(observation,{...spot,sourceStatus:'unknown'}).liveUsable,false);
  assert.equal(read(observation,{...spot,lastReadAt:new Date(now+1).toISOString()}).liveUsable,false);
  assert.equal(read({...observation,acquisition:{...observation.acquisition,pairSkewMs:2001}}).liveUsable,false);
});
test('rereading a stalled price does not extend its original source freshness',()=>{
  const {observation,spot,now}=pair(),later=new Date(now+6000).toISOString();
  const o={...observation,observedAt:later,sourceHealth:{...observation.sourceHealth,lastReadAt:later},
    acquisition:{...observation.acquisition,capturedAt:later,eventReadAt:later,spotReadAt:later}};
  const s={...spot,observedAt:later,lastReadAt:later};
  assert.equal(P.snapshot(o,s,false,'unknown',now+6000).liveUsable,false);
});
test('legacy research records cannot establish live eligibility and private fields are stripped',()=>{
  const f=fixture();assert.equal(P.snapshot(f.current(),f.current().spotContext,false,'unknown',f.now()).liveUsable,false);
  const {observation}=pair();
  const clean=P.sanitizeObservation({...observation,position:'synthetic-private',sourceHealth:{...observation.sourceHealth,secret:'synthetic-private'}});
  assert.doesNotMatch(JSON.stringify(clean),/synthetic-private/);
});
