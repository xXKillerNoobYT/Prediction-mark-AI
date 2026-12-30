const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const childProcess=require('node:child_process');
const vm=require('node:vm');
const {createRequire}=require('node:module');
const {createServer}=require('../companion/server.cjs');

test('prior-order Start checks all four provider flags and returns only the current scoped safety result',async()=>{
  const {EventEmitter}=require('node:events');
  const file=require.resolve('../companion/server.cjs'),load=createRequire(file),moduleCopy={exports:{}};
  const flags={running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false};
  const generation='synthetic-generation';let admitted=false,scopeCalls=0,reportedGeneration=generation;
  const supervisor={observe:()=>({state:admitted?'healthy':'paused',ready:admitted,incidentId:admitted?null:'old',observerGeneration:reportedGeneration}),
    scopePriorOrderStart:()=>{scopeCalls++;admitted=true;return true;}};
  const chart=load('./btc-cycles.cjs');
  const modules={
    './btc-cycles.cjs':{...chart,createBtcCycles:()=>chart.createBtcCycles(':memory:')},
    './safety-supervisor.cjs':{createSafetySupervisor:()=>supervisor},
    './provider-session.cjs':{createProviderSession:()=>({status:()=>({...flags})})},
    './observer-transport.cjs':{attachObserver:()=>({status:()=>({}),acceptsRecord:()=>true})},
    './log-store.cjs':{readArchive:()=>({metadata:{},restoreRecords:[]})}
  };
  vm.runInNewContext(fs.readFileSync(file,'utf8'),{require:name=>modules[name]??load(name),module:moduleCopy,__dirname:path.dirname(file),__filename:file,
    Buffer,URL,structuredClone,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,console,process});
  const server=moduleCopy.exports.createServer({extensionId:'a'.repeat(32),logFile:'synthetic',shadowLedgerFactory:()=>({close(){}}),
    repairDispatcherFactory:()=>({close(){}})});
  server.address=()=>({port:4321});
  function post(origin='chrome-extension://'+'a'.repeat(32)){
    const req=new EventEmitter();Object.assign(req,{url:'/safety/prior-order-start',method:'POST',setTimeout(){},
      headers:{host:'127.0.0.1:4321',origin,'content-type':'application/json','x-market-observer':'1'}});
    return new Promise(resolve=>{
      let code;server.emit('request',req,{writeHead(n){code=n;},end(text){resolve({code,body:JSON.parse(text)});}});
      req.emit('data',Buffer.from(JSON.stringify({observerGeneration:generation})));req.emit('end');
    });
  }
  try{
    assert.equal((await post('https://example.invalid')).code,403);
    for(const name of Object.keys(flags))for(const value of [true,undefined]){
      flags[name]=value;assert.equal((await post()).code,409);flags[name]=false;
    }
    flags.manualRatingsPause={observerGeneration:generation};
    assert.equal((await post()).code,409);
    delete flags.manualRatingsPause;
    assert.equal(scopeCalls,0);
    const authorize=supervisor.scopePriorOrderStart;
    for(const reason of ['promotion_scope_market','promotion_scope_history','PRIVATE_CANARY']){
      supervisor.scopePriorOrderStart=(_proof,_observation,_accepted,refuse)=>{refuse?.(reason);return false;};
      const denied=await post();
      assert.equal(denied.code,409);
      assert.deepEqual(denied.body,{state:'paused',ready:false,incidentId:'old',observerGeneration:generation,
        entryRefusal:reason==='PRIVATE_CANARY'?'promotion_scope_refused':reason});
    }
    supervisor.scopePriorOrderStart=authorize;
    reportedGeneration='replacement';assert.equal((await post()).code,409);
    admitted=false;reportedGeneration=generation;const result=await post();
    assert.equal(result.code,200);assert.deepEqual(result.body,{state:'healthy',ready:true,incidentId:null,observerGeneration:generation});
  }finally{server.emit('close');}
});

