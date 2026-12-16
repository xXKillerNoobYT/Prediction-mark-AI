'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createServer}=require('../companion/server.cjs');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {createHistory}=require('../companion/market-context.cjs');
const Records=require('../extension/public-records.js');
const Market=require('../extension/market.js');
const {createShadowLedger}=require('../companion/shadow-ledger.cjs');
const {appendRecord}=require('../companion/log-store.cjs');
const {WebSocket}=require('ws');
const vm=require('node:vm'),{createRequire}=require('node:module');
function virtualResearchServer(changedFile=null,researchOverride=null){
  const filename=require.resolve('../companion/server.cjs'),localRequire=createRequire(filename),reads=new Map();
  const replacement=changedFile?path.resolve(path.dirname(filename),changedFile):null;
  const virtualFs={...fs,readFileSync(file,options){const resolved=path.resolve(file);reads.set(resolved,(reads.get(resolved)||0)+1);
    const original=fs.readFileSync(file,options);return resolved===replacement?original+'\n// synthetic protocol change\n':original;}};
  const scopedRequire=name=>name==='node:fs'?virtualFs:name==='./research-evaluation.cjs'&&researchOverride
    ?{...localRequire(name),evaluateResearchAsync:researchOverride}:localRequire(name);scopedRequire.main=localRequire.main;
  const context={module:{exports:{}},require:scopedRequire,__dirname:path.dirname(filename),__filename:filename,
    Buffer,structuredClone,setInterval,clearInterval,setTimeout,clearTimeout};
  vm.runInNewContext(fs.readFileSync(filename,'utf8')+'\nmodule.exports.testFingerprints=RESEARCH_CODE;',context,{filename});
  return {...context.module.exports,reads};
}

async function fixture(t,{fail=false,readSettlement=null,now=Date.now,settlementHistory}={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'shadow-integration-'));
  const extensionId='c'.repeat(32),origin='chrome-extension://'+extensionId;
  const observed=[],calls={provider:0,settlement:0,ledgerClosed:0,readerClosed:0};
  const summary={version:1,mode:'shadow',status:'waiting',policy:{label:'Reference policy'},metrics:{netAfterAllCostsCents:null},rounds:[]};
  const server=createServer({extensionId,logFile:path.join(directory,'public.jsonl'),healthIntervalMs:20,now,
    fetchImpl:async()=>{calls.provider++;throw Error('unexpected provider request');},
    settlementReaderFactory:()=>({read:async identity=>{calls.settlement++;if(readSettlement)return readSettlement(identity);throw Error('unexpected settlement request');},close(){calls.readerClosed++;}}),
    shadowLedgerFactory:({filePath})=>{
      assert.equal(filePath,path.join(directory,'public.jsonl.shadow.jsonl'));
      return {settlementHistory,observe(input){if(fail)throw Error('private-error-canary');observed.push(input);},
        status:()=>summary,export:()=>({...summary,records:[]}),resolvePending:async()=>summary,close(){calls.ledgerClosed++;}};
    }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    assert.equal(calls.ledgerClosed,1);assert.equal(calls.readerClosed,1);
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir())+path.sep));
    fs.rmSync(directory,{recursive:true,force:true});
  });
  const get=(route,otherOrigin=origin)=>fetch(base+route,{headers:{Origin:otherOrigin,Connection:'close'}});
  const post=(route,body,otherOrigin=origin)=>fetch(base+route,{method:'POST',headers:{Origin:otherOrigin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)});
  return {get,post,observed,calls};
}

