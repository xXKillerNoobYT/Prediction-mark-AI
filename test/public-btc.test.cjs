'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createPublicBtcReader,PAIR_ID,QUOTE_URL}=require('../companion/public-btc.cjs');
const T=Date.parse('2026-11-15T22:01:00Z');
const body=(changes={})=>({results:[{id:PAIR_ID,symbol:'BTCUSD',mark_price:'60001.257',updated_at:new Date(T-500).toISOString(),...changes}]});
const response=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
const flush=()=>new Promise(setImmediate);
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
function streamed(gate,{oversized=false}={}){
  let read=false,canceled=0,released=0;
  const reader={async read(){if(read)return {done:true};read=true;return oversized?{done:false,value:Buffer.alloc(16385)}:gate.promise;},
    cancel(){canceled++;return new Promise(()=>{});},releaseLock(){released++;}};
  return {response:{ok:true,redirected:false,url:QUOTE_URL,headers:new Headers({'content-type':'application/json'}),body:{getReader:()=>reader}},
    canceled:()=>canceled,released:()=>released};
}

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

test('BTC stale heartbeat does not prolong an outage once the genuine source advances',async()=>{
  let now=T,updated=T-500,calls=0;
  const reader=createPublicBtcReader({now:()=>now,fetchImpl:async()=>{
    calls++;return response(body({updated_at:new Date(updated).toISOString()}));
  }});
  const initial=await reader.read();
  for(let i=0;i<7;i++){
    now=T+4500+i*1000;
    assert.deepEqual(await reader.read(),{status:'unavailable',reason:'source_stale',spot:null});
    now+=999;await reader.read();assert.equal(calls,i+2);
  }
  now++;updated=now-100;
  const fresh=await reader.read();assert.equal(fresh.status,'fresh');assert.equal(calls,9);
  assert.equal(fresh.spot.lastSourceUpdateAt,new Date(updated).toISOString());
  assert.equal(initial.spot.lastSourceUpdateAt,new Date(T-500).toISOString());
  now+=1000;updated=now+100;await reader.read();now+=1000;await reader.read();assert.equal(calls,10);
});

test('expired BTC responses require an exact same-time price for the ordinary cadence',async()=>{
  for(const [mark,offset,reason] of [
    ['80000',0,'conflicting_quote'],['90000.000000000000000001',0,'conflicting_quote'],
    ['90000',-1,'source_regressed'],['090000.000',0,'source_stale'],['80000',1,'source_stale']
  ]){
    let now=T,calls=0;
    const reader=createPublicBtcReader({now:()=>now,fetchImpl:async()=>{
      calls++;
      const stamp=calls===1?T:calls===2?T+offset:now-10;
      return response(body({mark_price:calls===1?'90000':mark,updated_at:new Date(stamp).toISOString()}));
    }});
    const initial=await reader.read();assert.equal(initial.spot.price,'$90,000.00');
    assert.doesNotMatch(JSON.stringify(initial),/priceKey|mark_price/);
    now=T+10000;
    const rejected=await reader.read();
    now+=1000;const next=await reader.read();
    assert.equal(calls,reason==='source_stale'?3:2,mark);
    assert.deepEqual(rejected,{status:'unavailable',reason,spot:null});
    if(reason==='source_stale')assert.equal(next.status,'fresh');
    else{
      assert.deepEqual(next,rejected);now+=1000;
      assert.equal((await reader.read()).status,'fresh');assert.equal(calls,3);
    }
  }
});

test('cold expired BTC polls penalize conflicts and regressions without supplying prices',async()=>{
  for(const change of ['equal','conflict','regression','newer']){
    let now=T,calls=0,mark='90000',stamp=T-10000;
    const reader=createPublicBtcReader({now:()=>now,fetchImpl:async()=>{
      calls++;return response(body({mark_price:mark,updated_at:new Date(stamp).toISOString()}));
    }});
    assert.equal((await reader.read()).spot,null);
    now+=1000;mark=change==='conflict'?'90000.000000000000000001':'090000.000';
    if(change==='regression')stamp-=10000;
    if(change==='newer')stamp+=1000;
    const second=await reader.read();assert.equal(second.spot,null);assert.equal(calls,2);
    const penalized=change==='conflict'||change==='regression';
    now+=1000;stamp=now-10;mark='81000';const third=await reader.read();
    assert.equal(calls,penalized?2:3,change);
    if(penalized){assert.deepEqual(third,second);now+=1000;}
    const fresh=penalized?await reader.read():third;
    assert.equal(fresh.spot.price,'$81,000.00');assert.equal(fresh.spot.lastSourceUpdateAt,new Date(stamp).toISOString());
  }
});

