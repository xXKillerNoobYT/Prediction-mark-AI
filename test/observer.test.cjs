const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {windowUtc,wait,hypotheticalNet} = require('../extension/market.js');
const {sanitize,parseDecision,createServer} = require('../companion/server.cjs');

function manualUiReport(now,index=1){return {version:1,view:`00000000-0000-4000-8000-${String(index).padStart(12,'0')}`,sequence:1,capturedAt:now,surface:'panel',
  buy:{YES:{hidden:false,disabled:false,blocker:null},NO:{hidden:false,disabled:true,blocker:'strength_below_entry_threshold'}},
  context:{bookPresent:true,bookTagged:true,bookReady:true,activeRun:true,nativeBindingPresent:true},privateStatus:'OFF'};}
function manualUiReportV2(now,index=1){const value=manualUiReport(now,index);return {...value,version:2,
  context:{...value.context,verification:{nativeFresh:true,bookFresh:true,bookSchema:true,bookRoundComplete:true,nativeMatchesPublic:true,bookMatchesNative:true}},
  ticket:{state:'verified',reason:'none'}};}

test('B2 context verification boundary preserves v1 and rejects partial or private v2 reports',()=>{
  const P=require('../extension/public-records.js'),good=manualUiReportV2(1);
  assert.deepEqual(P.sanitizeManualUiDiagnostic(good),good);assert.deepEqual(P.sanitizeManualUiDiagnostic(manualUiReport(1)),manualUiReport(1));
  const absent=structuredClone(good);delete absent.context.verification;
  for(const value of [absent,...[null,[],{}, {nativeFresh:true},{...good.context.verification,nativeFresh:'true'},
    {...good.context.verification,privateIdentity:'PRIVATE'}].map(verification=>({...good,context:{...good.context,verification}})),
    ...[null,[],{}, {state:'verified',reason:'PRIVATE'},{state:'verified',reason:'unknown'},{state:'unknown',reason:'none'},
      {state:'unverified',reason:'none'},{state:'PRIVATE',reason:'unknown'},{state:'unknown',reason:'unknown',private:'PRIVATE'}].map(ticket=>({...good,ticket})),
    {...good,version:1},{...good,extra:'PRIVATE'}])assert.throws(()=>P.sanitizeManualUiDiagnostic(value));
  const allowed=['ticket_not_open','current_market_not_verified','contracts_or_limit_price_label','ticket_contract_identity','ticket_target_pending','ambiguous_ticket','selected_side_or_action','limit_price_unit','buy_in_contracts','time_in_force','unknown'];
  for(const reason of allowed){const value={...good,ticket:{state:'unverified',reason}};assert.deepEqual(P.sanitizeManualUiDiagnostic(value),value);}
  const max={...good,sequence:Number.MAX_SAFE_INTEGER,capturedAt:Number.MAX_SAFE_INTEGER,surface:'legacy-popup',privateStatus:'unknown',
    buy:{YES:{hidden:false,disabled:true,blocker:'forecast_unavailable_or_changed'},NO:{hidden:false,disabled:true,blocker:'forecast_unavailable_or_changed'}},
    context:Object.fromEntries(Object.keys(good.context).map(k=>[k,k==='verification'?Object.fromEntries(Object.keys(good.context.verification).map(k=>[k,false])):false])),
    ticket:{state:'unverified',reason:'contracts_or_limit_price_label'}};
  assert.deepEqual(P.sanitizeManualUiDiagnostic(max),max);assert.ok(Buffer.byteLength(JSON.stringify({manualUiDiagnostic:max}))<=1024);
  const extended={...max,startup:{state:'unavailable',code:'LAUNCH_RECONCILIATION_REQUIRED',checkedAt:Number.MAX_SAFE_INTEGER},
    lastBuy:{side:'YES',stage:'prepare',reason:'forecast_unavailable_or_changed'},
    ticket:{state:'unverified',reason:'current_market_not_verified',identityReason:'split_direction_only'}};
  assert.deepEqual(P.sanitizeManualUiDiagnostic(extended),extended);
  assert.ok(Buffer.byteLength(JSON.stringify({manualUiDiagnostic:extended}))<=1024);
  for(const invalid of [{code:'raw data'},{state:'raw data'},{checkedAt:-1},{checkedAt:1.1},{extra:'PRIVATE'}])
    assert.throws(()=>P.sanitizeManualUiDiagnostic({...extended,startup:{...extended.startup,...invalid}}));
  assert.throws(()=>P.sanitizeManualUiDiagnostic({...extended,capturedAt:1}));
});