test('read-only settlement history is origin restricted, distinct from research and never activates the provider',async t=>{
  const route='/settlement-history',rows=[{winner:'YES'}];
  const f=await fixture(t,{settlementHistory:()=>rows});
  const response=await f.get(route);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{version:1,rows});
  assert.notEqual((await f.get(route,'https://example.com')).status,200);
  assert.notEqual((await f.post(route,{})).status,200);
  assert.equal(f.calls.provider+f.calls.settlement,0);
  const missing=await fixture(t);
  assert.equal((await missing.get(route)).status,503);
  const broken=await fixture(t,{settlementHistory:()=>{throw Error('test read failure');}});
  assert.equal((await broken.get(route)).status,503);
});
test('terminal proof bridge accepts only the original public identity and returns no account or trading mutations',async t=>{
  const now=Date.parse('2026-11-14T23:45:10Z'),start='2026-11-14T23:30:00.000Z',end='2026-11-14T23:45:00.000Z';
  const condition="If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const identity={sourceUrl:'https://robinhood.com/events/btc-original-contract',eventId:'11111111-1111-4111-8111-111111111111',instrumentId:'22222222-2222-4222-8222-222222222222',
    symbol:'KXBTC15M-26NOV141845-45',title:'BTC 15 min · 6:30–6:45 PM EST',window:{start,end},threshold:'100.00',condition};
  const fingerprint=require('../companion/public-settlement.cjs').sanitizeIdentity(identity).fingerprint;
  let reply={status:'unknown',reason:'reader_busy'};const inputs=[];
  const f=await fixture(t,{now:()=>now,readSettlement:input=>{inputs.push(input);return reply;}});
  for(const invalid of [{identity,quantity:1},{identity:{...identity,position:{state:'held'}}},{identity:{...identity,threshold:'100'}},{identity:{...identity,window:{start,end,private:'canary'}}}])
    assert.equal((await f.post('/public-settlement',invalid)).status,400);
  assert.equal((await f.post('/public-settlement',{identity},'https://foreign.example')).status,403);assert.equal(f.calls.settlement,0);
  assert.deepEqual(await f.post('/public-settlement',{identity}).then(r=>r.json()),{status:'unknown',reason:'reader_busy',identityFingerprint:fingerprint});
  reply={status:'settled',reason:null,identityFingerprint:fingerprint,observedAt:new Date(now).toISOString(),resolutionTime:end,settlementTime:end,value:'100.00',winner:'YES',
    source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'};
  const value=await f.post('/public-settlement',{identity}).then(r=>r.json());assert.equal(value.status,'settled');assert.equal(value.proof.reason,undefined);
  assert.deepEqual(inputs,[identity,identity]);assert.doesNotMatch(JSON.stringify(value),/quantity|position|balance|cash|filled|orderId/);
  reply={...reply,value:'99.99'};assert.equal((await f.post('/public-settlement',{identity}).then(r=>r.json())).status,'unknown','a wrong winner is not official terminal proof');
  const provider=await f.get('/provider/status').then(r=>r.json());assert.equal(provider.running,false);assert.equal(provider.calls,0);assert.equal(f.calls.provider,0);
});

test('shadow status/export are read-only, reject foreign origins and cannot activate recommendations',async t=>{
  const f=await fixture(t);
  const before=await f.get('/context').then(r=>r.json());
  for(const route of ['/shadow','/shadow/export']){
    const response=await f.get(route);assert.equal(response.status,200);
    const value=await response.json();assert.equal(value.mode,'shadow');assert.equal(value.metrics.netAfterAllCostsCents,null);
    assert.equal((await f.get(route,'https://foreign.example')).status,403);
    assert.equal((await f.post(route,{action:'ARM'})).status,404);
  }
  const after=await f.get('/context').then(r=>r.json());
  assert.deepEqual(after.current,before.current);
  const provider=await f.get('/provider/status').then(r=>r.json());
  assert.equal(provider.running,false);assert.equal(provider.calls,0);
  assert.equal(f.calls.provider,0);assert.equal(f.calls.settlement,0);
  assert.ok(f.observed.every(value=>value.jevRunning===false));
  assert.doesNotMatch(JSON.stringify(f.observed),/privateReply|Authorization|savedKey|PREPARE|COMMIT/);
});

