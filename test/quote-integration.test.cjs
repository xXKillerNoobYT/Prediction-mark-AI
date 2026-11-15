const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const Market=require('../extension/market.js'),PublicRecords=require('../extension/public-records.js');
const {createServer}=require('../companion/server.cjs');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {createHistory}=require('../companion/market-context.cjs');
const {buildEstimate}=require('../extension/estimate.js');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=t=>new Date(t).toISOString();
const title='BTC 15 min · 6:30–6:45 PM EST';
const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
function observation(side,time=T,quoteTime=time){return PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/quote-integration',title,terms,window:terms.window,
  observedAt:iso(time),selectedSide:side,pairs:[{side,threshold:terms.threshold,condition:'or above',bid:side==='YES'?40:67,ask:side==='YES'?45:71,
    observedAt:iso(quoteTime),provenance:'visible-dom'}],spotContext:{price:'$63,800.00',observedAt:iso(time)}});}
const response=()=>({model:'typesafe/jev-1.14',usage:{cost:.001,input_tokens:100},answers:{
  action:{type:'choice',choice:'YES',confidence:.8,probabilities:{WAIT:.1,YES:.8,NO:.1}},settlement_yes:{type:'noul',noul:.64},
  strength:{type:'score',score:7,confidence:.8,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))}}});

test('actual issued forecast expires at the oldest fresh input-side timestamp rather than refreshed container time',async()=>{
  let now=T;const o=PublicRecords.mergeObservations(observation('YES',T-20000),observation('NO',T));
  const history=createHistory(),records=[];history.ingest({type:'observation',at:o.observedAt,observation:o,evidenceReceivedAt:o.observedAt});
  const s=createProviderSession({getContext:settings=>history.packet(o,{price:'$63,800.00',observedAt:iso(now)},now,settings),now:()=>now,
    getEligibility:()=>({state:'none',hold:false}),appendForecast:r=>records.push(PublicRecords.sanitize(r)),fetchImpl:async()=>new Response(JSON.stringify(response()))});
  s.configure({key:'fake-expiry-key',commandId:1});s.control({action:'start',commandId:2});
  assert.equal((await s.tick()).status,'forecast_recorded');
  assert.equal(records[0].forecast.expiresAt,iso(T+10000));assert.equal(s.status().lastForecast.expiresAt,iso(T+10000));
  assert.equal(records[0].forecast.inputObservation.pairs.find(p=>p.side==='YES').observedAt,iso(T-20000));
  now=T+11000;assert.equal(s.status().recommendation,null);
});

test('stale original-side quotes cannot manufacture new preferred offers or scenario edge',()=>{
  const o=PublicRecords.mergeObservations(observation('YES',T-31000),observation('NO',T));
  const estimate=buildEstimate({kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',probabilityYes:.64,strength:8,
    inputObservation:o,roundKey:o.roundKey,inputAsOf:iso(T),expiresAt:iso(T+30000)});
  assert.equal(estimate.targets.YES.maximumCents,59);assert.equal(estimate.targets.YES.preferredCents,null);
  assert.equal(estimate.targets.YES.lowOfferCents,null);assert.equal(estimate.targets.YES.scenarioNetEdgeCents,null);
  assert.equal(estimate.targets.YES.observedAt,iso(T-31000));assert.equal(estimate.targets.YES.freshAtInput,false);
});

test('new live quotes can use a bounded as-of forecast without rewriting original quote evidence',async()=>{
  let now=T,o=PublicRecords.mergeObservations(observation('NO',T-31000),observation('YES',T));
  const history=createHistory();let calls=0;
  const s=createProviderSession({getContext:settings=>history.packet(o,{price:'$63,800.00',observedAt:iso(now)},now,settings),now:()=>now,
    getEligibility:()=>({state:'none',hold:false}),appendForecast(){},fetchImpl:async()=>{calls++;const value=response();
      value.answers.settlement_yes.noul=.1;value.answers.action={type:'choice',choice:'NO',confidence:.8,probabilities:{WAIT:.1,YES:.1,NO:.8}};
      return new Response(JSON.stringify(value));}});
  s.configure({key:'fake-no-promotion-key',commandId:1});s.control({action:'start',commandId:2});await s.tick();
  assert.equal(s.status().recommendation.action,'WAIT');
  now=T+1000;o=PublicRecords.mergeObservations(o,observation('NO',now));
  assert.equal(s.status().estimateValidity.inputsMatch,true);
  assert.equal(s.status().recommendation.action,'BUY NO');assert.equal(s.status().estimate.targets.NO.freshAtInput,false);
  assert.equal(s.status().lastForecast.inputObservation.pairs.find(pair=>pair.side==='NO').observedAt,iso(T-31000));
  assert.equal(calls,1);
  now=T+6000;assert.equal(s.status().recommendation.action,'WAIT');
});

test('same-time conflicting prices stay conflicted through merge and repeated sanitization',()=>{
  const first=observation('YES'),second=observation('YES');second.pairs[0].ask=46;
  const merged=PublicRecords.mergeObservations(first,second);
  assert.equal(merged.pairs.length,0);assert.ok(merged.conflicts.length);
  assert.equal(PublicRecords.sanitizeObservation(merged).pairs.length,0);
  assert.equal(PublicRecords.mergeObservations(merged,observation('NO',T+1000)).pairs.length,1);
});

