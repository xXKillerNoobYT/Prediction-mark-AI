'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const Market=require('../extension/market.js'),PublicRecords=require('../extension/public-records.js');
const AutoSession=require('../extension/auto-session.js'),WorkflowSession=require('../extension/workflow-session.js');
const hub='https://robinhood.com/prediction-markets',btc='https://robinhood.com/crypto/BTC';
const event='https://robinhood.com/events/btc-up-or-down-15-minutes-dec-19-2026-ac510a2d';
const title='BTC 15 min · 6:00–6:15 PM EST';
const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $64,100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:15 PM EST on December 20, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:00 PM EST on December 20, 2026, then the market resolves to Yes.",title,null);
const at=Date.parse('2026-12-20T23:06:00Z');
const manual={type:'WORKFLOW_START',mode:'manual',cycleLimit:3,requireStopped:true,
  limits:{maxSpendCents:200,maxContracts:2,maxOrders:2,minRating:7,roundLimit:3,runningCostCentsPerOrder:1}};

function worker({cold=false,pair=true,pause=true,identify=()=>{}}={}){
  let now=at,listener;
  const iso=()=>new Date(now).toISOString();
  const tabs=new Map([[1,{url:hub}],[2,{url:btc}],[3,{url:event,title}]]);
  const controls=[],native=[],activations=[],probes=[],bindings=[];
  const state={enabled:!cold,collectorCommandId:7,spotTabId:2,eventTabId:1,
    observation:{roundKey:'expired',sourceUrl:event,window:{end:'2026-12-20T23:00:00Z'}},
    observationBinding:{collectorCommandId:7,eventTabId:1,sourceUrl:event,roundKey:'expired'},collectorReadyCommandId:7};
  const provider={configured:true,running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,
    safety:{state:'healthy',ready:true,observerInstanceId:'fixture'},settings:{intervalSeconds:10},
    analysisSession:{phase:'active',anchorStart:terms.window.start,deadline:'2026-12-20T23:45:00.000Z',limit:3}};
  const invoke=message=>new Promise(resolve=>listener(message,{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));
  function observation(){
    return {sourceUrl:event,title,terms,window:terms.window,observedAt:iso(),
      sourceHealth:{sourceStatus:'fresh',lastReadAt:iso(),lastSourceUpdateAt:iso()}};
  }
  function capture(id){
    if(id===1){
      state.collectorRecovery={collectorCommandId:state.collectorCommandId,lastNow:now,lastProgressAt:cold?at:at-60000,reloads:cold?0:3};
      state.collectorDiagnostics={sourceUrl:hub,at:iso(),phase:'hub',plannedAction:'WAIT',attemptedAction:'NONE',
        discoveryCandidateCount:cold&&now-at<5000?null:0};
    }else if(id===3&&pair){
      const o=observation(),roundKey=Market.roundKey(o.window,terms.threshold,event);
      state.spot={price:'$64,123.45',observedAt:iso(),...o.sourceHealth};
      state.observation={...o,roundKey,threshold:terms.threshold,conflicts:[],pairs:[{side:'YES',bid:45,ask:46}],
        acquisition:{status:'paired',eventReadAt:iso(),spotReadAt:iso(),capturedAt:iso(),pairSkewMs:0}};
      state.observationBinding={collectorCommandId:state.collectorCommandId,eventTabId:id,sourceUrl:event,roundKey};
      state.collectorReadyCommandId=state.collectorCommandId;
    }
  }
  const chrome={
    storage:{local:{async get(keys){return structuredClone(Object.fromEntries([keys].flat().map(k=>[k,state[k]])));},
      async set(patch){Object.assign(state,patch);if(patch.eventTabId)bindings.push(structuredClone(state));}},onChanged:{addListener(){}}},
    runtime:{id:'owned',getURL:path=>'chrome-extension://owned/'+path,onMessage:{addListener(fn){listener=fn;}}},
    tabs:{async get(id){return tabs.get(id);},async query(){return [...tabs].map(([id,tab])=>({id,...tab}));},
      async sendMessage(id,msg){
        const sourceUrl=tabs.get(id).url,documentId='doc-'+id;
        if(msg.type==='identifyObserverRole'){
          if(!state.enabled)return {status:'inactive'};
          probes.push(now-at);
          const result={status:'identified',kind:'event',sourceUrl,documentId,readAt:iso(),observation:observation(),
            generation:msg.generation,cycleId:msg.cycleId};
          await identify({state,result,invoke,tabs});
          return result;
        }
        if(msg.type==='observerStartupStatus'){
          if(!state.enabled||msg.collectorCommandId!==state.collectorCommandId||![state.eventTabId,state.spotTabId].includes(id))return {status:'inactive'};
          capture(id);
          return {status:'ready',role:id===2?'spot':'event',sourceUrl,documentId,collectorCommandId:state.collectorCommandId};
        }
        native.push([id,msg.event]);
        return pause?{status:{kind:'OFF',reason:'user_pause',generation:1},order:{kind:'PAUSED',reason:'user_pause'}}:{status:{kind:'UNKNOWN'}};
      }},
  };
  class Clock extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{
    chrome,Date:Clock,Market,PublicRecords,AutoSession,WorkflowSession,AbortSignal,AbortController,
    setTimeout(fn,ms){if(ms===200||ms===500){now+=ms;queueMicrotask(fn);return;}return setTimeout(fn,ms);},clearTimeout,
    fetch:async(url,options)=>{
      const body=options.body&&JSON.parse(options.body);
      if(url.endsWith('/collector')){activations.push(body);return Response.json({status:'waiting'});}
      if(url.endsWith('/provider/control')){controls.push(body.action);provider.running=body.action==='start';}
      return Response.json(provider);
    },
  });
  return {state,tabs,probes,bindings,activations,controls,native,invoke,elapsed:()=>now-at};
}