test('fresh same-clock BTC contradictions quarantine both versions until a newer source update',async()=>{
  for(const second of ['80000','90000.000000000000000001']){
    let now=T,stamp=T,price='90000',calls=0;
    const reader=createPublicBtcReader({now:()=>now,fetchImpl:async()=>{
      calls++;return response(body({mark_price:price,updated_at:new Date(stamp).toISOString()}));
    }});
    const first=await reader.read();assert.equal(first.spot.price,'$90,000.00');
    now+=1000;price=second;
    const blocked={status:'unavailable',reason:'conflicting_quote',spot:null};
    assert.deepEqual(await reader.read(),blocked);
    now+=1000;price='90000.0';assert.deepEqual(await reader.read(),blocked);assert.equal(calls,2);
    now+=1000;assert.deepEqual(await reader.read(),blocked);assert.equal(calls,3);
    now+=4000;stamp=now-100;price='81000';
    const recovered=await reader.read();
    assert.equal(recovered.spot.price,'$81,000.00');assert.equal(recovered.spot.lastSourceUpdateAt,new Date(stamp).toISOString());
    assert.equal(first.spot.price,'$90,000.00');assert.equal(first.spot.lastSourceUpdateAt,new Date(T).toISOString());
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

for(const kind of ['fetch','body'])for(const completion of ['during','after'])test('public BTC hard deadline fences late '+kind+' work '+completion+' its retry',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let now=T,calls=0,signal,value;
  const old=deferred(),next=deferred(),lateBody=streamed(old);
  const reader=createPublicBtcReader({now:()=>now,fetchImpl:async(url,options)=>{
    calls++;signal=options.signal;return calls===1?(kind==='fetch'?old.promise:lateBody.response):next.promise;
  }});
  const first=reader.read().then(result=>{value=result;return result;}),peer=reader.read();await flush();
  now+=1999;t.mock.timers.tick(1999);await flush();assert.equal(value,undefined);
  now++;t.mock.timers.tick(1);await flush();
  assert.equal(value?.status,'unavailable');assert.equal(value.reason,'request_timeout');assert.equal(signal.aborted,true);
  assert.deepEqual(await peer,value);assert.equal(calls,1);
  if(kind==='body')assert.ok(lateBody.canceled()>0,'body cancellation is attempted without awaiting an uncooperative cancel');
  now=T+3999;assert.equal((await reader.read()).status,'unavailable');assert.equal(calls,1);
  now++;let retriedValue;const retry=reader.read().then(result=>{retriedValue=result;return result;});await flush();assert.equal(calls,2);
  const oldQuote=body({mark_price:'90000',updated_at:new Date(now-1).toISOString()});
  const finishOld=()=>kind==='fetch'?old.resolve(response(oldQuote)):old.resolve({done:false,value:Buffer.from(JSON.stringify(oldQuote))});
  if(completion==='during'){finishOld();await flush();assert.equal(retriedValue,undefined,'retired completion cannot settle the newer request');}
  const retryPeer=reader.read();await flush();assert.equal(calls,2,'retired completion cannot clear the newer pending task');
  next.resolve(response(body({mark_price:'60002',updated_at:new Date(now-100).toISOString()})));
  const result=await retry;assert.equal(result.status,'fresh');assert.equal(result.spot.price,'$60,002.00');
  if(completion==='after'){finishOld();await flush();}
  assert.deepEqual(await retryPeer,result);assert.equal((await reader.read()).spot.price,'$60,002.00');
  assert.equal(calls,2,'a late old completion cannot reset the new cache or its refresh cadence');
  assert.equal(result.spot.lastSourceUpdateAt,new Date(T+3900).toISOString());
  assert.equal(result.spot.sourceEvidence.receivedAt,new Date(T+4000).toISOString());await first;
});

test('public BTC fetch and body share one total two-second deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let now=T,value;const headers=deferred(),chunk=deferred(),stream=streamed(chunk);
  const reader=createPublicBtcReader({now:()=>now,fetchImpl:()=>headers.promise});
  const read=reader.read().then(result=>{value=result;});await flush();
  now+=1500;t.mock.timers.tick(1500);headers.resolve(stream.response);await flush();
  now+=499;t.mock.timers.tick(499);await flush();assert.equal(value,undefined);
  now++;t.mock.timers.tick(1);await flush();assert.equal(value?.status,'unavailable');assert.equal(value.reason,'request_timeout');
  chunk.resolve({done:true});await read;await flush();assert.ok(stream.released()>0);
});

test('oversized BTC body does not await an uncooperative cancellation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let value;const stream=streamed(deferred(),{oversized:true});
  const reader=createPublicBtcReader({now:()=>T,fetchImpl:async()=>stream.response});
  const read=reader.read().then(result=>{value=result;});await flush();
  assert.equal(value?.status,'unavailable');assert.equal(value.reason,'body_too_large');assert.ok(stream.canceled()>0);
  assert.ok(stream.released()>0);await read;
});

test('normal fetch abortion settles as a sanitized timeout and a later authentic heartbeat recovers',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let now=T,calls=0;
  const reader=createPublicBtcReader({now:()=>now,fetchImpl:(url,options)=>{
    calls++;if(calls>1)return Promise.resolve(response(body({updated_at:new Date(now-100).toISOString()})));
    return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Error('PRIVATE_ABORT_CANARY')),{once:true}));
  }});
  const first=reader.read();await flush();now+=2000;t.mock.timers.tick(2000);const timed=await first;
  assert.deepEqual(timed,{status:'unavailable',reason:'request_timeout',spot:null});assert.doesNotMatch(JSON.stringify(timed),/PRIVATE/);
  now+=2000;const recovered=await reader.read();assert.equal(recovered.status,'fresh');assert.equal(calls,2);
  assert.equal(recovered.spot.price,'$60,001.26');assert.equal(recovered.spot.sourceEvidence.sourceUpdatedAt,new Date(now-100).toISOString());
});

test('timeout retains only a still-fresh cached quote and never renews its genuine source or receipt time',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let now=T,calls=0;
  const reader=createPublicBtcReader({now:()=>now,fetchImpl:async()=>++calls===1?response(body()):new Promise(()=>{})});
  const original=await reader.read();now+=1000;const refresh=reader.read();await flush();
  now+=2000;t.mock.timers.tick(2000);const cached=await refresh;
  assert.equal(cached.status,'fresh');assert.equal(cached.spot.lastSourceUpdateAt,original.spot.lastSourceUpdateAt);
  assert.equal(cached.spot.sourceEvidence.receivedAt,original.spot.sourceEvidence.receivedAt);
  now=T+4500;const expired=await reader.read();assert.deepEqual(expired,{status:'unavailable',reason:'source_stale',spot:null});
  assert.equal(calls,2);
});
