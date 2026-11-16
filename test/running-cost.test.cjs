'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createRunningCostEstimator}=require('../companion/running-cost.cjs');
const T=Date.parse('2026-11-14T23:30:00Z'),Q=900000;
const id=n=>n.toString(16).padStart(64,'0');
function cover(e,start,end){for(let at=start;at<=end;at+=5000)e.heartbeat(at);}
test('two-cent declared baseline until all three previous calendar rounds are instrumented completely',()=>{
  const e=createRunningCostEstimator({now:()=>T});let v=e.estimate(T+1);assert.equal(v.value,2);assert.equal(v.status,'assumed');assert.equal(v.source,'user-baseline-per-round');
  cover(e,T+5000,T+3*Q);v=e.estimate(T+3*Q);assert.equal(v.status,'assumed','partial first quarter cannot count as a full cost round');
  cover(e,T+3*Q+5000,T+4*Q);v=e.estimate(T+4*Q);assert.equal(v.status,'calculated');assert.equal(v.value,0,'fully observed no-call rounds have explicit zero usage');
});
test('previous three costs average once, including no-trade rounds and duplicate reported receipts',()=>{
  const e=createRunningCostEstimator();e.heartbeat(T);
  for(let n=0;n<3;n++){
    const at=T+n*Q;e.request({id:id(n),at});e.complete({id:id(n),at,reportedCostDollars:[.01,.02,.06][n]});
    e.complete({id:id(n),at,reportedCostDollars:[.01,.02,.06][n]});cover(e,at+5000,at+Q);
  }
  const v=e.estimate(T+3*Q);assert.equal(v.status,'calculated');assert.equal(v.value,3);assert.deepEqual(v.priorRounds.map(r=>r.reportedCostCents),[1,2,6]);
  assert.deepEqual(v.priorRounds.map(r=>r.requests),[1,1,1]);
  assert.equal(e.request({id:id(0),at:T}),true);assert.equal(e.complete({id:id(0),at:T,reportedCostDollars:.01}),true);
  assert.equal(e.status(T+3*Q).clockInvalid,false);assert.deepEqual(e.estimate(T+3*Q),v);
});
test('pending, failed or conflicting potentially billable calls prevent a falsely complete average',()=>{
  for(const kind of ['pending','unknown','conflict']){
    const e=createRunningCostEstimator();e.request({id:id(1),at:T});
    if(kind==='unknown')e.unknown({id:id(1),at:T});
    if(kind==='conflict'){e.complete({id:id(1),at:T,reportedCostDollars:.01});e.complete({id:id(1),at:T,reportedCostDollars:.02});}
    cover(e,T+5000,T+3*Q);const v=e.estimate(T+3*Q);assert.equal(v.status,'assumed');assert.equal(v.value,2);assert.equal(v.priorRounds[0].reportedCostCents,null);
  }
});
test('round estimate is frozen prospectively; later receipts and current calls do not rewrite it',()=>{
  const e=createRunningCostEstimator();e.heartbeat(T);cover(e,T+5000,T+3*Q-5000);
  e.request({id:id(1),at:T+3*Q-1000});const before=e.estimate(T+3*Q);assert.equal(before.status,'assumed');
  e.complete({id:id(1),at:T+3*Q+1000,reportedCostDollars:.09});
  e.request({id:id(2),at:T+3*Q+1000});e.complete({id:id(2),at:T+3*Q+1000,reportedCostDollars:1});
  assert.deepEqual(e.estimate(T+3*Q+2000),before);
  cover(e,T+3*Q+5000,T+4*Q);const after=e.estimate(T+4*Q);assert.equal(after.status,'calculated');assert.equal(after.value,Number((109/3).toFixed(8)));
});
test('discarded valid responses remain billed while duplicate unknown notifications cannot erase known cost',()=>{
  const e=createRunningCostEstimator();e.request({id:id(1),at:T});e.complete({id:id(1),at:T,reportedCostDollars:.06});e.unknown({id:id(1),at:T});
  cover(e,T+5000,T+3*Q);const v=e.estimate(T+3*Q);assert.equal(v.value,2);assert.equal(v.status,'calculated');
});
test('monitoring gaps, restart and malformed events use the baseline with honest incomplete coverage',()=>{
  const e=createRunningCostEstimator();e.heartbeat(T);e.heartbeat(T+Q);cover(e,T+Q+5000,T+3*Q);
  assert.equal(e.estimate(T+3*Q).status,'assumed');assert.equal(e.request({id:'private-secret',at:T+3*Q}),false);
  assert.equal(e.complete({id:id(99),at:T+3*Q,reportedCostDollars:.01}),false);
  assert.doesNotMatch(JSON.stringify(e.status(T+3*Q)),/private-secret/);
  const restart=createRunningCostEstimator();assert.equal(restart.estimate(T+3*Q).value,2);assert.equal(restart.estimate(T+3*Q).status,'assumed');
  assert.equal(e.heartbeat(T),false);assert.equal(e.estimate(T).fallbackReason,'clock_invalid');
});
