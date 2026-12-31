'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {randomUUID}=require('node:crypto');
const {WebSocket}=require('ws');
const {DatabaseSync}=require('node:sqlite');
const {createServer}=require('../companion/server.cjs');
const {forecastRequest}=require('../companion/forecast.cjs');
const {roundKey}=require('../extension/market.js');

const iso=ms=>new Date(ms).toISOString();
const start=Date.parse('2026-11-14T23:15:00Z'), end=start+900000;
const window={start:iso(start),end:iso(end)};
const threshold='100.00', sourceUrl='https://robinhood.com/events/chart-only-fixture';
const instrumentId='22222222-2222-4222-8222-222222222222';
const average=minute=>"the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:"+minute+' PM EST on November 14, 2026';
const condition='If '+average(30)+' is at least '+average(15)+', then the market resolves to Yes.';

function eventFor(at) {
  const observedAt=iso(at), sourceHealth={lastReadAt:observedAt,lastSourceUpdateAt:observedAt,sourceStatus:'fresh'};
  const quoteEvidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId,symbol:'KXBTC15M-26NOV141830-30',sourceUrl,roundKey:roundKey(window,threshold,sourceUrl),quoteState:'inactive',
    eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',
    sourceUpdatedAt:observedAt,receivedAt:observedAt,validatedAt:observedAt,identityVerifiedAt:observedAt,metadataReceivedAt:observedAt};
  return {sourceUrl,title:'BTC 15 min · 6:15–6:30 PM EST',window,terms:{threshold,condition},exchangeContractId:instrumentId,
    observedAt,sourceHealth,pairs:['YES','NO'].map(side=>({side,threshold,condition:'or above',bid:49,ask:51,observedAt,
      thresholdProvenance:'About',provenance:'companion-public-book',quoteEvidence}))};
}

async function fixture(t) {
  let now=start+450000, outbound=0;
  const extensionId='c'.repeat(32),origin='chrome-extension://'+extensionId;
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'chart-only-'));
  const logFile=path.join(directory,'events.jsonl'), sockets=new Set();
  const offline=async()=>{outbound++;throw Error('external call');};
  const server=createServer({extensionId,logFile,now:()=>now,fetchImpl:offline,publicFetchImpl:offline,usageFetchImpl:offline});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    for (const socket of sockets) socket.terminate();
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(directory,{recursive:true,force:true});
  });
  const base='127.0.0.1:'+server.address().port;
  async function request(route,body,code=200) {
    const response=await fetch('http://'+base+route,{headers:{Origin:origin,Connection:'close',
      'Content-Type':'application/json','X-Market-Observer':'1'},method:body?'POST':'GET',body:JSON.stringify(body)});
    assert.equal(response.status,code,route);
    return response.json();
  }
  async function connect(tagged=true) {
    const ws=tagged?new WebSocket('ws://'+base+'/observer',['pmai-observer-v1','instance-'+randomUUID()],{origin})
      :new WebSocket('ws://'+base+'/observer',{origin});
    sockets.add(ws);
    const [payload]=await once(ws,'message');
    const cycle=JSON.parse(payload);
    assert.equal(cycle.chartEvent,tagged?true:undefined);
    return {ws,cycle,send:frame=>ws.send(JSON.stringify(frame)),
      ack:()=>ws.send(JSON.stringify({type:'cycle',generation:cycle.generation,cycleId:cycle.cycleId,status:'incomplete'}))};
  }
  const frame=(cycle,usd=101,at=now)=>({type:'chart_event',generation:cycle.generation,cycleId:cycle.cycleId,
    eventReadAt:iso(at),observation:eventFor(at),eventIndex:{status:'observed',usd}});
  const snapshot=()=>request('/snapshot');
  async function until(check) {
    for(let i=0;i<50;i++){
      const value=await snapshot();
      if(check(value))return value;
      await delay(10);
    }
    assert.fail('observer state did not reach expected value');
  }
  function rows() {
    const db=new DatabaseSync(logFile+'.btc-cycles.sqlite',{readOnly:true});
    try{return db.prepare('SELECT prices,winner FROM event_cycles ORDER BY end').all().map(row=>({...row,prices:JSON.parse(row.prices)}));}
    finally{db.close();}
  }
  function pair(sample,acquisition={}) {
    const at=sample.eventReadAt;
    return request('/records',{type:'observation',at,eventIndex:sample.eventIndex,observation:{...sample.observation,
      spotContext:{...sample.observation.sourceHealth,observedAt:at,price:'$99.00'},
      acquisition:{generation:sample.generation,cycleId:sample.cycleId,eventReadAt:at,spotReadAt:at,capturedAt:at,
        status:'paired',...acquisition}}},201);
  }
  return {request,connect,frame,snapshot,until,rows,pair,setNow:time=>{now=time;},outbound:()=>outbound,logFile};
}