test('updated HTTP companion merges direct alternating sides and exposes only bounded diagnostic metadata',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quote-http-')),id='j'.repeat(32);let now=T;
  const logFile=path.join(dir,'log'),server=createServer({extensionId:id,logFile,now:()=>now});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const post=(route,body)=>fetch(base+route,{method:'POST',headers:{Origin:'chrome-extension://'+id,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)});
  assert.equal((await post('/records',{type:'observation',at:iso(now),observation:observation('YES')})).status,201);
  now+=5000;assert.equal((await post('/records',{type:'observation',at:iso(now),observation:observation('NO',now)})).status,201);
  const get=async route=>(await fetch(base+route,{headers:{Connection:'close'}})).json();
  const snapshot=await get('/snapshot');assert.equal(snapshot.quoteStatus.YES.ageMs,5000);assert.equal(snapshot.quoteStatus.NO.ask,71);
  assert.equal(snapshot.capabilities.perSideQuotes,true);
  const packet=await get('/context');assert.equal(packet.current.observation.pairs.length,2);
  const logged=fs.readFileSync(logFile,'utf8').trim().split('\n').map(JSON.parse);assert.equal(logged[1].observation.pairs.length,2);
  const diagnostics={at:iso(now),phase:'event',titleRecognized:true,windowVerified:true,termsVerified:true,
    observedSideCount:1,pairedQuoteCount:1,currentControlCount:1,selectedSide:'NO',plannedAction:'WAIT',attemptedAction:'NONE',recoveryAttemptCount:3,
    rawDOM:'private-dom',accountBalance:'private-balance'};
  assert.equal((await post('/collector',{diagnostics})).status,200);
  const report=(await get('/snapshot')).collectorDiagnostics;assert.equal(report.recoveryAttemptCount,3);
  assert.doesNotMatch(JSON.stringify(report),/private|rawDOM|accountBalance/);
  assert.equal((await post('/collector',{diagnostics:{...diagnostics,phase:'private arbitrary text'}})).status,400);
});

test('background keeps both cached sides locally while posting direct observations for legacy-safe receipt times',async()=>{
  const state={enabled:true,eventTabId:1,spot:{price:'$63,800.00',observedAt:iso(T)}};let listener;const posted=[];
  const chrome={storage:{local:{async get(keys){return Object.fromEntries(keys.map(k=>[k,state[k]]));},async set(values){Object.assign(state,values);}}},
    runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}},
    tabs:{async get(id){assert.equal(id,1);return {url:'https://robinhood.com/events/quote-integration'};}}};
  class ClockDate extends Date {static now(){return T+5000;}}
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{chrome,PublicRecords,Date:ClockDate,AbortSignal,setTimeout,clearTimeout,
    crypto:require('node:crypto').webcrypto,TextEncoder,fetch:async(_url,config)=>{posted.push(JSON.parse(config.body));return new Response('{}');}});
  const sender={id:'owned',url:'https://robinhood.com/events/quote-integration',tab:{id:1,url:'https://robinhood.com/events/quote-integration'}};
  const invoke=o=>new Promise(resolve=>listener({type:'observation',observation:o},sender,resolve));
  await invoke(observation('YES'));await invoke(observation('NO',T+5000));
  assert.equal(state.observation.pairs.length,2);assert.equal(state.observation.pairs.find(p=>p.side==='YES').observedAt,iso(T));
  const sent=posted.filter(r=>r.type==='observation');assert.equal(sent[1].observation.pairs.length,1);
  assert.equal(sent[1].observation.pairs[0].side,'NO');assert.equal(sent[1].observation.observedAt,iso(T+5000));
});

test('background resume accepts only current BTC evidence from the current activation and marks readiness after verification',async()=>{
  const state={enabled:true,eventTabId:1,collectorCommandId:7};let listener;const posted=[];
  const chrome={storage:{local:{async get(keys){return Object.fromEntries(keys.map(k=>[k,state[k]]));},async set(value){Object.assign(state,value);}}},
    runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}},
    tabs:{async get(id){assert.equal(id,1);return {url:'https://robinhood.com/events/quote-integration'};}}};
  class ClockDate extends Date {static now(){return T;}}
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{chrome,PublicRecords,Date:ClockDate,AbortSignal,setTimeout,clearTimeout,
    crypto:require('node:crypto').webcrypto,TextEncoder,fetch:async(_url,config)=>{posted.push(JSON.parse(config.body));return new Response('{}');}});
  const sender={id:'owned',tab:{id:1,url:'https://robinhood.com/events/quote-integration'}};
  const invoke=(o,collectorCommandId=7)=>new Promise(resolve=>listener({type:'observation',observation:o,collectorCommandId},sender,resolve));
  const old=observation('YES');old.window={start:iso(T-1800000),end:iso(T-900000)};
  assert.equal((await invoke(old)).status,'finding_current_market');
  assert.equal((await invoke(observation('YES'),6)).status,'inactive');
  assert.equal(state.observation,undefined);assert.equal(state.collectorReadyCommandId,undefined);assert.equal(posted.length,0);
  assert.equal((await invoke(observation('YES'))).status,'received');assert.equal(state.collectorReadyCommandId,7);
  assert.equal(state.observation.title,title);assert.equal(posted.filter(r=>r.type==='observation').length,1);
  state.enabled=false;assert.equal((await invoke(observation('NO'))).status,'inactive');
});