test('shadow processing failure is explicit and never exposes errors or starts the provider',async t=>{
  const f=await fixture(t,{fail:true});
  let result;
  for(let i=0;i<20;i++){
    result=await f.get('/shadow').then(r=>r.json());
    if(result.status==='unavailable')break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(result.status,'unavailable');assert.equal(result.reason,'shadow_processing_failed');
  assert.doesNotMatch(JSON.stringify(result),/private-error-canary/);
  assert.equal(f.calls.provider,0);assert.equal((await f.get('/provider/status').then(r=>r.json())).running,false);
});

test('simulation state is a detached public view without rebuilding provider context',()=>{
  let contextReads=0,requests=0;const history=createHistory(),now=Date.parse('2026-11-15T23:00:00Z');
  const session=createProviderSession({now:()=>now,getContext:settings=>{contextReads++;return history.packet(null,null,now,settings);},
    fetchImpl:async()=>{requests++;throw Error('unexpected provider request');},appendForecast:()=>{},schedule:()=>({unref(){}}),cancelSchedule:()=>{}});
  session.configure({key:'synthetic-secret-canary',commandId:1});contextReads=0;
  const view=session.simulationState();view.decisionCosts.runningCostPerRoundCents=999;
  assert.equal(contextReads,0);assert.equal(requests,0);assert.equal(view.running,false);
  assert.equal(session.simulationState().decisionCosts.runningCostPerRoundCents,null);
  assert.equal(view.forecast,null);assert.equal(view.sessionId,null);assert.equal(view.sessionDeadline,null);
  assert.doesNotMatch(JSON.stringify(view),/synthetic-secret-canary|savedKey|Authorization|privateReply/);
  session.stop();
});

test('an accepted forecast reaches shadow synchronously even with only 100ms left to act',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),observedAt=new Date(now-29900).toISOString();
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  const spot={price:'$63,800.00',observedAt};
  const observation=Records.sanitizeObservation({sourceUrl:'https://robinhood.com/events/shadow-hook',observedAt,title,terms,window:terms.window,
    pairs:[{side:'YES',threshold:'63,713.28',condition:'or above',bid:59,ask:60}],spotContext:spot});
  const history=createHistory();history.ingest({type:'observation',at:observedAt,observation});
  const events=[];let requests=0,acceptedView=null;
  const session=createProviderSession({now:()=>now,getContext:settings=>history.packet(observation,spot,now,settings),
    getEligibility:()=>({state:'none',hold:false}),appendForecast:()=>events.push('persisted'),
    onAcceptedForecast:view=>{events.push('accepted');acceptedView=view;},
    fetchImpl:async()=>{requests++;return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:0.001,input_tokens:100},answers:{
      action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},settlement_yes:{type:'noul',noul:.806},
      strength:{type:'score',score:7,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))}}}));},
    schedule:()=>({unref(){}}),cancelSchedule:()=>{}});
  session.configure({key:'synthetic-key',commandId:1});session.control({action:'start',commandId:2});
  assert.equal((await session.tick()).status,'forecast_recorded');
  assert.deepEqual(events,['persisted','accepted']);assert.equal(requests,1);
  assert.equal(Date.parse(acceptedView.forecast.expiresAt)-now,100);assert.equal(acceptedView.forecast.modelAction,'YES');
  assert.doesNotMatch(JSON.stringify(acceptedView),/synthetic-key|Authorization|answers/);session.stop();
});

async function researchFixture(t,{usageFetchImpl=null,restore=false,modelReply=null}={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'research-http-')),logFile=path.join(directory,'public.jsonl'),extensionId='d'.repeat(32),origin='chrome-extension://'+extensionId;
  let now=Date.parse('2026-11-14T23:34:00Z'),server,base,ledgerReads=0,modelCalls=0,serverFactory=createServer;const sockets=[];
  if(restore)appendRecord(logFile,{type:'observation',at:new Date(now-1000).toISOString(),evidenceReceivedAt:new Date(now-900).toISOString(),
    observation:{sourceUrl:'https://robinhood.com/events/research-restore',observedAt:new Date(now-1000).toISOString(),pairs:[]}});
  async function open(){server=serverFactory({extensionId,logFile,usageFetchImpl,now:()=>now,healthIntervalMs:60000,
    fetchImpl:async(url,options)=>{modelCalls++;if(modelReply)return modelReply(url,options);throw Error('unexpected model call');},shadowLedgerFactory:options=>{
      const ledger=createShadowLedger(options),status=ledger.status;return {...ledger,status(at){ledgerReads++;return status(at);}};}});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));base='http://127.0.0.1:'+server.address().port;}
  await open();t.after(async()=>{for(const socket of sockets)socket.terminate();await new Promise(resolve=>server.close(resolve));fs.rmSync(directory,{recursive:true,force:true});});
  return {logFile,origin,get:(route,requestOrigin=origin)=>fetch(base+route,{headers:{Origin:requestOrigin,Connection:'close'}}),
    post:(route,body,requestOrigin=origin)=>fetch(base+route,{method:'POST',headers:{Origin:requestOrigin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)}),
    advance:ms=>now+=ms,now:()=>now,reads:()=>ledgerReads,modelCalls:()=>modelCalls,
    connect:()=>new Promise((resolve,reject)=>{const socket=new WebSocket(base.replace('http:','ws:')+'/observer',{origin});sockets.push(socket);
      socket.once('message',bytes=>resolve({socket,cycle:JSON.parse(bytes)}));socket.once('error',reject);}),
    restart:async(factory=createServer)=>{await new Promise(resolve=>server.close(resolve));serverFactory=factory;await open();}};
}

