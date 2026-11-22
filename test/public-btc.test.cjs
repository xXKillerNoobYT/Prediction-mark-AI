'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createPublicBtcReader,PAIR_ID,QUOTE_URL}=require('../companion/public-btc.cjs');
const T=Date.parse('2026-11-15T22:01:00Z');
const body=(changes={})=>({results:[{id:PAIR_ID,symbol:'BTCUSD',mark_price:'60001.257',updated_at:new Date(T-500).toISOString(),...changes}]});
const response=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});

test('public BTC validates a fixed public source and preserves the upstream clock even when price stays unchanged',async()=>{
  let now=T,calls=0,upstreamAt=T-500;
  const reader=createPublicBtcReader({now:()=>now,fetchImpl:async(url,options)=>{
    calls++;assert.equal(url,QUOTE_URL);assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');
    assert.deepEqual(options.headers,{Accept:'application/json'});return response(body({updated_at:new Date(upstreamAt).toISOString()}));
  }});
  const first=await reader.read();assert.equal(first.status,'fresh');assert.equal(first.spot.price,'$60,001.26');
  assert.equal(first.spot.lastSourceUpdateAt,new Date(T-500).toISOString());
  now+=800;const cached=await reader.read();assert.equal(calls,1);
  assert.equal(cached.spot.observedAt,new Date(now).toISOString());assert.equal(cached.spot.lastSourceUpdateAt,first.spot.lastSourceUpdateAt);
  for(const offset of [1000,2000]){
    now=T+offset;const unchanged=await reader.read();assert.equal(unchanged.status,'fresh');
    assert.equal(unchanged.spot.price,first.spot.price);assert.equal(unchanged.spot.lastSourceUpdateAt,first.spot.lastSourceUpdateAt);
    assert.equal(unchanged.spot.sourceEvidence.sourceUpdatedAt,first.spot.sourceEvidence.sourceUpdatedAt);
    assert.equal(unchanged.spot.sourceEvidence.receivedAt,new Date(now).toISOString());
  }
  assert.equal(calls,3,'one real response at zero, one and two seconds');
  now=T+4499;assert.equal((await reader.read()).status,'fresh');
  now=T+4500;const stale=await reader.read();assert.equal(stale.status,'unavailable');assert.equal(stale.spot,null);
  now=T+6000;upstreamAt=now-500;const heartbeat=await reader.read();assert.equal(heartbeat.status,'fresh');
  assert.equal(heartbeat.spot.price,first.spot.price);assert.equal(heartbeat.spot.lastSourceUpdateAt,new Date(upstreamAt).toISOString());
  assert.equal(first.spot.lastSourceUpdateAt,new Date(T-500).toISOString(),'a later response never rewrites historical source time');
});

test('concurrent BTC reads share one request and never return arbitrary response fields',async()=>{
  let release,calls=0;const gate=new Promise(r=>{release=r;});
  const reader=createPublicBtcReader({now:()=>T,fetchImpl:async()=>{calls++;await gate;return response({...body(),accountBalance:'excluded'});}});
  const first=reader.read(),second=reader.read();assert.equal(calls,1);release();
  const values=await Promise.all([first,second]);assert.equal(values[0].status,'fresh');assert.deepEqual(values[0],values[1]);
  assert.doesNotMatch(JSON.stringify(values),/accountBalance|excluded/);
});

test('wrong identity, invalid price, future and stale timestamps fail closed',async()=>{
  for(const change of [{id:'wrong'},{symbol:'ETHUSD'},{mark_price:'0'},{mark_price:'NaN'},
    {updated_at:new Date(T+1).toISOString()},{updated_at:new Date(T-5000).toISOString()}]){
    const reader=createPublicBtcReader({now:()=>T,fetchImpl:async()=>response(body(change))});
    assert.equal((await reader.read()).spot,null);
  }
});

test('failed BTC requests back off and strip raw error text',async()=>{
  let now=T,calls=0;const reader=createPublicBtcReader({now:()=>now,fetchImpl:async()=>{calls++;throw Error('private failure text');}});
  const first=await reader.read();assert.equal(first.reason,'request_failed');
  now+=1999;await reader.read();assert.equal(calls,1);now++;await reader.read();assert.equal(calls,2);
  assert.doesNotMatch(JSON.stringify(first),/private/);
});

test('oversized, non-JSON and unsuccessful responses cannot become a BTC quote',async()=>{
  for(const value of [new Response('x'.repeat(16385),{headers:{'content-type':'application/json'}}),
    new Response(JSON.stringify(body()),{headers:{'content-type':'text/html'}}),new Response('',{status:429})]){
    const reader=createPublicBtcReader({now:()=>T,fetchImpl:async()=>value});assert.equal((await reader.read()).spot,null);
  }
});

test('an older upstream quote cannot replace a newer cached BTC observation',async()=>{
  let now=T,calls=0;const reader=createPublicBtcReader({now:()=>now,fetchImpl:async()=>response(body({updated_at:new Date(T-(calls++?1000:100)).toISOString()}))});
  const first=await reader.read();now+=1000;const second=await reader.read();
  assert.equal(second.spot.lastSourceUpdateAt,first.spot.lastSourceUpdateAt);
  assert.equal(second.spot.sourceEvidence.receivedAt,first.spot.sourceEvidence.receivedAt);
});
