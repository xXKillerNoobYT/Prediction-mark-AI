const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {createStateStore}=require('../companion/provider-state-store.cjs');
const {fixture,response}=require('./provider-session.test.cjs');
const initial={version:1,settings:{intervalSeconds:23,screenshotEnabled:true,missingScanThreshold:4},calls:3,discarded:1,reportedCost:.25,coverageStartedAt:'2026-11-14T23:00:00.000Z'};
function fake(seed=null) { let value=seed,fail=false,saves=0;return {supported:true,load:()=>value,save:v=>{saves++;if(fail)throw Error('sensitive');value=structuredClone(v);},value:()=>value,fail:x=>fail=x,saves:()=>saves}; }
function make(db,f=fixture(),fetchImpl=async()=>new Response(JSON.stringify(response()))) {return createProviderSession({stateStore:db,getContext:f.getContext,now:f.now,fetchImpl,appendForecast:()=>{}});}
function start(s) {s.configure({key:'synthetic-key-only',commandId:1});s.control({action:'start',commandId:2});}
test('restart preserves settings, activity, coverage and stays stopped',async()=>{
 const db=fake(initial), f=fixture(), a=make(db,f);assert.equal(a.status().settings.intervalSeconds,23);start(a);
 assert.equal((await a.tick()).status,'forecast_recorded');a.control({action:'stop',commandId:3});
 const b=make(db,f), status=b.status();assert.equal(status.running,false);assert.equal(status.requestInFlight,false);
 assert.equal(status.calls,4);assert.equal(status.discarded,1);assert.equal(status.reportedCost,.251);
 assert.deepEqual(status.settings,{...initial.settings,roundLimit:0,decisionCosts:{runningCostPerRoundCents:null,settlementFeeCents:null}});assert.equal(status.persistence.coverageStartedAt,initial.coverageStartedAt);
 assert.equal(status.persistence.priorCoverage,'unknown');assert.equal((await b.tick()).status,'not_started');
 assert.doesNotMatch(JSON.stringify(db.value()),/synthetic-key|forecast|position|captureToken/);
});
test('version-three settings migrate to unknown costs and version-four assumptions persist without resuming',()=>{
 const prior={...initial,version:3,settings:{...initial.settings,roundLimit:0},analysisSession:{phase:'idle',anchorStart:null,firstPartial:false}};
 const db=fake(prior),s=make(db);
 assert.deepEqual(s.status().settings.decisionCosts,{runningCostPerRoundCents:null,settlementFeeCents:null});
 s.updateSettings({...s.status().settings,decisionCosts:{runningCostPerRoundCents:2.5,settlementFeeCents:0}});
 assert.equal(db.value().version,4);
 const restored=make(db);assert.deepEqual(restored.status().settings.decisionCosts,{runningCostPerRoundCents:2.5,settlementFeeCents:0});
 assert.equal(restored.status().running,false);assert.equal(restored.status().lastForecast,null);
});
test('failed and discarded calls preserve known cost across restart while unread late cost stays unknown',async()=>{
 const db=fake(initial),f=fixture(),usage=[],records=[];let resolve;
 const s=createProviderSession({stateStore:db,getContext:f.getContext,now:f.now,fetchImpl:()=>new Promise(done=>resolve=done),
   appendForecast:record=>records.push(record),onUsage:(kind,event)=>usage.push({kind,...event})});start(s);
 const pending=s.tick();s.control({action:'stop',commandId:3});resolve(new Response(JSON.stringify(response())));
 assert.equal((await pending).status,'discarded');let v=make(db,f).status();assert.equal(v.calls,4);assert.equal(v.discarded,2);assert.equal(v.reportedCost,.25);
 assert.deepEqual(usage.map(event=>event.kind),['request','unknown']);assert.equal(usage[0].id,usage[1].id);
 assert.equal(usage[1].reportedCostDollars,undefined);assert.equal(records.length,0);assert.equal(s.status().lastForecast,null);
 assert.equal(s.status().requestInFlight,false);assert.equal(v.lastForecast,null);
 f.advance(16000);const bad=make(db,f,async()=>{throw Error('failure');});start(bad);const failure=await bad.tick();
 assert.equal(failure.status,'provider_backoff');assert.equal(failure.code,'provider_network_unavailable');
 assert.equal(Date.parse(failure.retryAt),f.now()+30000);assert.equal(bad.status().lastError.recovery,'retry');
 v=make(db,f).status();assert.equal(v.calls,5);assert.equal(v.discarded,2);
});
test('invalid or future state is not overwritten',()=>{
 for(const seed of [{...initial,version:2},{...initial,discarded:4},{...initial,position:'forbidden'},{...initial,coverageStartedAt:'2099-01-01T00:00:00.000Z'}]) {
  const db=fake(seed),s=make(db);assert.equal(s.status().persistence.reason,'load_failed');
  s.updateSettings({intervalSeconds:7,screenshotEnabled:false,missingScanThreshold:2});assert.equal(db.saves(),0);assert.deepEqual(db.value(),seed);
 }
});
test('settings and counter save failures are visible without leaking errors',async()=>{
 const db=fake(initial),f=fixture(),s=make(db,f);db.fail(true);
 s.updateSettings({intervalSeconds:8,screenshotEnabled:false,missingScanThreshold:2});assert.equal(s.status().persistence.reason,'save_failed');
 start(s);await s.tick();assert.equal(s.status().persistence.reason,'save_failed');assert.doesNotMatch(JSON.stringify(s.status()),/sensitive|synthetic-key/);
 assert.deepEqual(db.value(),initial);
});
test('file store round trip uses allowlist and rejects corrupt content without changing it',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-state-test-'));try {
  const db=createStateStore({platform:'win32',directory:dir}),file=path.join(dir,'PredictionMarketAI','provider-state.json');
  db.save(initial);assert.deepEqual(db.load(),initial);assert.throws(()=>db.save({...initial,key:'synthetic-key'}));
  fs.writeFileSync(file,'{bad');assert.throws(()=>db.load());assert.equal(fs.readFileSync(file,'utf8'),'{bad');
 } finally {const target=fs.realpathSync(dir),root=fs.realpathSync(os.tmpdir());assert.equal(path.dirname(target),root);assert.match(path.basename(target),/^pmai-state-test-/);fs.rmSync(target,{recursive:true,force:true});}
});
test('settings persistence leaves existing observation log unchanged',async t=>{
 const {createServer}=require('../companion/server.cjs'); const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-log-test-'));
 const log=path.join(dir,'records.jsonl'), content='existing historical fixture\n';fs.writeFileSync(log,content);
 const id='a'.repeat(32),db=fake(initial),server=createServer({extensionId:id,logFile:log,stateStore:db});
 await new Promise(done=>server.listen(0,'127.0.0.1',done));
 t.after(()=>{server.close();const target=fs.realpathSync(dir),root=fs.realpathSync(os.tmpdir());assert.equal(path.dirname(target),root);assert.match(path.basename(target),/^pmai-log-test-/);fs.rmSync(target,{recursive:true,force:true});});
 const result=await fetch(`http://127.0.0.1:${server.address().port}/provider/settings`,{method:'POST',headers:{Origin:`chrome-extension://${id}`,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify({intervalSeconds:9,screenshotEnabled:false,missingScanThreshold:2})});
 assert.equal(result.status,200);assert.equal((await result.json()).persistence.reason,'saved');assert.equal(fs.readFileSync(log,'utf8'),content);
});