test('research protocol fingerprints cover price, sizing, fill and input/cost adapters once per module load',()=>{
  const original=virtualResearchServer();
  for(const file of ['../extension/estimate.js','../extension/order-sizing.js','shadow-ledger.cjs','server.cjs','public-settlement.cjs',
    'provider-session.cjs','market-context.cjs','running-cost.cjs','../extension/public-records.js','../extension/content.js','../package-lock.json']){
    const changed=virtualResearchServer(file);
    for(const role of ['rule','input','cost','regime'])assert.notEqual(changed.testFingerprints[role],original.testFingerprints[role],`${file}:${role}`);
    assert.notEqual(changed.BOOTSTRAP_SOURCE_HASH,original.BOOTSTRAP_SOURCE_HASH,`${file}:bootstrap`);
    assert.equal(changed.reads.get(path.resolve(path.dirname(require.resolve('../companion/server.cjs')),file)),1,file);
  }
  assert.ok([...original.reads.values()].every(count=>count===1),'source hashing is performed once, without repeated role reads');
});

test('bootstrap fingerprint keeps the exact sorted raw-byte identity of the public implementation',()=>{
  const crypto=require('node:crypto'),server=require('../companion/server.cjs'),root=path.resolve(__dirname,'..');
  const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
  const files=[...server.BOOTSTRAP_SOURCE_FILES];assert.deepEqual(files,[...files].sort());
  const expected=hash(files.map(file=>file+' '+hash(fs.readFileSync(path.join(root,file)))+'\n').join(''));
  assert.equal(server.BOOTSTRAP_SOURCE_HASH,expected);
});

test('a changed public runtime preserves the frozen study and reports protocol_changed without refreezing',async t=>{
  const f=await researchFixture(t),frozen=await f.post('/research/study',{action:'freeze'}).then(r=>r.json());
  const bytes=fs.readFileSync(f.logFile+'.shadow.jsonl','utf8'),changed=virtualResearchServer('../extension/estimate.js');
  const reads=[...changed.reads.entries()];await f.restart(changed.createServer);
  const panel=await f.get('/research').then(r=>r.json());assert.equal(panel.study.status,'protocol_changed');
  assert.equal(panel.study.reason,'frozen_protocol_does_not_match_current_runtime');assert.deepEqual(panel.study.record,frozen.study);
  assert.equal(panel.study.evaluation,null);const repeated=await f.post('/research/study',{action:'freeze'}).then(r=>r.json());
  assert.equal(repeated.status,'already_frozen');assert.equal(repeated.study.id,frozen.study.id);
  assert.equal(fs.readFileSync(f.logFile+'.shadow.jsonl','utf8'),bytes);assert.deepEqual([...changed.reads.entries()],reads);
  assert.equal(f.modelCalls(),0);
});

test('public research reads share a five-second RAM cache and restored source marks require no new model work',async t=>{
  const f=await researchFixture(t,{restore:true});const initial=await f.get('/research').then(r=>r.json()),reads=f.reads();
  assert.equal(initial.schemaVersion,'research-panel/v1');assert.equal(initial.status,'ready');assert.equal(initial.markRetention.count,1);
  assert.equal(initial.markRetention.limit,4096);assert.equal(initial.markRetention.continuous,false);
  for(let n=0;n<12;n++)assert.deepEqual(await f.get('/research').then(r=>r.json()),initial);
  assert.equal(f.reads(),reads);f.advance(5000);const updated=await f.get('/research').then(r=>r.json());assert.notEqual(updated.asOf,initial.asOf);
  assert.equal(f.reads(),reads+1);assert.equal(f.modelCalls(),0);assert.equal(updated.evaluation.profitabilityVerified,false);
  assert.equal((await f.get('/research','https://foreign.example')).status,403);
  assert.doesNotMatch(JSON.stringify(updated),/key-cost-study|Authorization|privateFacts|confirmedTradeCosts/);
});