test('event-only chart data leaves the paired observation and Jev untouched until the same capture is paired',async t=>{
  const f=await fixture(t);
  const socket=await f.connect(), sample=f.frame(socket.cycle);
  assert.ok(Buffer.byteLength(JSON.stringify(sample))>1536);
  const malformed=structuredClone(sample);
  malformed.observation.spotContext={price:'$999.00'};
  socket.send(malformed);
  socket.send({...sample,generation:'old'});
  socket.send({...sample,cycleId:socket.cycle.cycleId+1});
  socket.send(f.frame(socket.cycle,99,start+449999));
  const wrongBook=structuredClone(sample);
  wrongBook.observation.pairs[1].quoteEvidence.instrumentId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  socket.send(wrongBook);
  socket.send(sample);
  socket.send({...sample,eventIndex:{status:'observed',usd:99}});
  const observed=await f.until(value=>value.btcCycleStats.side==='YES');
  assert.equal(observed.btcCycleStats.checkpointSeconds,450);
  assert.equal(observed.liveUsable,false);
  assert.equal(observed.observerConnection.lastReceipt,null);
  assert.equal(observed.observerConnection.pendingCycle,sample.cycleId);
  assert.deepEqual(observed.btcComparison.excluded,{missing:0,ambiguous:0,stale:0,crossWindow:0});
  assert.equal(fs.existsSync(f.logFile),false);
  assert.deepEqual(f.rows()[0].prices,[[start+450000,start+450000,10100]]);
  assert.equal(forecastRequest(await f.request('/context')).state.btcCycleStats,undefined);

  await f.pair(sample);
  const paired=await f.request('/context');
  assert.equal(paired.current.liveUsable,true);
  assert.deepEqual(paired.btcCycleStats,{side:'YES',secondsLeft:450,crossPercent:50,winPercent:75,crossCount:672,winCount:672,
    crossHits:336,winHits:504});
  assert.equal(forecastRequest(paired).state.btcCycleStats.side,'YES');
  assert.equal(f.rows()[0].prices.length,1);

  socket.ack();
  await f.until(value=>value.observerConnection.lastReceipt?.cycleId===sample.cycleId);
  f.setNow(start+451000);
  const next=await f.connect();
  next.send(f.frame(next.cycle,99));
  assert.equal((await f.until(value=>value.btcCycleStats.side==='NO')).btcCycleStats.checkpointSeconds,450);
  assert.equal((await f.request('/context')).btcCycleStats,undefined);
  assert.equal((await f.request('/provider/status')).calls,0);
  assert.equal(f.outbound(),0);
});

test('the chart capability retains the original byte limit for ordinary Observer messages',async t=>{
  const f=await fixture(t), socket=await f.connect();
  const closed=once(socket.ws,'close');
  socket.send({type:'cycle',generation:socket.cycle.generation,cycleId:socket.cycle.cycleId,status:'incomplete',padding:'x'.repeat(1536)});
  const [code]=await closed;
  assert.equal(code,1009);
  assert.equal((await f.snapshot()).observerConnection.lastReceipt,null);
  assert.deepEqual(f.rows(),[]);
});

