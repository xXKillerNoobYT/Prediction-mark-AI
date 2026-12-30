'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createBtcComparison}=require('../companion/btc-cycles.cjs');
const start=Date.parse('2026-12-24T23:00:00Z');
const iso=t=>new Date(t).toISOString();

test('only admitted and appended pairs feed /snapshot, never the market record, logs or a restarted collector',async t=>{
  const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
  const Market=require('../extension/market.js');
  const filename=require.resolve('../companion/server.cjs'),load=require('node:module').createRequire(filename);
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'btc-comparison-')),logFile=path.join(folder,'events.jsonl');
  const provider={isRunning:()=>false,reconcileContext(){},stop(){},tick:async()=>{},runtimeState:()=>({running:false}),simulationState:()=>({running:false})};
  const transport={status:()=>({connected:true,generation:'g',intervalSeconds:1}),accepts:a=>a?.generation==='g',acceptsRecord:a=>a.generation==='g'};
  const context={module:{exports:{}},require:name=>name==='./provider-session.cjs'?{createProviderSession:()=>provider}:
    name==='./observer-transport.cjs'?{attachObserver:()=>transport}:load(name),
    __dirname:path.dirname(filename),__filename:filename,Buffer,structuredClone,setInterval,clearInterval,setTimeout,clearTimeout};
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),context,{filename});
  const id='a'.repeat(32),deny=async()=>{throw Error('offline');};
  let now=Date.parse('2026-11-14T23:34:00Z');
  const server=context.module.exports.createServer({extensionId:id,logFile,now:()=>now,fetchImpl:deny,publicFetchImpl:deny,
    repairDispatcherFactory:()=>({status:()=>({}),close(){}}),shadowLedgerFactory:()=>({observe(){},close(){}}),settlementReaderFactory:()=>({close(){}})});
  server.address=()=>({port:18765});
  t.after(()=>{server.emit('close');fs.rmSync(folder,{recursive:true,force:true});});
  const route=async(url,body)=>{
    const req=require('node:stream').Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    Object.assign(req,{url,method:body?'POST':'GET',headers:{host:'127.0.0.1:18765',origin:'chrome-extension://'+id,
      'content-type':'application/json','x-market-observer':'1'},setTimeout(){}});
    return new Promise((resolve,reject)=>{
      server.listeners('request')[0](req,{writeHead(code){this.code=code;},
        end(data){resolve({code:this.code,result:JSON.parse(data)});}}).catch(reject);
    });
  };
  const read=async()=>(await route('/snapshot')).result;
  const title='BTC 15 min · 6:30–6:45 PM EST',eventId='11111111-1111-4111-8111-111111111111';
  const sourceUrl='https://robinhood.com/events/'+eventId,exchangeContractId='22222222-2222-4222-8222-222222222222';
  const terms=Market.parseAbout("About Will BTC be at or above the $63,713.28 target price at the end of the 15-minute window (6:30 PM - 6:45 PM EST)? The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:45 PM EST on Saturday, November 14, 2026.",title,null);
  function record(usd){
    const o={...event(now),title,terms,sourceUrl,exchangeContractId};
    o.roundKey=Market.roundKey(o.window,terms.threshold,sourceUrl);
    for(const p of o.pairs)Object.assign(p,{threshold:'63,713.28',condition:'or above',quoteEvidence:{
      kind:'companion-public-book',eventId,instrumentId:exchangeContractId,symbol:'BTC15M-26NOV141845-45',sourceUrl,roundKey:o.roundKey,
      quoteState:'inactive',eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',
      sourceUpdatedAt:p.observedAt,receivedAt:iso(now),validatedAt:iso(now),identityVerifiedAt:iso(now),metadataReceivedAt:iso(now)}});
    return {type:'observation',at:iso(now),observation:o,eventIndex:{...index(usd),discard:'discard-this'}};
  }
  const old=record(49000);old.observation.acquisition.generation='old';
  assert.equal((await route('/records',old)).code,409);
  assert.equal((await route('/records',record(49000))).code,201);
  now+=1000;
  const next=record(49001);
  assert.equal((await route('/records',next)).code,201);
  assert.equal((await route('/records',next)).code,200);
  const report=await read();
  assert.equal(report.btcComparison.latest.eventUsd,49001);
  assert.equal(report.btcComparison.excluded.stale,1);
  assert.doesNotMatch(fs.readFileSync(logFile,'utf8'),/eventIndex|discard-this/);
  assert.doesNotMatch(JSON.stringify(report),/eventIndex|discard-this/);
  now=Date.parse('2026-11-14T23:34:02Z');
  const queuedFirst=record(49002);
  now+=1000;
  const queuedSecond=record(49003);
  now+=200;
  await route('/collector',{active:false,commandId:1});
  assert.equal((await read()).btcComparison.latest,null);
  now+=100;
  await route('/collector',{active:true,commandId:2});
  assert.equal((await read()).btcComparison.latest,null);
  const atActivation=record(49004);
  now+=100;
  for(const queued of [queuedFirst,queuedSecond,atActivation]){
    assert.equal((await route('/records',queued)).code,201);
    assert.equal((await read()).btcComparison.latest,null);
  }
  const straddled=record(49005);
  const spot=straddled.observation.spotContext;
  straddled.observation.acquisition.spotReadAt=spot.lastReadAt=spot.observedAt=iso(now-150);
  spot.lastSourceUpdateAt=iso(now-200);
  assert.equal((await route('/records',straddled)).code,201);
  assert.equal((await read()).btcComparison.latest,null);
  now+=100;
  assert.equal((await route('/records',record(49006))).code,201);
  assert.equal((await read()).btcComparison.latest,null);
  now+=100;
  assert.equal((await route('/records',record(49007))).code,201);
  assert.equal((await read()).btcComparison.latest.eventUsd,49007);
  assert.equal(fs.readFileSync(logFile,'utf8').trim().split('\n').length,8);
});