test('in-flight research is shared while current observations remain responsive',async t=>{
  const f=await researchFixture(t);let release,started,calls=0;
  const entered=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
  const real=require('../companion/research-evaluation.cjs').evaluateResearchAsync;
  const virtual=virtualResearchServer(null,async input=>{calls++;started();await gate;return real(input);});
  await f.restart(virtual.createServer);
  const first=f.get('/research').then(r=>r.json());await entered;
  const second=f.get('/research').then(r=>r.json());
  const snapshot=await f.get('/snapshot').then(r=>r.json());
  assert.equal(snapshot.providerRunning,false);assert.equal(calls,1);
  release();const [a,b]=await Promise.all([first,second]);assert.deepEqual(a,b);
  assert.equal(a.schemaVersion,'research-panel/v1');assert.equal(calls,1);assert.equal(f.modelCalls(),0);
});

test('research captures the study export before yielding to later collection',async t=>{
  const f=await researchFixture(t);await f.post('/research/study',{action:'freeze'});
  let release,started,exports=0,arrived=false;
  const entered=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
  const real=require('../companion/research-evaluation.cjs').evaluateResearchAsync;
  const virtual=virtualResearchServer(null,async input=>{started();await gate;return real(input);});
  await f.restart(options=>virtual.createServer({...options,shadowLedgerFactory:settings=>{
    const ledger=options.shadowLedgerFactory(settings);
    return {...ledger,export(at){exports++;assert.equal(arrived,false,'the export cannot read later-arriving evidence');return ledger.export(at);}};
  }}));
  const pending=f.get('/research').then(r=>r.json());await entered;
  assert.equal(exports,1);arrived=true;f.advance(1000);
  const capturedAt=f.now()-1000;
  await f.post('/records',{type:'observation',at:new Date(capturedAt).toISOString(),observation:{
    sourceUrl:'https://robinhood.com/events/late-research',observedAt:new Date(capturedAt).toISOString(),pairs:[]}});
  release();const panel=await pending;
  assert.equal(panel.asOf,new Date(capturedAt).toISOString());assert.equal(panel.markRetention.count,0);assert.equal(exports,1);
  assert.equal(panel.study.status,'waiting');assert.equal(f.modelCalls(),0);
});

test('trusted research freeze is next-quarter, append-only, idempotent and never activates Jev or trading',async t=>{
  const f=await researchFixture(t);const before=await f.get('/provider/status').then(r=>r.json());
  assert.equal((await f.post('/research/study',{action:'freeze'},'https://foreign.example')).status,403);
  assert.equal((await f.post('/research/study',{action:'freeze',privateCanary:'PRIVATE'})).status,400);
  assert.equal((await f.post('/research/study',{action:'start'})).status,400);
  const response=await f.post('/research/study',{action:'freeze'});assert.equal(response.status,200);const frozen=await response.json();
  assert.equal(frozen.status,'frozen');const manifest=frozen.study.manifest,start=Math.floor(f.now()/900000)*900000+900000;
  assert.equal(manifest.evaluationStart,new Date(start).toISOString());assert.equal(Date.parse(manifest.evaluationEnd)-start,10*900000);
  assert.equal(manifest.frozenAt,new Date(f.now()).toISOString());assert.match(frozen.study.codeFingerprints.rule,/^[a-f0-9]{64}$/);
  assert.equal(frozen.research.study.status,'waiting');assert.equal(frozen.research.evaluation.coverage.tenTradingCycleComplete,false);
  const bytes=fs.readFileSync(f.logFile+'.shadow.jsonl','utf8');const duplicate=await f.post('/research/study',{action:'freeze'}).then(r=>r.json());
  assert.equal(duplicate.status,'already_frozen');assert.equal(duplicate.study.id,frozen.study.id);assert.equal(fs.readFileSync(f.logFile+'.shadow.jsonl','utf8'),bytes);
  await f.restart();const restored=await f.get('/research').then(r=>r.json());assert.equal(restored.study.record.id,frozen.study.id);
  f.advance(1200000);const collecting=await f.post('/research/study',{action:'freeze'}).then(r=>r.json());
  assert.equal(collecting.study.id,frozen.study.id);assert.equal(collecting.research.study.status,'collecting');
  const after=await f.get('/provider/status').then(r=>r.json());assert.equal(after.running,false);assert.equal(after.calls,0);assert.equal(f.modelCalls(),0);
  assert.equal(after.settings.intervalSeconds,before.settings.intervalSeconds);
  const exported=await f.get('/shadow/export').then(r=>r.json());assert.equal(exported.researchArchive.studies[0].id,frozen.study.id);
  assert.doesNotMatch(bytes,/PRIVATE|key-cost-study|Authorization|savedKey|privateFacts|actualTradeCosts/);
});