test('snapshot status path keeps safety current without building an unused provider packet',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'snapshot-state-'));
  const source=require.resolve('../companion/server.cjs'),originalRequire=createRequire(source),loaded={exports:{}};
  let packets=0,now=Date.parse('2026-11-22T03:00:00Z'),modelCalls=0;
  const requireWithHistory=name=>{
    const value=originalRequire(name);if(name!=='./market-context.cjs')return value;
    return {...value,createHistory(){const history=value.createHistory();return {...history,packet(...args){packets++;return history.packet(...args);}};}};
  };
  vm.runInNewContext(fs.readFileSync(source,'utf8'),{require:requireWithHistory,module:loaded,__dirname:path.dirname(source),__filename:source,
    Buffer,URL,structuredClone,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,console,process});
  const server=loaded.exports.createServer({extensionId:'a'.repeat(32),logFile:path.join(dir,'log'),now:()=>now,healthIntervalMs:60000,
    credentialStore:{supported:true,load:()=> 'fake-snapshot-state-key'},fetchImpl:async()=>{modelCalls++;throw Error('no model request');}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();const resolved=fs.realpathSync(dir);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved),/^snapshot-state-/);fs.rmSync(resolved,{recursive:true,force:true});});
  const get=async route=>(await fetch('http://127.0.0.1:'+server.address().port+route,{headers:{Connection:'close'}})).json();
  const first=await get('/snapshot');
  assert.equal(first.providerState,'configured_stopped');assert.equal(first.providerRunning,false);assert.equal(first.safety.state,'syncing');
  assert.equal(packets,0,'observations do not request a model history packet');
  now+=120001;
  const fault=await get('/snapshot');assert.equal(fault.providerState,'configured_stopped');assert.equal(fault.providerRunning,false);
  assert.equal(fault.safety.state,'paused');assert.equal(fault.safety.ready,false);assert.equal(packets,0);
  const full=await get('/provider/status');assert.equal(full.state,'configured_stopped');assert.equal(full.running,false);
  assert.equal(full.workflowStep,'before_start');
  assert.match(full.workflowNote,/Start Manual starts Jev/);
  assert.equal(full.safety.ready,false);
  assert.deepEqual(full.safety.reasons,fault.safety.reasons);
  assert.ok(packets>0,'the measured history path is exercised by the full provider endpoint');assert.equal(modelCalls,0);
});

test('key API is Origin restricted, RAM only, never echoed/exported, and Save makes no provider request',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'provider-http-'));
  const logFile=path.join(dir,'runtime','records.jsonl');let calls=0;
  const id='k'.repeat(32);
  const server=createServer({extensionId:id,logFile,fetchImpl:async()=>{calls++;throw Error('must not call');}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const post=(route,body,origin='chrome-extension://'+id)=>fetch(base+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)});
  assert.equal((await post('/provider/key',{key:'fake-http-test-key',commandId:1},'https://evil.example')).status,403);
  const configured=await post('/provider/key',{key:'fake-http-test-key',commandId:2});
  const state=await configured.json();assert.equal(state.configured,true);assert.equal(state.running,false);
  assert.equal((await (await post('/provider/tick',{})).json()).status,'not_started');assert.equal(calls,0);
  for(const route of ['/provider/status','/snapshot','/context','/export']){
    const response=await fetch(base+route,{headers:{Connection:'close'}});
    assert.doesNotMatch(await response.text(),/fake-http-test-key|Authorization/);
  }
  assert.equal(fs.existsSync(logFile),false);
  await post('/provider/control',{action:'disconnect',commandId:3});
  const status=await fetch(base+'/provider/status',{headers:{Connection:'close'}});
  assert.equal((await status.json()).configured,false);
});

