const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const childProcess=require('node:child_process');
const {createServer}=require('../companion/server.cjs');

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