function event(t,spotUsd=51000){
  const at=iso(t),open=Math.floor(t/900000)*900000;
  const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:iso(t-100)};
  return {window:{start:iso(open),end:iso(open+900000)},roundKey:'round-'+open,terms:{condition:'verified'},
    exchangeContractId:'contract',conflicts:[],sourceHealth:health,observedAt:at,
    acquisition:{status:'paired',generation:'g',cycleId:t,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0},
    pairs:['YES','NO'].map(side=>({side,provenance:'companion-public-book',bid:49,ask:51,observedAt:iso(t-100),
      quoteEvidence:{instrumentId:'contract',eventId:'public',eventState:'ARSENAL_EVENT_STATE_ACTIVE',
        contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'}})),
    spotContext:{...health,observedAt:at,price:'$'+spotUsd.toFixed(2)}};
}
const index=usd=>({status:'observed',usd});
function sample(watch,minute,usd,spotUsd){
  const t=start+minute*60000+1500;
  watch.observe(event(t-1000,spotUsd),index(usd-1),t-1000);
  watch.observe(event(t,spotUsd),index(usd),t);
  return t;
}

test('paired local clocks, stale observations, missing and ambiguous readings stay separate',()=>{
  const watch=createBtcComparison(),t=start+1500;
  assert.equal(watch.snapshot(t,'g').status,'pending');
  watch.observe(event(t),undefined,t);
  watch.observe(event(t+1),{status:'ambiguous'},t+1);
  watch.observe(event(t+2),index(0),t+2);
  watch.observe(event(t+3),index(49000),t+3);
  assert.equal(watch.snapshot(t+3,'g').latest,null);
  const o=event(t+300);
  o.acquisition.spotReadAt=o.spotContext.observedAt=o.spotContext.lastReadAt=iso(t+250);
  watch.observe(o,index(49001),t+300);
  const ready=watch.snapshot(t+300,'g');
  assert.deepEqual(ready.latest,{eventUsd:49001,spotUsd:51000,eventObservedAt:'2026-12-24T23:00:01.800Z',
    spotObservedAt:'2026-12-24T23:00:01.750Z'});
  assert.equal(ready.status,'observing');
  assert.equal(watch.snapshot(t+5200,'g').latest,null);
  watch.observe(event(t+5300),index(49001),t+5300);
  watch.observe(event(t+5301),index(49002),t+10301);
  watch.observe(event(start+900010),index(49005),start+900010);
  assert.deepEqual(watch.snapshot(start+900010,'g').excluded,{missing:1,ambiguous:2,stale:3,crossWindow:1});
});

test('one minute simple returns recover either lag direction without bridging a quarter or filling gaps',()=>{
  for(const shift of [0,1,3,5])for(const lead of ['eventLeads','spotLeads']){
    const prices=[51000,51200,50850,50850,51110,51210,51400,51100,51230,51310,51300,51100,51120,51140,51490];
    const watch=createBtcComparison();
    let now;
    for(let m=0;m<15;m++){
      const first=prices[m],second=prices[(15+m-shift)%15];
      now=sample(watch,m,...(lead==='eventLeads'?[first,second]:[second,first]));
    }
    const report=watch.snapshot(now,'g');
    assert.deepEqual(report.lags.map(row=>[row.minutes,row.eventLeads.count,row.spotLeads.count]),
      [[0,14,14],[1,13,13],[3,11,11],[5,9,9]]);
    const row=report.lags.find(row=>row.minutes===shift);
    assert.ok(Math.abs(row[lead].correlation-1)<1e-10);
    if(shift)assert.ok(row[lead==='eventLeads'?'spotLeads':'eventLeads'].correlation<0.95);
    now=sample(watch,15,52000,53000);
    now=sample(watch,17,52100,53001);
    assert.equal(watch.snapshot(now,'g').lags[0].eventLeads.count,14);
    assert.deepEqual(watch.snapshot(now+86400000,'g').lags[0].eventLeads,{count:0,correlation:null});
  }
});

test('flat series, duplicate cycles, missing bid, stale spot, disconnected and mismatched clocks cannot create evidence',()=>{
  const watch=createBtcComparison();
  let now;
  for(let i=0;i<5;i++)now=sample(watch,i,49000+i,50000);
  assert.deepEqual(watch.snapshot(now,'g').lags[0].spotLeads,{count:4,correlation:null});
  assert.equal(watch.snapshot(now,null).latest,null);
  assert.equal(watch.snapshot(now,'other').latest,null);
  for(const mutate of [o=>o.acquisition.cycleId=now,o=>o.pairs[1].bid=null,o=>o.spotContext.sourceStatus='stale',
    o=>o.acquisition.spotReadAt=iso(now-2500),o=>o.conflicts.push('conflict'),o=>o.spotContext.price='$51,00.00',
    o=>o.pairs[1].quoteEvidence.eventId='other',o=>o.pairs[0].quoteEvidence.eventState='closed',
    o=>o.spotContext.price=['$50,000.01'],o=>o.spotContext.lastSourceUpdateAt=iso(now+1000)]){
    const t=now+1,o=event(t);
    mutate(o);
    watch.observe(o,index(49500),t);
    assert.equal(watch.snapshot(t,'g').status,'pending');
    now=t;
  }
});

test('consecutive UTC slots require both reads inside the opening five seconds in one generation and command',()=>{
  const watch=createBtcComparison();
  sample(watch,0,50000,51000);
  function submit(offset,usd,generation,command){
    const now=start+offset,o=event(now);
    o.acquisition.generation=generation;
    watch.observe(o,index(usd),now,command);
    return watch.snapshot(now,generation,command);
  }
  submit(64000,51000,'g',0);
  assert.equal(submit(65000,51001,'g',0).status,'observing');
  sample(watch,2,52000,51000);
  submit(181000,53000,'next',0);
  submit(182000,53001,'next',0);
  submit(241000,54000,'next',1);
  const report=submit(242000,54001,'next',1);
  assert.equal(report.status,'observing');
  assert.deepEqual(report.lags[0].eventLeads,{count:0,correlation:null});
  assert.equal(watch.snapshot(start+1000,'next',1).status,'pending');
});
