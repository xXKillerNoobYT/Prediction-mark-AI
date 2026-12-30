'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),vm=require('node:vm');
const Market=require('../extension/market.js');
const root=path.resolve(__dirname,'..');
const source=rel=>fs.readFileSync(path.join(root,rel),'utf8');
const worker=source('extension/background.js'),server=source('companion/server.cjs');
const code=worker.slice(worker.indexOf('const observerWorkerBuild='),worker.indexOf('chrome.alarms?.onAlarm?.'));
const current=code.match(/const observerWorkerBuild='([^']+)';/)[1];
const next='pmai-20261225-999999',nonce=crypto.randomUUID(),instanceId=crypto.randomUUID();
const iso=at=>new Date(at).toISOString(),at=Date.parse('2026-12-25T07:30:05Z');
function receipt(){return {fromBuild:current,toBuild:next,instanceId,nonce,verifiedAt:iso(at-20000),expiresAt:iso(at+3580000)};}
function setup(){
  const title='BTC 15 min · 2:15–2:30 AM EST',window=Market.windowUtc('December 25, 2026',title);
  const sourceUrl='https://robinhood.com/events/btc-15-min-test',threshold='49,754.55';
  const observation={window,sourceUrl,threshold,roundKey:Market.roundKey(window,threshold,sourceUrl),title,
    exchangeContractId:crypto.randomUUID(),terms:{threshold}};
  const local={observation,collectorCommandId:7,enabled:true,eventTabId:1,spotTabId:2};
  const env={local,update:receipt(),reload:0,starts:0,t:at,w:{state:'stopped'},automatic:'disarmed',title:title+' | Robinhood'};
  env.boot=(build=current)=>{
    const context=vm.createContext({
      Market,Intl,AbortSignal,Date:class extends Date{static now(){return env.t;}},
      updateEpoch:0,lastTicketMutation:0,privateRequests:new Set(),workflow:{status:()=>env.w},
      automaticStatus:()=>({state:env.automatic}),pendingWorkflowStart:null,observerStartTask:null,
      automaticArmPending:0,workingBudgetSavePending:false,entryEvidenceRun:null,manualContinuationRun:null,
      autoContinuationRun:null,observerBoot:Promise.resolve(true),collectorTab:async id=>id===1?{title:env.title,url:sourceUrl}:{url:'https://robinhood.com/crypto/BTC'},
      roleUrl:(kind,url)=>kind==='spot'&&url.endsWith('/crypto/BTC'),startObserver:async valid=>{if(valid())env.starts++;},
      chrome:{runtime:{reload(){env.reload++;}},storage:{session:{},local:{
        get:async keys=>Object.fromEntries(keys.map(k=>[k,structuredClone(local[k])])),
        set:async obj=>Object.assign(local,structuredClone(obj))}}},
      fetch:async (url,options)=>{
        assert.equal(url,'http://127.0.0.1:8765/extension-update');assert.equal(options.redirect,'error');
        env.onRead?.(context);return {ok:true,json:async()=>({update:env.update})};
      }
    });
    vm.runInContext(code.replace(current,build),context);return context;
  };
  return env;
}
test('a verified quarter-boundary update reloads once and restores only public observation',async()=>{
  const e=setup(),w=e.boot();
  await Promise.all([w.checkCycleUpdate(),w.checkCycleUpdate()]);await w.checkCycleUpdate();
  assert.equal(e.reload,1);assert.equal(e.local.cycleReloadHandoff.cycle.day,'December 25, 2026');
  Object.assign(e.local,{enabled:false,collectorCommandId:8});
  const nw=e.boot(next);
  await nw.resumeUpdatedObserver({reason:'update'});await nw.resumeUpdatedObserver({reason:'update'});
  assert.equal(e.starts,1);assert.equal(e.local.cycleReloadHandoff,null);
});
test('a Stop, stale day, busy workflow, active Auto, expired receipt or wrong predecessor defers reload',async()=>{
  for(const alter of [e=>e.onRead=c=>c.updateEpoch++,e=>e.t+=60000,e=>e.w.state='running',e=>e.w.stopPending=true,
    e=>e.w.recoveryPending=true,e=>e.automatic='armed',e=>e.update=null,e=>e.update.expiresAt=iso(at),
    e=>e.update.fromBuild=next,e=>e.local.observation.title='BTC 15 min · 2:15–2:30 AM EDT',
    e=>{e.t+=86400000;e.update.verifiedAt=iso(e.t);e.update.expiresAt=iso(e.t+3600000);}]){
    const e=setup();alter(e);await e.boot().checkCycleUpdate();assert.equal(e.reload,0,String(alter));
  }
});
test('changed tab, stale restart, replaced companion and Stop consume the handoff without restarting',async()=>{
  for(const alter of [e=>e.title='Other market',e=>e.t+=90000,e=>e.update.instanceId=crypto.randomUUID(),
    e=>e.local.eventTabId=99,e=>e.onRead=c=>c.updateEpoch++]){
    const e=setup();await e.boot().checkCycleUpdate();assert.equal(e.reload,1);
    Object.assign(e.local,{enabled:false,collectorCommandId:8});alter(e);
    await e.boot(next).resumeUpdatedObserver({reason:'update'});assert.equal(e.starts,0);assert.equal(e.local.cycleReloadHandoff,null);
  }
});
test('installer evidence binds the instance, source, expiry, worker and exact 37 files',t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'dec25-verified-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const read=vm.runInNewContext(server.slice(server.indexOf('function readyExtensionUpdate'),server.indexOf('function createServer({extensionId,'))+'\nreadyExtensionUpdate',{path,fs,crypto,BOOTSTRAP_SOURCE_HASH:'test'});
  const hash=v=>crypto.createHash('sha256').update(v).digest('hex'),ext=path.join(root,'extension');
  const files=fs.readdirSync(ext,{recursive:true}).filter(f=>fs.statSync(path.join(ext,f)).isFile()).map(f=>'extension/'+f.replaceAll('\\','/')).sort();
  const inventoryHash=hash(files.map(f=>f+' '+hash(fs.readFileSync(path.join(root,f)))+'\n').join(''));
  const marker={version:1,extensionId:'test',sourceHash:'test',...receipt(),fromBuild:next,toBuild:current,inventoryHash};
  const check=override=>{fs.writeFileSync(path.join(folder,'verified-extension-update.json'),JSON.stringify({...marker,...override}));return read(folder,root,'test',instanceId,at);};
  assert.equal(read(folder,root,'test',instanceId,at),null);assert.equal(check({})?.nonce,nonce);
  for(const change of [{instanceId:'bad'},{sourceHash:'bad'},{inventoryHash:'bad'},{expiresAt:iso(at)},{fromBuild:current},{toBuild:'pmai-20260102-8'}])assert.equal(check(change),null);
});
test('the real reload startup never searches, creates, or reads History, even after worker suspension',async()=>{
  const startup=worker.slice(worker.indexOf('function startObserver('),worker.indexOf("const reason=pairedWait?"))+'return true;\n}';
  const collect=worker.slice(worker.indexOf('async function collectPredictHistory('),worker.indexOf('const book=await ownExecution.readBook(null,null,{includeHistory:true});',worker.indexOf('async function collectPredictHistory(')))+"return {status:'would_read_private'};\n}";
  for(const missing of [false,true]){
    const e=setup();await e.boot().checkCycleUpdate();
    Object.assign(e.local,{enabled:false,collectorCommandId:8});
    const w=e.boot(next),ops=[];
    let gets=0;
    Object.assign(w,{observerStartEpoch:0,observerStartTask:null,companionStartup:null,
      observerPairWaitMs:0,collectorNeedsActivation:false,marketHub:'https://robinhood.com/prediction-markets',
      collectorBindingVersion:0,ownExecution:{},autoSession:null,connectObserver(){},
      messageDeadline:async p=>p,workflowPost:async(route,value)=>{ops.push([route,value.active]);return {status:'waiting'};},
      checkPredictHistory:async()=>ops.push('history'),
      roleUrl:(kind,url)=>kind==='event'?Market.publicEventUrl(url):url?.endsWith('/crypto/BTC')});
    w.chrome.tabs={query:async()=>{ops.push('search');return [];},create:async()=>{ops.push('create');return {id:99};}};
    const get=w.collectorTab;
    w.collectorTab=async id=>missing&&++gets>2?null:get(id);
    vm.runInContext(startup,w);
    await w.resumeUpdatedObserver({reason:'update'});
    assert.deepEqual(ops,missing?[]:[['/collector',true]]);
    if(missing){assert.equal(e.local.enabled,false);continue;}
    assert.equal(e.local.enabled,true);assert.equal(e.local.cyclePublicOnly,true);
    const cold=e.boot(next);
    Object.assign(cold,{observerStartEpoch:0,collectorBindingVersion:0,ownExecution:{},autoSession:null});
    vm.runInContext(collect,cold);
    assert.equal((await cold.collectPredictHistory(true,{})).status,'inactive');
    await w.startObserver();assert.equal(e.local.cyclePublicOnly,false);assert.equal(ops.at(-1),'history');
  }
});