test('only corroborated partial public books feed the chart, with no paired or comparison effects',async t=>{
  const f=await fixture(t), socket=await f.connect();
  const valid=f.frame(socket.cycle,99);
  const [yes,no]=valid.observation.pairs;
  yes.ask=null;
  no.bid=null;
  no.ask=null;
  for(const change of [
    sample=>{sample.observation.pairs[0].bid=null;},
    sample=>{delete sample.observation.pairs[1].bid;},
    sample=>{sample.observation.pairs[1].side='YES';},
    sample=>{sample.observation.pairs.push(structuredClone(sample.observation.pairs[0]));},
    sample=>{sample.observation.conflicts=['upstream quotes conflicted'];},
    sample=>{const pair=sample.observation.pairs[1];pair.quoteEvidence={...pair.quoteEvidence,eventId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};},
    sample=>{
      const event=sample.observation;
      event.sourceUrl='https://robinhood.com/events/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      for(const pair of event.pairs)pair.quoteEvidence={...pair.quoteEvidence,sourceUrl:event.sourceUrl,
        roundKey:roundKey(window,threshold,event.sourceUrl)};
    },
    sample=>{sample.observation.pairs[1].quoteEvidence.contractTradability='UNKNOWN';},
    sample=>{sample.observation.pairs[1].quoteEvidence.metadataReceivedAt=iso(start+445000);},
    sample=>{sample.observation.sourceHealth.sourceStatus='stale';},
    sample=>{sample.eventIndex={status:'ambiguous',usd:99};}
  ]){
    const invalid=structuredClone(valid);
    invalid.eventIndex.usd=101;
    change(invalid);
    socket.send(invalid);
  }
  socket.send(valid);
  const observed=await f.until(value=>value.btcCycleStats.side==='NO');
  assert.equal(observed.btcCycleStats.checkpointSeconds,450);
  assert.equal(observed.liveUsable,false);
  assert.equal(observed.observerConnection.lastReceipt,null);
  assert.deepEqual(observed.btcComparison.excluded,{missing:0,ambiguous:0,stale:0,crossWindow:0});
  assert.deepEqual(f.rows()[0].prices,[[start+450000,start+450000,9900]]);
  assert.equal((await f.request('/context')).btcCycleStats,undefined);
  assert.equal(fs.existsSync(f.logFile),false);
  assert.equal((await f.request('/provider/status')).calls,0);
  assert.equal(f.outbound(),0);
});

test('only a timely tagged capture in the current Collector run can score the closing chart',async t=>{
  const f=await fixture(t);
  const untagged=await f.connect(false);
  untagged.send(f.frame(untagged.cycle));
  untagged.ack();
  await f.until(value=>value.observerConnection.lastReceipt!==null);
  assert.deepEqual(f.rows(),[]);

  const old=await f.connect();
  await f.request('/collector',{active:false,commandId:1});
  old.send(f.frame(old.cycle));
  f.setNow(start+450001);
  await f.request('/collector',{active:true,commandId:2});
  f.setNow(start+450002);
  old.send(f.frame(old.cycle));
  old.ack();
  await f.until(value=>value.observerConnection.lastReceipt!==null);
  assert.deepEqual(f.rows(),[]);

  f.setNow(end-900);
  const good=await f.connect();
  const closing=f.frame(good.cycle,100);
  closing.observation.pairs[0].bid=null;
  closing.observation.pairs[1].bid=null;
  good.send(closing);
  await f.until(value=>value.btcCycleStats.side===null&&f.rows().length===1);
  f.setNow(end-1);
  const tooLate=await f.connect(), late=f.frame(tooLate.cycle,99);
  late.observation.pairs[0].ask=null;
  f.setNow(end);
  tooLate.send(late);
  tooLate.ack();
  await f.until(value=>value.observerConnection.lastReceipt!==null);
  await delay(1100);
  assert.deepEqual(f.rows(),[{prices:[[end-900,end-900,10000]],winner:'YES'}]);
  assert.equal((await f.request('/context')).btcCycleStats,undefined);
  assert.equal(f.outbound(),0);
});