for(const cold of [false,true])test('one Manual Start leaves a settled empty hub with a '+(cold?'cold':'running')+' collector',async()=>{
  const f=worker({cold});
  const [started,duplicate]=await Promise.all([f.invoke(manual),f.invoke(manual)]);
  assert.equal(started.state,'running',started.reason);
  assert.deepEqual(duplicate,started);
  assert.equal(started.mode,'manual');
  assert.equal(started.remainingCycles,3);
  assert.equal(started.deadline,'2026-12-20T23:45:00.000Z');
  assert.equal(started.automatic.state,'disarmed');
  assert.deepEqual(f.probes,[cold?5000:0]);
  assert.equal(f.activations.length,cold?1:0);
  assert.equal(f.state.eventTabId,3);
  assert.equal(f.state.spotTabId,2);
  const rebound=f.bindings.at(-1);
  assert.ok(rebound.collectorCommandId>(f.activations[0]?.commandId??7));
  assert.equal(rebound.observationBinding,null);
  assert.equal(rebound.collectorReadyCommandId,null);
  assert.deepEqual(f.native,[[3,'PAUSE']]);
  assert.deepEqual(f.controls,['start']);
});

test('Manual keeps a running collector already attached to its current contract',async()=>{
  const f=worker();
  f.state.eventTabId=3;
  const started=await f.invoke(manual);
  assert.equal(started.state,'running');
  assert.equal(started.automatic.state,'disarmed');
  assert.equal(f.state.collectorCommandId,7);
  assert.deepEqual(f.probes,[]);
  assert.deepEqual(f.activations,[]);
  assert.deepEqual(f.controls,['start']);
});

test('Stop from another panel during successor identification cancels the pending Start',async()=>{
  let stop;
  const f=worker({identify:async({invoke})=>{stop=await invoke({type:'WORKFLOW_STOP'});}});
  const started=await f.invoke(manual);
  assert.equal(stop.state,'stopped');
  assert.equal(started.state,'stopped');
  assert.equal(f.state.eventTabId,1);
  assert.deepEqual(f.probes,[0]);
  assert.deepEqual(f.controls,['stop']);
});

test('a different collector command, spot role or disabled session supersedes Manual during lookup',async()=>{
  for(const change of [state=>state.collectorCommandId++,state=>state.spotTabId=4,state=>state.enabled=false]){
    const f=worker({identify:({state})=>change(state)});
    assert.equal((await f.invoke(manual)).reason,'collector_changed');
    assert.equal(f.state.eventTabId,1);
    assert.deepEqual(f.controls,[]);
    assert.deepEqual(f.native,[]);
  }
});

test('cold Start with no saved role cannot adopt an event ahead of the hub on its title alone',async()=>{
  const f=worker({cold:true,identify:({result})=>{result.observation.terms=null;}});
  f.state.eventTabId=null;
  f.tabs.delete(1);
  f.tabs.set(1,{url:hub});
  const result=await f.invoke(manual);
  assert.equal(result.reason,'observer_pair_unavailable');
  assert.equal(f.state.eventTabId,1);
  assert.equal(f.probes[0],5000);
  assert.ok(f.probes.every((ms,index)=>!index||ms-f.probes[index-1]>=5000));
  assert.deepEqual(f.controls,[]);
  assert.deepEqual(f.native,[]);
});

test('Manual reattachment cannot replace a fresh pair or extend the original wait',async()=>{
  const f=worker({cold:true,pair:false});
  assert.equal((await f.invoke(manual)).reason,'observer_pair_unavailable');
  assert.equal(f.elapsed(),60000);
  assert.equal(f.state.eventTabId,3);
  assert.equal(f.state.observationBinding,null);
  assert.deepEqual(f.native,[]);
  assert.deepEqual(f.controls,[]);
});

test('Manual cannot start the provider without a native pause acknowledgement from the new event',async()=>{
  const f=worker({pause:false});
  const result=await f.invoke(manual);
  assert.equal(result.state,'paused');
  assert.deepEqual(f.native[0],[3,'PAUSE']);
  assert.equal(f.controls.includes('start'),false);
});