test('B1 Manual UI diagnostic boundary rejects arbitrary data and preserves finite facts only',()=>{
  const P=require('../extension/public-records.js'),now=Date.parse('2026-11-14T23:34:00Z'),good=manualUiReport(now);
  assert.deepEqual(P.sanitizeManualUiDiagnostic(good),good);
  for(const value of [null,[],{},...[
    {view:'private-profile-id'},{sequence:0},{sequence:NaN},{sequence:'1'},{capturedAt:Infinity},{capturedAt:'time'},
    {privateStatus:'SECRET_REASON'},{surface:'private-tab-url'},{extra:'PRIVATE'},
    {context:{...good.context,bookReady:'true'}},{context:{...good.context,accountBalance:100}},
    {buy:{...good.buy,YES:{...good.buy.YES,blocker:'ARBITRARY_PRIVATE'}}},
    {buy:{...good.buy,YES:{...good.buy.YES,disabled:true}}},{buy:{...good.buy,MAYBE:null}},
  ].map(delta=>({...good,...delta}))])assert.throws(()=>P.sanitizeManualUiDiagnostic(value));
  const absent={...good,buy:{YES:null,NO:null}};assert.deepEqual(P.sanitizeManualUiDiagnostic(absent),absent);
  for(const reason of ['ratings_only','ticket_unverified','coverage_unverified','current_market_unverified','current_market_not_verified','provider_busy','private_identity_unverified','private_data_stale'])
    assert.equal(P.manualUiBlocker(reason),reason);
  for(const reason of ['ticket_unverified','coverage_unverified','spending_limit_reached','PRIVATE_STRING'])
    assert.deepEqual(P.sanitizeEntryDiagnostics({phase:'held',reason}),{phase:'held',reason:reason==='PRIVATE_STRING'?'other_gate':reason});
  assert.equal(P.manualUiBlocker('own_run_unavailable'),'own_run_unavailable');assert.equal(P.manualUiBlocker('PRIVATE_STRING'),'unrecognized_blocker');
  for(const reason of ['entry_edge_not_positive','no_eligible_opportunity','entry_quantity_invalid','opposite_entry_fill_unresolved'])assert.equal(P.manualUiBlocker(reason),reason);
  for(const reason of ['fresh_entry_evidence_required','quote_state_unverified','reviewed_edge_not_positive','entry_threshold_invalid','own_quarter_identity_changed','current_entry_already_attempted'])assert.equal(P.manualUiBlocker(reason),reason);
});

for(const version of [1,2])test(`B1 Manual UI diagnostic v${version} actual route is RAM only, ordered, age bounded and cannot issue collector controls`,async t=>{
  const reportAt=version===1?manualUiReport:manualUiReportV2;
  const vm=require('node:vm'),{createRequire}=require('node:module'),{Readable}=require('node:stream');
  const filename=require.resolve('../companion/server.cjs'),scopedRequire=createRequire(filename),folder=fs.mkdtempSync(path.join(os.tmpdir(),'manual-ui-diag-'));
  const logFile=path.join(folder,'public.jsonl');fs.writeFileSync(logFile,'');let now=Date.parse('2026-11-14T23:34:00Z'),stops=0,controls=0,network=0;
  const fake={isRunning:()=>false,runtimeState:()=>({state:'configured_stopped',running:false}),status:()=>({configured:true,running:false,settings:{}}),
    stop(){stops++;},control(){controls++;},reconcileContext(){},simulationState:()=>({running:false,forecast:null})};
  const context={module:{exports:{}},require:name=>name==='./provider-session.cjs'?{createProviderSession:()=>fake}:scopedRequire(name),
    __dirname:path.dirname(filename),__filename:filename,Buffer,structuredClone,setInterval,clearInterval,setTimeout,clearTimeout};
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),context,{filename});
  const servers=[];
  function open(){const deny=async()=>{network++;throw Error('no network');};
    const server=context.module.exports.createServer({extensionId:'c'.repeat(32),logFile,now:()=>now,fetchImpl:deny,publicFetchImpl:deny,
      repairDispatcherFactory:()=>({status:()=>({}),close(){}}),shadowLedgerFactory:()=>({close(){}}),settlementReaderFactory:()=>({close(){}})});
    server.address=()=>({port:18765});servers.push(server);const handler=server.listeners('request')[0];
    return (method,url,body,headers={})=>new Promise((resolve,reject)=>{
      const req=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);Object.assign(req,{method,url,
        headers:{host:'127.0.0.1:18765',origin:'chrome-extension://'+'c'.repeat(32),'content-type':'application/json','x-market-observer':'1',...headers},setTimeout(){},destroy:reject});
      const res={writeHead(code){this.code=code;},end(text){resolve({code:this.code,body:JSON.parse(text)});}};
      Promise.resolve(handler(req,res)).catch(reject);
    });}
  t.after(()=>{for(const server of servers)server.emit('close');assert.ok(path.resolve(folder).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(folder,{recursive:true,force:true});});
  const route=open(),post=body=>route('POST','/collector',body),snapshot=async()=>(await route('GET','/snapshot')).body;
  assert.deepEqual((await snapshot()).manualUiDiagnostics,{version:1,views:[]});
  const first=reportAt(now);assert.equal((await post({manualUiDiagnostic:first})).code,200);
  let report=(await snapshot()).manualUiDiagnostics.views[0];assert.equal(report.receivedAt,now);assert.equal(report.stale,false);
  for(const body of [{manualUiDiagnostic:null},{manualUiDiagnostic:[]},{manualUiDiagnostic:first,active:false},
    {manualUiDiagnostic:first,diagnostics:{}},{manualUiDiagnostic:first,status:'burst'},
    {manualUiDiagnostic:first,commandId:100},{manualUiDiagnostic:{...first,raw:'PRIVATE'}}])assert.equal((await post(body)).code,400);
  assert.equal(stops,0);assert.equal(controls,0);
  assert.equal((await route('POST','/collector',{manualUiDiagnostic:first},{origin:'https://evil.example'})).code,403);
  now+=1000;assert.equal((await post({manualUiDiagnostic:first})).code,409);
  assert.equal((await post({manualUiDiagnostic:{...first,buy:{YES:null,NO:null}}})).code,409);
  assert.equal((await post({manualUiDiagnostic:{...first,sequence:2,capturedAt:first.capturedAt-1}})).code,409);
  report=(await snapshot()).manualUiDiagnostics.views[0];assert.equal(report.receivedAt,first.capturedAt);
  for(let index=2;index<=4;index++)assert.equal((await post({manualUiDiagnostic:reportAt(now,index)})).code,200);
  assert.equal((await post({manualUiDiagnostic:reportAt(now,5)})).code,409);
  now=first.capturedAt+4999;assert.equal((await snapshot()).manualUiDiagnostics.views.find(v=>v.view===first.view).stale,false);
  now++;assert.equal((await snapshot()).manualUiDiagnostics.views.find(v=>v.view===first.view).stale,true);
  assert.equal((await post({manualUiDiagnostic:{...first,sequence:2}})).code,409,'original capture is now5000ms old');
  assert.equal((await post({manualUiDiagnostic:reportAt(now+1,5)})).code,409);
  assert.equal((await post({manualUiDiagnostic:reportAt(now-4999,5)})).code,200,'only stale slot can be replaced');
  assert.equal((await snapshot()).manualUiDiagnostics.views.length,4);
  for(const endpoint of ['/context','/export','/provider/status','/safety']){
    const value=await route('GET',endpoint);assert.doesNotMatch(JSON.stringify(value.body),/manualUiDiagnostic|00000000-0000-4000|bookPresent|PRIVATE/);
  }
  assert.equal(fs.readFileSync(logFile,'utf8'),'');assert.equal(network,0);assert.equal(stops,0);assert.equal(controls,0);
  assert.deepEqual((await open()('GET','/snapshot')).body.manualUiDiagnostics,{version:1,views:[]});
  assert.equal((await post({active:false,commandId:1})).code,200);assert.equal(stops,1,'ordinary Stop route retained');
});

