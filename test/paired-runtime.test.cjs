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
async function harness(t,{allowForecast=false}={}){
  let time=BASE,calls=0;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-paired-runtime-')),sockets=[];
  const id='m'.repeat(32),origin='chrome-extension://'+id;
  const server=createServer({extensionId:id,logFile:path.join(dir,'records.jsonl'),now:()=>time,
    fetchImpl:async()=>{calls++;assert.equal(allowForecast,true,'unexpected provider call');return forecastResponse();}});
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
  function connect(){
    const socket=new WebSocket(base.replace('http:','ws:')+'/observer',{origin}),queue=[],waiters=[];
    sockets.push(socket);
    socket.on('message',bytes=>{const value=JSON.parse(bytes);if(waiters.length)waiters.shift()(value);else queue.push(value);});
    socket.on('error',()=>{});
    return {socket,next(){
      if(queue.length)return Promise.resolve(queue.shift());
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('observer cycle timeout')),3000);
        waiters.push(value=>{clearTimeout(timer);resolve(value);});
      });
    },ack(cycle){socket.send(JSON.stringify({type:'cycle',generation:cycle.generation,cycleId:cycle.cycleId,status:'completed'}));}};
  }
  return {post,get,connect,calls:()=>calls,now:()=>time,advance:ms=>{time+=ms;}};
}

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

test('configured production provider blocks missing and stalled source evidence even when historical snapshot is usable',async t=>{
  const h=await harness(t);
  await h.post('/provider/key',{key:'fake-paired-runtime-key',commandId:1});
  assert.equal((await h.post('/provider/control',{action:'start',commandId:2})).body.running,true);
  const legacy=record({generation:'unused',cycleId:1});
  delete legacy.observation.acquisition;delete legacy.observation.sourceHealth;
  for(const field of ['sourceStatus','lastReadAt','lastSourceUpdateAt'])delete legacy.observation.spotContext[field];
  assert.equal((await h.post('/records',legacy)).status,201);
  const historical=await h.get('/snapshot');assert.equal(historical.usable,true);assert.equal(historical.liveUsable,false);
  assert.equal((await h.post('/provider/tick',{})).body.status,'waiting_for_current_data');assert.equal(h.calls(),0);
  const client=h.connect(),cycle=await client.next();
  h.advance(1);
  assert.equal((await h.post('/records',record(cycle,h.now()))).status,201);
  assert.equal((await h.get('/snapshot')).liveUsable,true);
  h.advance(5000);
  assert.equal((await h.post('/records',record(cycle,h.now(),h.now()-5000))).status,201);
  const stalled=await h.get('/snapshot');assert.equal(stalled.usable,true);assert.equal(stalled.liveUsable,false);
  assert.equal((await h.post('/provider/tick',{})).body.status,'waiting_for_current_data');assert.equal(h.calls(),0);
});

test('Jev pause stops model requests while background paired cycles and observation continue',async t=>{
  const h=await harness(t,{allowForecast:true});
  await h.post('/provider/key',{key:'fake-paired-runtime-key',commandId:1});
  await h.post('/provider/control',{action:'start',commandId:2});
  const client=h.connect(),first=await client.next();assert.equal(first.jevRunning,true);
  assert.equal((await h.post('/records',record(first))).status,201);
  assert.equal((await h.post('/provider/tick',{})).body.status,'forecast_recorded');assert.equal(h.calls(),1);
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
