'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {WebSocket}=require('ws');
const {createServer}=require('../companion/server.cjs');
const Market=require('../extension/market.js');
const PublicRecords=require('../extension/public-records.js');

const BASE=Date.parse('2026-11-14T23:34:00Z');
const title='BTC 15 min · 6:30–6:45 PM EST';
const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
const iso=time=>new Date(time).toISOString();
function record(cycle,time=BASE,sourceTime=time){
  const at=iso(time),health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:iso(sourceTime)};
  const spot={price:'$63,800.00',observedAt:at,...health};
  return {type:'observation',at,observation:PublicRecords.sanitizeObservation({title,terms,window:terms.window,
    sourceUrl:'https://robinhood.com/events/synthetic-paired-runtime',observedAt:at,spotContext:spot,sourceHealth:health,
    acquisition:{generation:cycle.generation,cycleId:cycle.cycleId,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
    pairs:[{side:'YES',threshold:'63,713.28',condition:'or above',bid:59,ask:60},
      {side:'NO',threshold:'63,713.28',condition:'or above',bid:39,ask:40}]})};
}
function forecastResponse(){
  return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:0,input_tokens:100},answers:{
    action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},
    settlement_yes:{type:'noul',noul:.806},
    strength:{type:'score',score:7,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))},
  }}));
}
async function harness(t,{allowForecast=false,onForecast=null}={}){
  let time=BASE,calls=0;const requests=[];
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-paired-runtime-')),sockets=[];
  const id='m'.repeat(32),origin='chrome-extension://'+id;
  const server=createServer({extensionId:id,logFile:path.join(dir,'records.jsonl'),now:()=>time,
    fetchImpl:async(url,options)=>{calls++;assert.equal(allowForecast,true,'unexpected provider call');
      requests.push(JSON.parse(options.body));if(onForecast)await onForecast(calls);return forecastResponse();}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    for(const socket of sockets)socket.terminate();
    await new Promise(resolve=>server.close(resolve));
    const resolved=fs.realpathSync(dir);
    assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved),/^pmai-paired-runtime-/);
    fs.rmSync(resolved,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port;
  async function post(route,body){
    const response=await fetch(base+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  }
  async function get(route){return (await fetch(base+route,{headers:{Connection:'close'}})).json();}
  function connect(negotiated=false){
    const url=base.replace('http:','ws:')+'/observer';
    const socket=negotiated?new WebSocket(url,['pmai-observer-v1','instance-11111111-1111-4111-8111-111111111111'],{origin})
      :new WebSocket(url,{origin});
    const queue=[],waiters=[];
    sockets.push(socket);
    socket.on('message',bytes=>{const value=JSON.parse(bytes);if(waiters.length)waiters.shift()(value);else queue.push(value);});
    socket.on('error',()=>{});
    let revision=0;
    return {socket,next(){
      if(queue.length)return Promise.resolve(queue.shift());
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('observer cycle timeout')),3000);
        waiters.push(value=>{clearTimeout(timer);resolve(value);});
      });
    },ack(cycle,status='completed'){socket.send(JSON.stringify({type:'cycle',generation:cycle.generation,cycleId:cycle.cycleId,status}));},
      configure(intervalSeconds){socket.send(JSON.stringify({type:'sampling_interval',intervalSeconds,revision:++revision}));}};
  }
  async function until(predicate){
    for(let attempt=0;attempt<100;attempt++){
      const status=await get('/provider/status');if(predicate(status))return status;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('provider state did not reach the expected checkpoint');
  }
  return {post,get,connect,until,requests,calls:()=>calls,now:()=>time,advance:ms=>{time+=ms;},
    records:()=>fs.readFileSync(path.join(dir,'records.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse)};
}

test('Observer retains an age-eligible coherent pair through missed polls and clears it on expiry, reconnection and Stop',async t=>{
  const h=await harness(t),client=h.connect(true),cycle=await client.next();
  client.configure(3);
  const setting=await client.next();
  assert.equal(setting.type,'sampling_interval');assert.equal(setting.intervalSeconds,3);
  const captured=record(cycle,h.now());
  assert.equal((await h.post('/records',captured)).status,201);
  client.ack(cycle,'incomplete');
  client.configure(3);
  assert.equal((await client.next()).intervalSeconds,3);
  const assertPair=async (usable,age)=>{
    const snapshot=await h.get('/snapshot'),context=await h.get('/context');
    assert.equal(snapshot.liveUsable,usable,'snapshot');assert.equal(context.current.liveUsable,usable,'analysis context');
    assert.equal(snapshot.acquisition.capturedAt,captured.at);assert.equal(snapshot.ageMs,age);
    for(const side of ['YES','NO'])assert.equal(context.current.liveQuoteStatus[side].status,usable?'fresh':'stale');
  };
  h.advance(5000);await assertPair(true,5000);
  client.configure(1);assert.equal((await client.next()).intervalSeconds,1);await assertPair(true,5000);
  h.advance(1);await assertPair(false,5001);
  client.configure(3);assert.equal((await client.next()).intervalSeconds,3);await assertPair(true,5001);
  h.advance(9999);await assertPair(true,15000);
  h.advance(1);await assertPair(false,15001);
  client.configure(null);assert.equal((await client.next()).intervalSeconds,null);
  client.configure(3);assert.equal((await client.next()).intervalSeconds,3);await assertPair(false,15001);
  const replacement=h.connect(true),next=await replacement.next();
  assert.notEqual(next.generation,cycle.generation);
  assert.equal((await h.get('/snapshot')).liveUsable,false);
  assert.equal((await h.post('/records',captured)).status,409);
  assert.equal((await h.post('/records',record(next,h.now()))).status,201);
  assert.equal((await h.get('/snapshot')).liveUsable,true);
  await h.post('/collector',{active:false,commandId:1});
  assert.equal((await h.get('/snapshot')).liveUsable,false);
  assert.equal(h.calls(),0);
});

test('real HTTP records require an issued current WebSocket generation and expose paired live status',async t=>{
  const h=await harness(t),unknown={generation:'not-issued',cycleId:1};
  assert.deepEqual(await h.post('/records',record(unknown)),{status:409,body:{error:'superseded capture'}});
  const firstClient=h.connect(),first=await firstClient.next();
  assert.equal(first.type,'collect');
  assert.equal((await h.post('/records',record({...first,cycleId:first.cycleId+1}))).status,409);
  assert.equal((await h.post('/records',record(first))).status,201);
  const initial=await h.get('/snapshot');
  assert.equal(initial.liveUsable,true);assert.equal(initial.acquisition.generation,first.generation);
  const replacement=h.connect(),next=await replacement.next();
  assert.notEqual(next.generation,first.generation);
  assert.equal((await h.post('/records',record(first))).status,409);
  h.advance(1);
  assert.equal((await h.post('/records',record(next,h.now()))).status,201);
  const current=await h.get('/snapshot');
  assert.equal(current.liveUsable,true);assert.equal(current.observerConnection.generation,next.generation);
  assert.equal(current.acquisition.generation,next.generation);assert.equal(h.calls(),0);
});

test('atomic paired observation commits preserve healthy snapshots while incomplete recovery still advances standalone BTC',async t=>{
  const h=await harness(t),client=h.connect(),first=await client.next();
  assert.equal((await h.post('/records',record(first))).status,201);
  const initial=await h.get('/snapshot');assert.equal(initial.liveUsable,true);assert.equal(initial.safety.ready,true);
  h.advance(1000);const nextPromise=client.next();client.ack(first);const next=await nextPromise;
  const waiting=await h.get('/snapshot');assert.equal(waiting.liveUsable,true);assert.equal(waiting.safety.incidentId,null);
  const pair=record(next,h.now());pair.observation.spotContext.price='$63,811.00';
  assert.equal((await h.post('/records',pair)).status,201);
  const committed=await h.get('/snapshot');assert.equal(committed.liveUsable,true);assert.equal(committed.safety.ready,true);
  assert.equal(committed.safety.incidentId,null);assert.equal(committed.spotContext.price,'$63,811.00');
  assert.equal(committed.acquisition.spotReadAt,committed.spotContext.lastReadAt);
  const context=await h.get('/context');assert.equal(context.current.spotContext.price,'$63,811.00');
  assert.equal(context.priceHistory.lastMinuteSamples.at(-1).price,'$63,811.00','embedded BTC is archived without a duplicate spot record');
  h.advance(1000);const at=iso(h.now()),spot={...pair.observation.spotContext,price:'$63,822.00',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at};
  assert.equal((await h.post('/records',{type:'spot',at,spot})).status,201);
  const incomplete=await h.get('/snapshot');assert.equal(incomplete.spotContext.price,'$63,822.00');
  assert.equal(incomplete.spotContext.lastReadAt,at);assert.equal(incomplete.observedAt,pair.observation.observedAt);
  assert.equal(incomplete.liveUsable,false,'independent BTC cannot pretend to refresh an incomplete pair');
  assert.deepEqual(h.records().map(value=>value.type),['observation','observation','spot']);assert.equal(h.calls(),0);
});

test('configured production provider blocks missing and stalled source evidence even when historical snapshot is usable',async t=>{
  const h=await harness(t);
  await h.post('/provider/key',{key:'fake-paired-runtime-key',commandId:1});
  const missingStart=(await h.post('/provider/control',{action:'start',commandId:2})).body;
  assert.equal(missingStart.running,false);assert.equal(missingStart.state,'safety_paused');
  const legacy=record({generation:'unused',cycleId:1});
  delete legacy.observation.acquisition;delete legacy.observation.sourceHealth;
  for(const field of ['sourceStatus','lastReadAt','lastSourceUpdateAt'])delete legacy.observation.spotContext[field];
  assert.equal((await h.post('/records',legacy)).status,201);
  const historical=await h.get('/snapshot');assert.equal(historical.usable,true);assert.equal(historical.liveUsable,false);
  assert.equal((await h.post('/provider/tick',{})).body.status,'not_started');assert.equal(h.calls(),0);
  await h.post('/provider/control',{action:'stop',commandId:3});
  const client=h.connect(),cycle=await client.next();
  h.advance(1);
  assert.equal((await h.post('/records',record(cycle,h.now()))).status,201);
  assert.equal((await h.get('/snapshot')).liveUsable,true);
  h.advance(5001);
  assert.equal((await h.post('/records',record(cycle,h.now(),h.now()-5001))).status,201);
  const stalled=await h.get('/snapshot');assert.equal(stalled.usable,true);assert.equal(stalled.liveUsable,false);
  const staleStart=(await h.post('/provider/control',{action:'start',commandId:4})).body;
  assert.equal(staleStart.running,false);assert.equal(staleStart.state,'safety_paused');
  assert.equal((await h.post('/provider/tick',{})).body.status,'not_started');assert.equal(h.calls(),0);
});

test('Jev pause stops model requests while background paired cycles and observation continue',async t=>{
  const h=await harness(t,{allowForecast:true});
  await h.post('/provider/key',{key:'fake-paired-runtime-key',commandId:1});
  const client=h.connect(),first=await client.next();assert.equal(first.jevRunning,false);
  assert.equal(h.calls(),0);
  const empty={checkedAt:BASE,interval:{index:8,payoutProbability:.5}};
  assert.equal((await h.post('/records',{...record(first),matchedPayouts:empty})).status,201);
  assert.equal((await h.post('/provider/control',{action:'start',commandId:2})).body.running,true);
  assert.equal((await h.post('/provider/tick',{})).body.status,'forecast_recorded');
  const status=await h.until(status=>!!status.lastForecast&&!status.requestInFlight);assert.equal(h.calls(),1);
  assert.deepEqual(h.requests[0].state.entryIntervalEstimate,{index:8,payoutProbability:.5});
  assert.equal(h.requests[0].state.matchedPayouts.latest100.sample,null);
  assert.equal(status.lastForecast.probabilityYes,.806);
  assert.doesNotMatch(JSON.stringify(h.records()),/entryIntervalEstimate|payoutProbability|matchedPayouts/);
  assert.equal((await h.post('/provider/control',{action:'stop',commandId:3})).body.running,false);
  const nextPromise=client.next();client.ack(first);const next=await nextPromise;
  assert.equal(next.generation,first.generation);assert.equal(next.cycleId,first.cycleId+1);assert.equal(next.jevRunning,false);
  h.advance(1);
  assert.equal((await h.post('/records',record(next,h.now()))).status,201);
  const observed=await h.get('/snapshot');assert.equal(observed.liveUsable,true);assert.equal(observed.collector,'recent');
  assert.equal((await h.post('/provider/tick',{})).body.status,'not_started');assert.equal(h.calls(),1);
  await h.post('/provider/control',{action:'start',commandId:4});
  assert.equal((await h.post('/collector',{active:false,commandId:1,stopProvider:false})).body.status,'stopped');
  const heartbeatPromise=client.next();client.ack(next);const heartbeat=await heartbeatPromise;
  assert.equal(heartbeat.cycleId,next.cycleId+1);assert.equal(heartbeat.jevRunning,false);
  assert.equal((await h.get('/provider/status')).running,false);
  assert.equal((await h.get('/snapshot')).collector,'stopped');
  assert.equal((await h.post('/provider/tick',{})).body.status,'not_started');assert.equal(h.calls(),1);
});

test('every Jev request uses the completed newest cycle, never the preceding fresh pair',async t=>{
  const h=await harness(t,{allowForecast:true});
  await h.post('/provider/key',{key:'fake-paired-runtime-key',commandId:1});
  await h.post('/provider/settings',{intervalSeconds:1,screenshotEnabled:false,missingScanThreshold:2,roundLimit:0});
  const client=h.connect(),first=await client.next();assert.equal(h.calls(),0);
  const initial=record(first);
  initial.matchedPayouts={checkedAt:BASE,ledgerId:'PRIVATE_MARKER',fills:[{private:'PRIVATE_MARKER'}],
    interval:{index:8,payoutProbability:25/60,verified:30,simulated:30,groups:['PRIVATE_MARKER']},
    last14Days:{wins:2,losses:1,coverage:'complete',netCents:12345678},
    latest100:{wins:80,losses:20,coverage:'partial',profileScope:'PRIVATE_MARKER',evRate:.5}};
  assert.equal((await h.post('/records',initial)).status,201);
  assert.equal((await h.post('/provider/control',{action:'start',commandId:2})).body.running,true);
  assert.equal((await h.post('/provider/tick',{})).body.status,'forecast_recorded');
  await h.until(status=>status.lastForecast?.inputObservation.acquisition.cycleId===first.cycleId&&!status.requestInFlight);
  assert.equal(h.calls(),1);
  assert.deepEqual(h.requests[0].state.entryIntervalEstimate,{index:8,payoutProbability:25/60});
  assert.deepEqual(h.requests[0].state.matchedPayouts,{
    last14Days:{wins:2,losses:1,sample:3,actualRate:2/3,coverage:'complete'},
    latest100:{wins:80,losses:20,sample:100,actualRate:.8,coverage:'partial'}});
  assert.doesNotMatch(JSON.stringify(h.requests),/PRIVATE_MARKER|ledgerId|profileScope|12345678|evRate/);
  for(const result of [h.records(),await h.get('/snapshot'),await h.get('/context'),await h.get('/provider/status')]){
    assert.doesNotMatch(JSON.stringify(result),/matchedPayouts|PRIVATE_MARKER|12345678/);
  }
  h.advance(1000);
  const nextPromise=client.next();client.ack(first);const next=await nextPromise;
  assert.equal(h.now()-Date.parse(initial.observation.observedAt),1000,'previous pair is still fresh by age');
  assert.equal(h.calls(),1,'issuing a capture must not start a model request');
  assert.equal((await h.get('/snapshot')).liveUsable,true,'previous pair still passes age-based source freshness');
  assert.equal((await h.post('/provider/tick',{})).body.status,'waiting_for_current_data');assert.equal(h.calls(),1);
  assert.equal((await h.post('/records',initial)).status,200,'late previous-cycle duplicate remains archival only');
  assert.equal(h.calls(),1,'archival acceptance cannot authorize a provider request');
  const latest=record(next,h.now());latest.observation.spotContext.price='$63,811.00';
  latest.observation.pairs[0]={...latest.observation.pairs[0],bid:61,ask:62};
  latest.observation.pairs[1]={...latest.observation.pairs[1],bid:37,ask:38};
  assert.equal((await h.post('/records',latest)).status,201);
  await h.until(status=>status.lastForecast?.inputObservation.acquisition.cycleId===next.cycleId&&!status.requestInFlight);
  assert.equal(h.calls(),2);
  const packet=h.requests[1].state;
  const unknown={wins:null,losses:null,sample:null,actualRate:null,coverage:'unknown'};
  assert.deepEqual(packet.matchedPayouts,{last14Days:unknown,latest100:unknown});
  assert.equal(packet.entryIntervalEstimate,undefined);
  assert.equal(packet.asOf,iso(h.now()));assert.equal(packet.current.spotContext.price,'$63,811.00');
  assert.deepEqual(packet.current.observation.pairs.map(({side,bid,ask})=>({side,bid,ask})),
    [{side:'YES',bid:61,ask:62},{side:'NO',bid:37,ask:38}]);
  assert.equal(packet.current.observation.acquisition.generation,next.generation);
  assert.equal(packet.current.observation.acquisition.cycleId,next.cycleId);
  assert.equal((await h.post('/records',latest)).status,200);
  assert.equal((await h.post('/provider/tick',{})).body.status,'waiting_for_current_data');assert.equal(h.calls(),2,'consumed capture must not replay a request');
  h.advance(1000);
  assert.equal((await h.post('/records',latest)).status,200);
  assert.equal((await h.get('/provider/status')).requestInFlight,false);
  assert.equal(h.calls(),2,'duplicate data cannot replay a request even when the model interval is due');
  assert.equal((await h.post('/provider/tick',{})).body.status,'waiting_for_current_data');
  assert.equal(h.calls(),2,'manual checks need a new capture even when the model interval is due');
  const closed=new Promise(resolve=>client.socket.once('close',resolve));client.socket.close();await closed;
  assert.equal((await h.post('/provider/tick',{})).body.status,'not_started');
  assert.equal((await h.get('/provider/status')).state,'safety_paused');
  assert.equal(h.calls(),2,'a disconnected generation cannot authorize another request');
});

test('a delayed queued observation is archived after the next cycle without renewing time or authorizing Jev',async t=>{
  const h=await harness(t);
  await h.post('/provider/key',{key:'fake-delayed-record-key',commandId:1});
  const client=h.connect(),first=await client.next(),queued=record(first);
  assert.equal((await h.post('/records',{type:'spot',at:queued.at,spot:queued.observation.spotContext})).status,201);
  h.advance(1000);const nextPromise=client.next();client.ack(first);const second=await nextPromise;
  assert.equal((await h.post('/records',queued)).status,201,'the spot-first queue cannot lose its event when a new cycle is issued');
  assert.equal((await h.get('/snapshot')).observedAt,queued.observation.observedAt);
  assert.equal((await h.post('/provider/control',{action:'start',commandId:2})).body.running,true);
  assert.equal((await h.post('/provider/tick',{})).body.status,'waiting_for_current_data');assert.equal(h.calls(),0);
  await h.post('/provider/control',{action:'stop',commandId:3});
  const latest=record(second,h.now());latest.observation.spotContext.price='$63,811.00';
  assert.equal((await h.post('/records',latest)).status,201);
  // The transport rejects an ACK at five seconds even if its timer hasn't run.
  // Keep the socket current while aging the queued observation by six seconds.
  h.advance(4000);const thirdPromise=client.next();client.ack(second);await thirdPromise;
  h.advance(2000);
  const older=record(first,BASE+100);
  assert.equal((await h.post('/records',older)).status,201);
  const after=await h.get('/snapshot');
  assert.equal(after.observedAt,latest.observation.observedAt);assert.equal(after.spotContext.observedAt,latest.observation.spotContext.observedAt);
  assert.equal(after.spotContext.price,'$63,811.00');assert.equal(after.liveUsable,false);
  const archived=h.records().find(value=>value.type==='observation'&&value.observation.observedAt===older.observation.observedAt);
  assert.equal(archived.observation.sourceHealth.lastReadAt,iso(BASE+100));
  assert.equal(archived.observation.sourceHealth.lastSourceUpdateAt,iso(BASE+100));assert.equal(archived.evidenceReceivedAt,iso(h.now()));
  await h.post('/provider/control',{action:'start',commandId:4});
  assert.equal((await h.post('/provider/tick',{})).body.status,'not_started');assert.equal(h.calls(),0);
  h.advance(24000);assert.equal((await h.post('/records',queued)).status,409,'archive acceptance expires thirty seconds after issue');
});

test('lower issued cycles are archive-only even with equal or later event and spot timestamps',async t=>{
  const h=await harness(t),client=h.connect(),first=await client.next();
  const secondPromise=client.next();client.ack(first);const second=await secondPromise;
  const latest=record(second);latest.observation.pairs[0]={...latest.observation.pairs[0],bid:61,ask:62};
  latest.observation.spotContext.price='$63,811.00';
  assert.equal((await h.post('/records',latest)).status,201);
  for(const offset of [0,1]){
    h.advance(offset);const older=record(first,BASE+offset);older.observation.spotContext.price='$63,700.00';
    assert.equal((await h.post('/records',older)).status,201);
    const snapshot=await h.get('/snapshot');
    assert.equal(snapshot.acquisition.cycleId,second.cycleId);assert.equal(snapshot.observedAt,iso(BASE));
    assert.equal(snapshot.quoteStatus.YES.ask,62);assert.equal(snapshot.spotContext.price,'$63,811.00');
    assert.equal(snapshot.spotContext.observedAt,iso(BASE));assert.equal(snapshot.liveUsable,true);
  }
  const records=h.records().filter(value=>value.type==='observation');
  assert.deepEqual(records.map(value=>value.observation.acquisition.cycleId),[second.cycleId,first.cycleId,first.cycleId]);
  assert.equal(records.at(-1).observation.observedAt,iso(BASE+1));assert.equal(h.calls(),0);
});

test('a busy Jev request creates no capture backlog and the next request uses the newest completed cycle',async t=>{
  let release;
  t.after(()=>release?.());
  const h=await harness(t,{allowForecast:true,onForecast:call=>call===1?new Promise(resolve=>{release=resolve;}):undefined});
  await h.post('/provider/key',{key:'fake-paired-runtime-key',commandId:1});
  await h.post('/provider/settings',{intervalSeconds:1,screenshotEnabled:false,missingScanThreshold:2,roundLimit:0});
  const client=h.connect(),first=await client.next();
  assert.equal((await h.post('/records',record(first))).status,201);
  assert.equal((await h.post('/provider/control',{action:'start',commandId:2})).body.running,true);
  const pending=h.post('/provider/tick',{});
  await h.until(status=>status.requestInFlight);assert.equal(h.calls(),1);
  h.advance(1000);const secondPromise=client.next();client.ack(first);const second=await secondPromise;
  const skipped=record(second,h.now());skipped.observation.spotContext.price='$63,822.00';
  assert.equal((await h.post('/records',skipped)).status,201);assert.equal(h.calls(),1);
  release();await pending;await h.until(status=>!status.requestInFlight);assert.equal(h.calls(),1,'busy capture is not queued for later replay');
  h.advance(1000);const thirdPromise=client.next();client.ack(second);const third=await thirdPromise;
  assert.equal(h.calls(),1);
  const current=record(third,h.now());current.observation.spotContext.price='$63,833.00';
  assert.equal((await h.post('/records',current)).status,201);
  await h.until(status=>status.lastForecast?.inputObservation.acquisition.cycleId===third.cycleId&&!status.requestInFlight);
  assert.equal(h.calls(),2);assert.equal(h.requests[1].state.current.spotContext.price,'$63,833.00');
  assert.deepEqual(h.requests.map(request=>request.state.current.observation.acquisition.cycleId),[first.cycleId,third.cycleId]);
});