test('real entry handler and Manual workflow preserve acknowledgement provenance through Start recovery and rollover',async t=>{
  const vm=require('node:vm'),{createRequire}=require('node:module'),{Readable}=require('node:stream');
  const P=require('../extension/public-records.js'),Market=require('../extension/market.js'),Workflow=require('../extension/workflow-session.js');
  const filename=require.resolve('../companion/server.cjs'),scopedRequire=createRequire(filename),directory=fs.mkdtempSync(path.join(os.tmpdir(),'entry-gate-'));
  const logFile=path.join(directory,'synthetic-public.jsonl'),iso=n=>new Date(n).toISOString();
  let now=Date.parse('2026-11-14T23:34:00Z'),running=false,settings={intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5};
  let anchor=Math.floor(now/900000)*900000,options,runtimeReads=0,statusReads=0,networkCalls=0;
  let recovery=false;const view=()=>({configured:true,running,requestInFlight:false,analysisResumePending:recovery,forecastRefreshPending:false,state:running?'running':'configured_stopped',
    settings,safety:{ready:!recovery,state:recovery?'syncing':'healthy',acquisitionGrace:recovery,resumeAvailable:true,observerInstanceId:'synthetic-entry-worker'},
    analysisSession:{phase:'active',anchorStart:iso(anchor),deadline:iso(anchor+settings.roundLimit*900000),limit:settings.roundLimit}});
  const fake={isRunning:()=>running,runtimeState(){runtimeReads++;return {running,state:view().state};},status(){statusReads++;return view();},reconcileContext(){},simulationState:()=>({running,forecast:null})};
  const controlledRequire=name=>name==='./provider-session.cjs'?{createProviderSession(config){options=config;
    assert.equal(config.getEligibility('cold-construction').researchRunning,false,'cold construction must not enter a provider TDZ');return fake;}}:scopedRequire(name);
  const context={module:{exports:{}},require:controlledRequire,__dirname:path.dirname(filename),__filename:filename,Buffer,structuredClone,setInterval,clearInterval,setTimeout,clearTimeout};
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),context,{filename});
  const denyNetwork=async()=>{networkCalls++;throw Error('unexpected network');};
  const server=context.module.exports.createServer({extensionId:'c'.repeat(32),logFile,now:()=>now,fetchImpl:denyNetwork,publicFetchImpl:denyNetwork,
    repairDispatcherFactory:()=>({status:()=>({}),drain:async()=>{},close(){}}),shadowLedgerFactory:()=>({observe(){},close(){}}),settlementReaderFactory:()=>({close(){}})});
  server.address=()=>({port:18765});t.after(()=>{server.emit('close');assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(directory,{recursive:true,force:true});});
  const handler=server.listeners('request')[0];
  const route=(method,url,body)=>new Promise((resolve,reject)=>{
    const req=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);
    Object.assign(req,{method,url,headers:{host:'127.0.0.1:18765',origin:'chrome-extension://'+'c'.repeat(32),'content-type':'application/json','x-market-observer':'1'},setTimeout(){},destroy:reject});
    const res={writeHead(code){this.code=code;},end(text){try{resolve({code:this.code,body:JSON.parse(text)});}catch(error){reject(error);}}};
    Promise.resolve(handler(req,res)).catch(reject);
  });
  const makeObservation=(minute)=>{
    const title=`BTC 15 min · 6:${minute}–${minute==='30'?'6:45':'7:00'} PM EST`;
    const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+(minute==='30'?'6:45':'7:00')+" PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:"+minute+" PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
    const health={sourceStatus:'fresh',lastReadAt:iso(now),lastSourceUpdateAt:iso(now)};
    return P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-entry-'+minute,title,terms,window:terms.window,observedAt:iso(now),sourceHealth:health,
      spotContext:{price:'$101.00',observedAt:iso(now),...health},pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:59,ask:60}]});
  };
  let observation=makeObservation('30');assert.equal((await route('POST','/records',{type:'observation',at:iso(now),observation})).code,201);
  const entry=async()=>{const response=await route('GET','/entry');assert.equal(response.code,200);return response.body;};
  let e=await entry();assert.equal(e.origin,'default');assert.equal(e.state,'unknown');assert.equal(e.hold,true);assert.equal(P.researchEntryAllowed(e,observation.roundKey,{running:true,now}),false);
  const controls=[],flow=Workflow.create({now:()=>now,readProvider:async()=>view(),configureProvider:async value=>{settings=value;},ensureObservations:async()=>{},pauseActions:async()=>true,
    controlProvider:async value=>{controls.push(value.action);running=value.action!=='stop';if(value.newSession)anchor=Math.floor(now/900000)*900000;return view();},
    automatic:{status:()=>({state:'disarmed'}),disarm(){},pauseRecovery(){}}});
  assert.equal((await flow.start({mode:'manual',cycleLimit:5,limits:{...Workflow.defaults}})).state,'running');
  assert.equal((await entry()).researchRunning,false,'a running provider without an entry capability cannot authorize a buy');
  let ratingsOnly=false;
  fake.entryResearchRunning=()=>running&&!ratingsOnly;
  e=await entry();assert.equal(e.state,'unknown');assert.equal(e.hold,true);assert.equal(P.researchEntryAllowed(e,observation.roundKey,{running:true,now}),true);
  ratingsOnly=true;
  assert.equal(P.researchEntryAllowed(await entry(),observation.roundKey,{running:true,now}),false,'Manual ratings grant no entry authority');
  ratingsOnly=false;
  const reads=statusReads,callback=options.getEligibility(observation.roundKey);assert.equal(callback.origin,'default');assert.equal(callback.researchRunning,true);assert.equal(statusReads,reads,'eligibility must not call status recursively');
  assert.equal(options.getEligibility('other').researchRunning,false);
  assert.equal((await route('POST','/entry',{roundKey:observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:iso(now)})).code,200);
  e=await entry();assert.equal(e.origin,'user');assert.equal(P.researchEntryAllowed(e,observation.roundKey,{running:true,now}),false,'client provenance cannot turn Pause into a default');
  recovery=true;running=false;await flow.refresh();assert.equal(flow.status().recoveryPending,true);
  running=true;recovery=false;await flow.refresh();assert.equal(flow.status().state,'running');assert.equal((await entry()).origin,'user');
  await flow.stop();assert.equal((await entry()).researchRunning,false);await flow.start({mode:'manual',cycleLimit:5,limits:{...Workflow.defaults}});
  assert.equal(P.researchEntryAllowed(await entry(),observation.roundKey,{running:true,now}),false,'Start must not clear an explicit hold');
  assert.equal((await route('POST','/entry',{roundKey:observation.roundKey,state:'filled',hold:true})).code,200);
  assert.equal((await route('POST','/entry',{roundKey:observation.roundKey,state:'none',hold:false,origin:'default'})).code,409);
  assert.equal((await route('POST','/entry',{roundKey:'other',state:'none',hold:false})).code,400);
  assert.equal((await route('POST','/entry',{roundKey:observation.roundKey,state:'invalid',hold:false})).code,400);
  now+=900000;observation=makeObservation('45');assert.equal((await route('POST','/records',{type:'observation',at:iso(now),observation})).code,201);
  e=await entry();assert.equal(e.origin,'default');assert.equal(e.state,'unknown');assert.equal(e.hold,true);assert.equal(P.researchEntryAllowed(e,observation.roundKey,{running:true,now}),true);
  assert.ok(runtimeReads>0);assert.equal(networkCalls,0);assert.equal(server.listening,false);assert.deepEqual(controls,['start','stop','start']);
  assert.doesNotMatch(fs.readFileSync(logFile,'utf8'),/"(?:position|orders|hold|origin|researchRunning)":/);
});
test('UTC windows reject invalid dates, timezone and duration', () => {
  assert.deepEqual(windowUtc('November 14, 2026','BTC 15 min · 6:15–6:30 PM EST'),{start:'2026-11-14T23:15:00.000Z',end:'2026-11-14T23:30:00.000Z'});
  assert.equal(windowUtc('November 14, 2026','BTC 15 min · 6:15–6:30 PM EDT'),null);
  assert.equal(windowUtc('February 30, 2026','BTC 15 min · 6:15–6:30 PM EST'),null);
  assert.equal(windowUtc('November 14, 2026','BTC 15 min · 6:15–6:45 PM EST'),null);
});
test('hold and unknown inputs never yield an entry', () => {
  assert.equal(wait(null).action,'WAIT');
  const r=wait({observedAt:'2026-11-14T23:15:00Z',window:{end:'2026-11-14T23:30:00Z'}},Date.parse('2026-11-14T23:31:00Z'));
  assert.equal(r.limitCents,null); assert.match(r.reasons.join(' '),/expired/);
});
test('hypothetical fees count both transactions',()=>{assert.equal(hypotheticalNet(40,60),16); assert.equal(hypotheticalNet(40,100,false),58); assert.throws(()=>hypotheticalNet(-1,20));});
test('records discard unrecognized and private fields',()=>{
  const rec=sanitize({type:'observation',at:'2026-11-14T23:15:00Z',observation:{sourceUrl:'https://robinhood.com/events/abc',observedAt:'2026-11-14T23:15:00Z',labels:['secret-token','Yes · $63,703.82 or above'],quotes:['Bid 34¢ · Ask 35¢'],unknownGaps:['private'],balance:'secret'}});
  assert.deepEqual(rec.observation.labels,['Yes · $63,703.82 or above']); assert.doesNotMatch(JSON.stringify(rec),/secret|private/);
  assert.throws(()=>sanitize({type:'buy',at:'2026-11-14T23:15:00Z'}));
});
test('provider response validation is offline',()=>{
  const response={model:'~typesafe/jev-latest',usage:{cost:0},answers:{action:{type:'choice',choice:'WAIT',confidence:.7,probabilities:{WAIT:.7,YES:.2,NO:.1}}}};
  assert.equal(parseDecision(response).choice,'WAIT'); response.usage.cost=-1; assert.throws(()=>parseDecision(response));
});
test('loopback rejects wrong origin and buy route and deduplicates', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-')); const id='a'.repeat(32); const server=createServer({extensionId:id,logFile:path.join(dir,'log')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const testOrigin = 'http://127.0.0.1:' + server.address().port; t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const post=(url,origin,body)=>fetch(testOrigin+url,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1','Connection':'close'},body:JSON.stringify(body)});
  const record={type:'signal',at:'2026-11-14T23:15:00Z',action:'WAIT'};
  assert.equal((await post('/records','https://evil.example',record)).status,403);
  assert.equal((await post('/buy','chrome-extension://'+id,record)).status,404);
  assert.equal((await post('/records','chrome-extension://'+id,record)).status,201);
  assert.equal((await post('/records','chrome-extension://'+id,record)).status,200);
  assert.equal(fs.readFileSync(path.join(dir,'log'),'utf8').trim().split('\n').length,1);
});

