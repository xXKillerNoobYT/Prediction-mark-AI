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

async function fixture(t,{fail=false}={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'shadow-integration-'));
  const extensionId='c'.repeat(32),origin='chrome-extension://'+extensionId;
  const observed=[],calls={provider:0,settlement:0,ledgerClosed:0,readerClosed:0};
  const summary={version:1,mode:'shadow',status:'waiting',policy:{label:'Reference policy'},metrics:{netAfterAllCostsCents:null},rounds:[]};
  const server=createServer({extensionId,logFile:path.join(directory,'public.jsonl'),healthIntervalMs:20,
    fetchImpl:async()=>{calls.provider++;throw Error('unexpected provider request');},
    settlementReaderFactory:()=>({read:async()=>{calls.settlement++;throw Error('unexpected settlement request');},close(){calls.readerClosed++;}}),
    shadowLedgerFactory:({filePath})=>{
      assert.equal(filePath,path.join(directory,'public.jsonl.shadow.jsonl'));
      return {observe(input){if(fail)throw Error('private-error-canary');observed.push(input);},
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
  const post=(route,body)=>fetch(base+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)});
  return {get,post,observed,calls};
}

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