test('Stop during deferred cost-baseline capture makes the old Start stale and duplicate commands share one read',{timeout:15000},async t=>{
  const reading=Promise.withResolvers(),baseline=Promise.withResolvers();
  t.after(()=>baseline.resolve());
  let reads=0;const f=await researchFixture(t,{usageFetchImpl:async()=>{reads++;if(reads===1){reading.resolve();await baseline.promise;}
    return new Response(JSON.stringify({data:{usage:1}}));}});
  await f.post('/provider/key',{key:'synthetic-http-cost-key',commandId:1});
  const starting=f.post('/provider/control',{action:'start',newSession:true,commandId:2});
  assert.equal(await Promise.race([reading.promise.then(()=>true),starting.then(()=>false)]),true,'Start returned before cost capture');
  const duplicate=f.post('/provider/control',{action:'start',newSession:true,commandId:2});
  await new Promise(setImmediate);assert.equal(reads,1);
  const stopped=await f.post('/provider/control',{action:'stop',commandId:3}).then(r=>r.json());assert.equal(stopped.running,false);
  baseline.resolve();assert.equal((await starting.then(r=>r.json())).running,false);assert.equal((await duplicate.then(r=>r.json())).running,false);
  assert.equal((await f.get('/provider/status').then(r=>r.json())).running,false);assert.equal(f.modelCalls(),0);
  assert.doesNotMatch(JSON.stringify(await f.get('/research').then(r=>r.json())),/synthetic-http-cost-key|key-cost-study|usageDollars/);
});

test('an original accepted HTTP forecast persists its public review once without adding research to model inputs',async t=>{
  const f=await researchFixture(t,{modelReply:async(_url,options)=>{
    assert.doesNotMatch(options.body,/research-panel|research-public-plan|key-cost-study|PRIVATE_CANARY/);
    return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:0,input_tokens:100},answers:{
      action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},settlement_yes:{type:'noul',noul:.8},
      strength:{type:'score',score:8,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===8?1:0]))}}}));}});
  const {cycle}=await f.connect(),at=new Date(f.now()).toISOString(),title='BTC 15 min · 6:30–6:45 PM EST';
  const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const observation=Records.sanitizeObservation({sourceUrl:'https://robinhood.com/events/research-http-original',title,terms,window:terms.window,observedAt:at,sourceHealth:health,
    acquisition:{generation:cycle.generation,cycleId:cycle.cycleId,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
    spotContext:{price:'$101.00',observedAt:at,...health},pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:59,ask:60},{side:'NO',threshold:'100.00',condition:'or above',bid:29,ask:30}]});
  assert.equal((await f.post('/records',{type:'observation',at,observation})).status,201);
  await f.post('/entry',{roundKey:observation.roundKey,state:'none',hold:false});
  await f.post('/provider/key',{key:'synthetic-research-key',commandId:1});
  const started=await f.post('/provider/control',{action:'start',newSession:true,commandId:2}).then(r=>r.json());assert.equal(started.running,true);
  assert.equal((await f.post('/provider/tick',{}).then(r=>r.json())).status,'forecast_recorded');
  const research=await f.get('/research').then(r=>r.json());assert.equal(research.status,'ready');assert.equal(research.plans.length,1);
  const original=research.plans[0];assert.equal(original.plan.schemaVersion,'research-public-plan/v1');assert.equal(original.plan.sides.YES.quantity,1);
  const bytes=fs.readFileSync(f.logFile+'.shadow.jsonl','utf8');assert.doesNotMatch(bytes,/synthetic-research-key|privateFacts|actualTradeCosts|key-cost-study/);
  f.advance(6000);const expired=await f.get('/research').then(r=>r.json());assert.deepEqual(expired.plans[0],original);assert.equal(f.modelCalls(),1);
  assert.equal(fs.readFileSync(f.logFile+'.shadow.jsonl','utf8'),bytes,'reading an expired plan never rewrites it');
});