test('mock provider returns an advisory action without a trade or forecast', async()=>{
  const {offlineDecision}=require('../companion/jev.cjs');
  const result=await offlineDecision({window:null,quotes:[]}, async request=>{
    assert.equal(request.model,'~typesafe/jev-latest');
    assert.equal(request.questions.action.type,'choice');
    return {model:'~typesafe/jev-latest',usage:{cost:0},answers:{action:{type:'choice',choice:'YES',confidence:.8,probabilities:{WAIT:.1,YES:.8,NO:.1}}}};
  });
  assert.equal(result.decision.choice,'YES'); assert.equal(result.effectiveAction,undefined);
  await assert.rejects(offlineDecision({},null));
});

test('experimental forecasts support a bounded limit only with all gates satisfied',()=>{
  const {recommend}=require('../extension/market.js');
  const now=Date.parse('2026-11-14T23:26:36Z');
  const base={entryHold:false,entryState:'none',observation:{observedAt:'2026-11-14T23:26:36Z',window:{start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'},terms:{source:'designated source',condition:'at or above threshold',averaging:'specified average',cutoff:'23:30 UTC'},asks:{YES:70,NO:70}},forecasts:[{kind:'uncalibrated',side:'YES',probability:.92,method:'fixture method',version:'1',assumptions:['historical fixture']},{kind:'uncalibrated',side:'NO',probability:.08,method:'fixture method',version:'1',assumptions:['historical fixture']}],fees:{kind:'scenario',cents:2,label:'two cents assumed'},marginCents:5};
  const result=recommend(base,now);
  assert.equal(result.action,'BUY YES'); assert.equal(result.limitCents,85); assert.equal(result.expiry,'2026-11-14T23:27:06.000Z');
  assert.equal(recommend({...base,entryHold:true},now).action,'WAIT');
  assert.equal(recommend({...base,forecasts:null},now).action,'WAIT');
  assert.equal(recommend({...base,fees:{kind:'scenario',cents:2}},now).action,'WAIT');
  assert.equal(recommend({...base,observation:{...base.observation,terms:null}},now).action,'WAIT');
  assert.equal(recommend(base,now+31000).action,'WAIT');
  assert.equal(recommend({...base,observation:{...base.observation,asks:{YES:86,NO:70}}},now).limitCents,null);
});
test('early exit fixture uses the stated hypothetical fees',()=>assert.equal(hypotheticalNet(60,70),6));

test('midnight and noon windows use the correct Eastern meridiem',()=>{
  assert.deepEqual(windowUtc('November 14, 2026','BTC 15 min · 11:45–12:00 PM EST'),{start:'2026-11-14T16:45:00.000Z',end:'2026-11-14T17:00:00.000Z'});
  assert.deepEqual(windowUtc('November 14, 2026','BTC 15 min · 11:45–12:00 AM EST'),{start:'2026-11-15T04:45:00.000Z',end:'2026-11-15T05:00:00.000Z'});
});

test('About accepts exact midnight cross-date settlement terms and rejects unrelated dates or invalid intervals',()=>{
  const {parseAbout}=require('../extension/market.js');
  const title='BTC 15 min · 11:45–12:00 AM EST';
  const make=(end,start)=>`Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 12:00 AM EST on ${end} is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 11:45 PM EST on ${start}, then the market resolves to Yes.`;
  for(const [end,start,expected] of [['Nov 15, 2026','November 14, 2026','2026-11-15T04:45:00.000Z'],
    ['Dec 1, 2026','November 30, 2026','2026-12-01T04:45:00.000Z'],['Jan 1, 2027','December 31, 2026','2027-01-01T04:45:00.000Z']]) {
    const value=parseAbout(make(end,start),title,null);assert.ok(value);assert.equal(value.window.start,expected);
    assert.equal(Date.parse(value.window.end)-Date.parse(value.window.start),900000);assert.match(value.condition,/is at least/);
  }
  for(const text of [make('Nov 16, 2026','November 14, 2026'),make('Nov 31, 2026','November 30, 2026'),
    make('Nov 15, 2026','November 14, 2026').replace('12:00 AM','12:15 AM')])assert.equal(parseAbout(text,title,null),null);
});

test('displayed thresholds accept zero one or two decimals and normalize before terms quote and round identity',()=>{
  const M=require('../extension/market.js'),P=require('../extension/public-records.js');
  for(const [raw,canonical]of [['100','100.00'],['100.2','100.20'],['100.20','100.20'],['1,000.2','1,000.20']])assert.equal(M.normalizeThreshold(raw),canonical);
  for(const raw of ['1,00.20','00.20','100.234','1e2','-100','100.','1,,000.2'])assert.equal(M.normalizeThreshold(raw),null);
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const make=value=>`Will the price of Bitcoin be at or above the $${value} target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.`;
  const terms=M.parseAbout(make('100.2'),title,null);assert.equal(terms.threshold,'100.20');assert.equal(terms.displayThreshold,'100.2');
  const pair=M.quotePair('Yes · $100.20 or above','Bid 32¢ · Ask 33¢');
  const o=P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/decimal-fixture',title,terms,window:terms.window,observedAt:'2026-11-14T23:34:00Z',pairs:[pair]});
  assert.equal(o.threshold,'100.20');assert.equal(o.conflicts.length,0);assert.equal(o.terms.displayThreshold,'100.2');
  const second=P.sanitizeObservation({...o,terms:M.parseAbout(make('100.20'),title,null)});
  assert.equal(P.marketFingerprint(o,null),P.marketFingerprint(second,null));
  assert.equal(M.roundKey(terms.window,'100.2',o.sourceUrl),M.roundKey(terms.window,'100.20',o.sourceUrl));
});
test('quote pairs require an unambiguous labeled side and bounded bid ask',()=>{
  const {quotePair,roundKey}=require('../extension/market.js');
  const q=quotePair('Yes · $63,703.82 or above','Bid 69¢ · Ask 70¢');
  assert.deepEqual(q,{side:'YES',threshold:'63,703.82',condition:'or above',bid:69,ask:70});
  assert.equal(quotePair('Yes · $63,703.82 or above','Bid 71¢ · Ask 70¢'),null);
  assert.equal(roundKey({start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'},q.threshold,null),null);
  assert.match(roundKey({start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'},q.threshold,'https://robinhood.com/events/example'),/2026-11-14T23:15:00.000Z/);
});
test('live adapter is disabled by default and mock transport is bounded',async()=>{
  const {createAdapter}=require('../companion/jev.cjs'); let calls=0;
  const mock=async(url,options)=>{ calls++; assert.equal(url,'https://openrouter.ai/api/alpha/decisions'); assert.equal(JSON.parse(options.body).model,'~typesafe/jev-latest'); return new Response(JSON.stringify({model:'~typesafe/jev-latest',usage:{cost:0},answers:{action:{type:'choice',choice:'WAIT',confidence:.7,probabilities:{WAIT:.7,YES:.2,NO:.1}}}})); };
  await assert.rejects(createAdapter({fetchImpl:mock})({})); assert.equal(calls,0);
  const adapter=createAdapter({enabled:true,key:'test-only',fetchImpl:mock,now:()=>100000});
  assert.equal((await adapter({})).choice,'WAIT'); await assert.rejects(adapter({})); assert.equal(calls,1);
});

test('reported outcomes require a preceding signal reference',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-')); const id='b'.repeat(32); const server=createServer({extensionId:id,logFile:path.join(dir,'log')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const testOrigin = 'http://127.0.0.1:' + server.address().port; t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const post=body=>fetch(testOrigin + '/records',{method:'POST',headers:{Origin:'chrome-extension://'+id,'Content-Type':'application/json','X-Market-Observer':'1','Connection':'close'},body:JSON.stringify(body)});
  const at='2026-11-14T23:15:00Z',reference='c'.repeat(64),result={type:'user_reported_outcome',at,reference,outcome:'loss'};
  assert.equal((await post(result)).status,400);
  assert.equal((await post({type:'signal',at,reference,action:'WAIT'})).status,201);
  assert.equal((await post(result)).status,201);
});

test('rollover destination must be a current later fifteen-minute window',()=>{
  const {validDestination}=require('../extension/market.js');
  const old={end:'2026-11-14T23:30:00Z'}, next={start:'2026-11-14T23:30:00Z',end:'2026-11-14T23:45:00Z'};
  assert.equal(validDestination(old,next,Date.parse('2026-11-14T23:31:00Z')),true);
  assert.equal(validDestination(old,next,Date.parse('2026-11-14T23:29:59Z')),false);
  assert.equal(validDestination(old,{start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'},Date.parse('2026-11-14T23:31:00Z')),false);
  assert.equal(validDestination(old,null,Date.parse('2026-11-14T23:31:00Z')),false);
});

test('discovery accepts BTC event links without depending on slug dates',()=>{
  const {discoveryCandidate}=require('../extension/market.js');
  const label='Nov 14 BTC 15 min · 6:00–6:15 PM EST';
  assert.equal(discoveryCandidate('/events/87523491-590f-4cca-a644-05788aa544f2',label),true);
  assert.equal(discoveryCandidate('/events/btc-15-min-63-46342-target-nov-14-2026?source=prediction_hub_card',label),true);
  assert.equal(discoveryCandidate('/events/abc?source=event_contract_position',label),false);
  assert.equal(discoveryCandidate('https://elsewhere.example/events/abc',label),false);
  assert.equal(discoveryCandidate('/events/abc','ETH 15 min'),false);
});

test('About terms parse exact settlement condition and reject a conflicting window',()=>{
  const {parseAbout}=require('../extension/market.js');
  const about="About Will the price of Bitcoin be at or above the $63,713.28 target price at the end of the 15-minute window? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const w={start:'2026-11-14T23:30:00.000Z',end:'2026-11-14T23:45:00.000Z'};
  const result=parseAbout(about,'BTC 15 min · 6:30–6:45 PM EST',w);
  assert.equal(result.threshold,'63,713.28'); assert.match(result.condition,/is at least/); assert.equal(result.source,"CF Benchmarks' BRTI");
  assert.equal(parseAbout(about,'BTC 15 min · 6:15–6:30 PM EST',{start:'2026-11-14T23:15:00.000Z',end:'2026-11-14T23:30:00.000Z'}),null);
});

test('strength six watches, seven qualifies, and reported entry prevents re-entry',()=>{
  const {recommend}=require('../extension/market.js'); const now=Date.parse('2026-11-14T23:26:36Z');
  const forecast=(side,probability)=>({kind:'uncalibrated',side,probability,method:'fixture',version:'1',assumptions:['fixture']});
  const input={entryHold:false,entryState:'none',observation:{observedAt:'2026-11-14T23:26:36Z',window:{start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'},terms:{source:'source',condition:'condition',averaging:'average',cutoff:'cutoff'},asks:{YES:70,NO:70}},fees:{kind:'scenario',cents:2,label:'assumed'},marginCents:5};
  const watch=recommend({...input,forecasts:[forecast('YES',.87),forecast('NO',.13)]},now);
  assert.equal(watch.action,'WAIT'); assert.equal(watch.displayAction,'WATCH YES'); assert.equal(watch.strength,6); assert.equal(watch.limitCents,null);
  assert.equal(recommend({...input,forecasts:[forecast('YES',.89),forecast('NO',.11)]},now).action,'BUY YES');
  assert.equal(recommend({...input,forecasts:[forecast('YES',.85),forecast('NO',.15)]},now).action,'WAIT');
  assert.equal(recommend({...input,entryState:'filled',forecasts:[forecast('YES',.95),forecast('NO',.05)]},now).action,'WAIT');
  assert.equal(recommend({...input,forecasts:[forecast('YES',.05),forecast('NO',.95)]},now).action,'BUY NO');
  assert.equal(recommend({...input,forecasts:[forecast('YES',.95),{side:'NO'}]},now).action,'WAIT');
});

test('snapshot reports unavailable, fresh, stale and stopped without private fields',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-')); const id='d'.repeat(32); let now=Date.parse('2026-11-14T23:26:36Z');
  const server=createServer({extensionId:id,logFile:path.join(dir,'log'),now:()=>now});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const testOrigin = 'http://127.0.0.1:' + server.address().port; t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const headers={Origin:'chrome-extension://'+id,'Content-Type':'application/json','X-Market-Observer':'1','Connection':'close'};
  const get=()=>fetch(testOrigin + '/snapshot',{headers:{Connection:'close'}}).then(r=>r.json());
  assert.equal((await get()).status,'unavailable');
  const at='2026-11-14T23:26:36Z';
  const record={type:'observation',at,observation:{sourceUrl:'https://robinhood.com/events/abc',observedAt:at,window:{start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'},pairs:[{side:'YES',threshold:'63,703.82',condition:'or above',bid:69,ask:70}],spotContext:{price:'$63,778.61',observedAt:at},balance:'private'}};
  assert.equal((await fetch(testOrigin + '/records',{method:'POST',headers,body:JSON.stringify(record)})).status,201);
  const fresh=await get(); assert.equal(fresh.status,'incomplete'); assert.equal(fresh.usable,false); assert.equal(fresh.selectedQuote.ask,70); assert.equal(fresh.spotStatus,'fresh'); assert.doesNotMatch(JSON.stringify(fresh),/private/);
  assert.equal((await fetch(testOrigin + '/snapshot',{headers:{Origin:'https://evil.example',Connection:'close'}})).status,403);
  now+=30000; assert.equal((await get()).status,'stale');
  assert.equal((await fetch(testOrigin + '/collector',{method:'POST',headers,body:JSON.stringify({active:false})})).status,200);
  assert.equal((await get()).collector,'stopped');
});

test('snapshot preserves About identity, independent spot and stop through late writes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-'));
  const id = 'e'.repeat(32);
  let now = Date.parse('2026-11-14T23:34:00Z');
  let providerCalls = 0;
  const server = createServer({extensionId:id, logFile:path.join(dir, 'log'), now:() => now,
    fetchImpl:async () => { providerCalls++; throw Error('should not run'); }});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const testOrigin = 'http://127.0.0.1:' + server.address().port;
  t.after(() => { server.close(); fs.rmSync(dir, {recursive:true, force:true}); });
  const headers = {Origin:'chrome-extension://' + id, 'Content-Type':'application/json',
    'X-Market-Observer':'1', Connection:'close'};
  const post = (route, body) => fetch(testOrigin + route,
    {method:'POST', headers, body:JSON.stringify(body)});
  const get = () => fetch(testOrigin + '/snapshot',
    {headers:{Connection:'close'}}).then(response => response.json());
  const text = "Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const title = 'BTC 15 min · 6:30–6:45 PM EST';
  const terms = require('../extension/market.js').parseAbout(text, title, null);
  const at = new Date(now).toISOString();
  const record = {type:'observation', at, observation:{
    sourceUrl:'https://robinhood.com/events/fixture', observedAt:at, title,
    window:terms.window, terms,
    pairs:[{side:'YES', threshold:'63,713.28', condition:'or above', bid:32, ask:33,
      thresholdProvenance:'About'}],
  }};
  assert.equal((await post('/records', {type:'spot', at,
    spot:{price:'$63,644.31', observedAt:at}})).status, 201);
  assert.equal((await post('/records', record)).status, 201);
  const fresh = await get();
  assert.equal(fresh.status, 'fresh');
  assert.equal(fresh.usable, true);
  assert.equal(fresh.thresholdProvenance, 'About');
  assert.match(fresh.terms.condition, /is at least/);
  assert.match(fresh.roundKey, /23:30:00/);
  assert.equal(fresh.exchangeContractId, null);
  assert.equal(fresh.spotContext.price, '$63,644.31');
  assert.equal((await post('/decisions', record)).status, 503);
  assert.equal(providerCalls, 0);
  assert.equal((await post('/collector', {active:false})).status, 200);
  now += 1000;
  record.at = record.observation.observedAt = new Date(now).toISOString();
  assert.equal((await post('/records', record)).status, 201);
  assert.equal((await post('/collector', {status:'burst'})).status, 200);
  assert.equal((await get()).collector, 'stopped');
  assert.equal((await get()).usable, false);
  assert.equal((await post('/collector', {active:true})).status, 200);
  assert.equal((await get()).usable, true);
  const original = record.observation.observedAt;
  record.at = record.observation.observedAt = '2026-11-14T23:33:59Z';
  await post('/records', record);
  assert.equal((await get()).observedAt, original);
  now += 60000;
  assert.equal((await get()).status, 'stale');
});

test('HTTP export reads only the configured repository log and rejects foreign origins', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-export-'));
  const logFile = path.join(dir, 'runtime', 'records.jsonl');
  const id = 'f'.repeat(32);
  const server = createServer({extensionId:id, logFile});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const testOrigin = 'http://127.0.0.1:' + server.address().port;
  t.after(() => { server.close(); fs.rmSync(dir, {recursive:true, force:true}); });
  const headers = {Origin:'chrome-extension://' + id, 'Content-Type':'application/json',
    'X-Market-Observer':'1', Connection:'close'};
  const at = '2026-11-14T23:30:00Z';
  const record = {type:'observation', at, observation:{
    sourceUrl:'https://robinhood.com/events/export-fixture', observedAt:at,
    title:'private-title', rawDOM:'private-DOM', balance:'secret',
  }};
  assert.equal((await fetch(testOrigin + '/records',
    {method:'POST', headers, body:JSON.stringify(record)})).status, 201);
  const response = await fetch(testOrigin + '/export', {headers:{Connection:'close'}});
  const value = await response.json();
  assert.equal(response.status, 200);
  assert.equal(value.metadata.recordCount, 1);
  assert.equal(value.metadata.coverage, 'companion_recorded_log');
  assert.equal(value.metadata.logDestination, logFile);
  assert.doesNotMatch(JSON.stringify(value), /secret|private-DOM|private-title|balance|rawDOM/);
  const foreign = await fetch(testOrigin + '/export',
    {headers:{Origin:'https://evil.example', Connection:'close'}});
  assert.equal(foreign.status, 403);
  assert.equal((await fetch(testOrigin + '/export?path=unrelated',
    {headers:{Connection:'close'}})).status, 403);
  const stop = await fetch(testOrigin + '/collector',
    {method:'POST', headers, body:JSON.stringify({active:false, commandId:200})});
  assert.equal(stop.status, 200);
  const lateStart = await fetch(testOrigin + '/collector',
    {method:'POST', headers, body:JSON.stringify({active:true, commandId:199})});
  assert.equal((await lateStart.json()).status, 'superseded');
  const snapshot = await fetch(testOrigin + '/snapshot', {headers:{Connection:'close'}});
  assert.equal((await snapshot.json()).collector, 'stopped');
});

test('loss diagnostics transmit only the recognized blocker codes',()=>{
  const P=require('../extension/public-records.js');
  for(const reason of ['loss_limit_reached','loss_budget_unverified']){
    assert.equal(P.manualUiBlocker(reason),reason);
    const internal={phase:'held',reason,runId:'private-run',exposureCents:771,maxLossCents:500,ledgerId:'private-ledger'};
    assert.deepEqual(P.sanitizeEntryDiagnostics(internal),{phase:'held',reason});
  }
  const arbitrary='loss_budget_unverified private details';
  assert.equal(P.manualUiBlocker(arbitrary),'unrecognized_blocker');
  assert.deepEqual(P.sanitizeEntryDiagnostics({phase:'held',reason:arbitrary}),{phase:'held',reason:'other_gate'});
});
