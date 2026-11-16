'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createKeyCostStudy}=require('../companion/key-cost-study.cjs');
const BASE=Date.parse('2026-11-16T12:00:00Z');
const totals=(calls,reportedCost)=>({calls,reportedCost,requestInFlight:false,unknownBillingEvents:0});
test('key cost study reconciles start/end usage without confusing trading PnL or printing account metadata',async()=>{
  let time=BASE,reads=0;const study=createKeyCostStudy({now:()=>time,readUsage:async()=>({status:'known',usageDollars:reads++?1.187:1,
    observedAt:new Date(time).toISOString(),label:'PRIVATE_CANARY',key:'PRIVATE_CANARY',balance:500})});
  await study.begin('1',totals(100,.5));time+=8*900000;
  const value=await study.end('1',totals(340,.687));
  assert.equal(reads,2);assert.ok(Math.abs(value.keyUsageDeltaDollars-.187)<1e-10);assert.equal(value.requestDelta,240);
  assert.equal(value.reconciled,true);assert.equal(value.keyUsageDeltaObserved,true);assert.equal(value.billingVerified,false);assert.match(value.attribution,/whole_key/);
  assert.doesNotMatch(JSON.stringify(value),/PRIVATE_CANARY|balance|tradingPnl/);
  await study.end('1',{calls:400,reportedCost:1});assert.equal(reads,2);
});
test('unknown bills, decreasing key usage and another app using the key never become a reconciled zero',async()=>{
  for(const mode of ['unknown','decreased','other_app']){
    let i=0;const study=createKeyCostStudy({now:()=>BASE,readUsage:async()=>mode==='unknown'?{status:'unknown'}:
      {status:'known',usageDollars:i++===0?2:mode==='decreased'?1:3,observedAt:new Date(BASE).toISOString()}});
    await study.begin('2',{calls:0,reportedCost:0});const value=await study.end('2',{calls:1,reportedCost:.1});
    assert.equal(value.reconciled,false);assert.equal(value.keyUsageDeltaObserved,mode==='other_app');assert.equal(value.billingVerified,false);
    assert.equal(value.keyUsageDeltaDollars,mode==='other_app'?1:null);
  }
});
test('a key replacement or a newer study invalidates a late baseline result',async()=>{
  let release;const study=createKeyCostStudy({now:()=>BASE,readUsage:()=>new Promise(resolve=>{release=resolve;})});
  const old=study.begin('3',{calls:0,reportedCost:0});await new Promise(setImmediate);study.invalidate();
  release({status:'known',usageDollars:2,observedAt:new Date(BASE).toISOString()});await old;
  assert.equal(study.status().state,'invalidated');assert.equal(study.status().keyUsageDeltaDollars,null);
});
test('begin coalesces and Stop during the baseline finishes only that original study',async()=>{
  let release,reads=0;const study=createKeyCostStudy({now:()=>BASE,readUsage:()=>++reads===1?new Promise(r=>{release=r;}):
    {status:'known',usageDollars:1.1,observedAt:new Date(BASE).toISOString()}});
  const a=study.begin('4',totals(0,0)),b=study.begin('4',totals(0,0));assert.equal(a,b);
  const afterBaseline=a.then(()=>study.end('4',totals(1,.1)));
  await new Promise(setImmediate);const stopped=study.end('4',totals(1,.1));
  assert.equal(study.end('4',totals(1,.1)),stopped);
  release({status:'known',usageDollars:1,observedAt:new Date(BASE).toISOString()});await Promise.all([stopped,afterBaseline]);
  assert.equal(reads,2);assert.equal(study.status().state,'completed');assert.equal(study.status().reconciled,true);
});
test('an unresponsive usage reader times out without blocking a session forever',async()=>{
  const study=createKeyCostStudy({now:()=>BASE,timeoutMs:5,readUsage:()=>new Promise(()=>{})});
  assert.equal((await study.begin('5',{calls:0,reportedCost:0})).reason,'baseline_unavailable');
  assert.equal((await study.end('5',{calls:0,reportedCost:0})).keyUsageDeltaDollars,null);
});

test('zero key delta during unknown or in-flight billing remains incomplete rather than a verified free run',async()=>{
  for(const change of [{requestInFlight:true},{unknownBillingEvents:1}]){
    const study=createKeyCostStudy({now:()=>BASE,readUsage:async()=>({status:'known',usageDollars:1,observedAt:new Date(BASE).toISOString()})});
    await study.begin('6',totals(0,0));const value=await study.end('6',{...totals(1,0),...change});
    assert.equal(value.keyUsageDeltaDollars,0);assert.equal(value.reconciled,false);assert.equal(value.chargesMayBePending,true);
    assert.equal(value.reason,'charges_may_be_pending');assert.equal(value.billingVerified,false);
  }
});

test('decreasing or absent local receipt counters cannot reconcile even when the key delta is zero',async()=>{
  for(const end of [{...totals(0,1),unknownBillingEvents:1}, {...totals(10,1),unknownBillingEvents:0}, {...totals(10,.5),unknownBillingEvents:1},{}]){
    const study=createKeyCostStudy({now:()=>BASE,readUsage:async()=>({status:'known',usageDollars:1,observedAt:new Date(BASE).toISOString()})});
    await study.begin('7',{...totals(10,1),unknownBillingEvents:1});const value=await study.end('7',end);
    assert.equal(value.keyUsageDeltaDollars,0);assert.equal(value.reconciled,false);assert.equal(value.chargesMayBePending,true);
  }
});