test('real CLI entry point starts without circular-dependency warnings on an isolated test port',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cli-smoke-'));
  t.after(()=>{
    const resolved=fs.realpathSync(dir), tempRoot=fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(resolved),tempRoot);
    assert.match(path.basename(resolved),/^cli-smoke-/);
    fs.rmSync(resolved,{recursive:true,force:true});
  });
  const root=path.join(dir,'Prediction-mark-AI');fs.mkdirSync(path.join(root,'.git'),{recursive:true});fs.writeFileSync(path.join(root,'README.md'),'fixture');
  const preload=path.join(dir,'preload.cjs');
  fs.writeFileSync(preload,`process.env.EXTENSION_ID='a'.repeat(32);\nconst http=require('node:http');const original=http.createServer;\nhttp.createServer=(...args)=>{const server=original(...args);const listen=server.listen;server.listen=function(port,host,done){return listen.call(this,0,host,()=>{done();server.close();});};return server;};\n`);
  const localAppData=path.join(dir,'local-app-data');fs.mkdirSync(localAppData);
  const result=childProcess.spawnSync(process.execPath,['--trace-warnings','-r',preload,require.resolve('../companion/server.cjs'),'--repo-root',root],{encoding:'utf8',timeout:10000,env:{...process.env,LOCALAPPDATA:localAppData}});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/Collector companion/);
  assert.doesNotMatch(result.stderr,/circular|Warning|parseDecision/);
});

test('unsafe startup stays paused and collector Stop cannot preserve running intent',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'coupled-stop-')),id='h'.repeat(32);let calls=0;
  const server=createServer({extensionId:id,logFile:path.join(dir,'log'),fetchImpl:async()=>{calls++;throw Error('no model call');}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const post=async(route,body)=>(await fetch(base+route,{method:'POST',headers:{Origin:'chrome-extension://'+id,
    'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)})).json();
  await post('/provider/key',{key:'fake-stop-test-key',commandId:1});
  const started=await post('/provider/control',{action:'start',commandId:2});
  assert.equal(started.running,false);assert.equal(started.state,'safety_paused');
  assert.equal(started.safety.ready,false);
  await post('/collector',{active:false,commandId:3,stopProvider:false});
  const status=await(await fetch(base+'/provider/status',{headers:{Connection:'close'}})).json();
  assert.equal(status.running,false);assert.equal(status.configured,true);
  assert.equal((await post('/provider/tick',{})).status,'not_started');assert.equal(calls,0);
});

test('health timer operates without a panel and safety writes reject untrusted origins and private fields',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'safety-http-')),id='i'.repeat(32);
  let now=Date.parse('2026-11-16T01:00:00Z'),drains=0,closed=false;
  const server=createServer({extensionId:id,logFile:path.join(dir,'log'),now:()=>now,healthIntervalMs:5,
    repairDispatcherFactory:()=>({drain:async()=>{drains++;},status:()=>({state:'maintenance'}),close:()=>{closed=true;}})});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const post=(route,body,origin='chrome-extension://'+id)=>fetch(base+route,{method:'POST',headers:{Origin:origin,
    'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)});
  const initial=await(await fetch(base+'/safety',{headers:{Connection:'close'}})).json();assert.equal(initial.state,'syncing');
  now+=120001;await new Promise(resolve=>setTimeout(resolve,30));
  const fault=await(await fetch(base+'/safety',{headers:{Connection:'close'}})).json();assert.equal(fault.state,'paused');assert.ok(drains>0);
  assert.equal((await post('/safety/ack',{incidentId:fault.incidentId},'https://foreign.example')).status,403);
  assert.equal((await post('/safety/ack',{incidentId:fault.incidentId,holdings:'PRIVATE_CANARY'})).status,400);
  assert.equal((await post('/safety/issue',{reason:'execution_uncertain',active:true,roundKey:'unverified'})).status,400);
  assert.equal((await post('/safety/ack',{incidentId:fault.incidentId})).status,200);
  const state=await(await post('/provider/control',{action:'start',commandId:1,acknowledgedIncidentId:fault.incidentId})).json();
  assert.equal(state.running,false);assert.equal(state.safety.resumeAvailable,false);assert.doesNotMatch(JSON.stringify(state),/PRIVATE_CANARY/);
  await new Promise(resolve=>server.close(resolve));assert.equal(closed,true);
});
