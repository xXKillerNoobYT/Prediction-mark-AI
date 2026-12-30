'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const Market=require('../extension/market.js'),PublicRecords=require('../extension/public-records.js');
const Acquisition=require('../extension/acquisition.js');
const hub='https://robinhood.com/prediction-markets';
const current='https://robinhood.com/events/btc-up-or-down-15-minutes-dec-19-2026-ac510a2d';
const cutoff=Date.parse('2026-12-20T23:00:00Z');
const title='BTC 15 min · 6:00–6:15 PM EST';
const about="Will the price of Bitcoin be at or above the $64,100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:15 PM EST on December 20, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:00 PM EST on December 20, 2026, then the market resolves to Yes.";
const terms=Market.parseAbout(about,title,null);

function worker(){
  let now=cutoff+236000,socket,cycleId=0;
  const iso=()=>new Date(now).toISOString();
  const tabs=new Map([[1,{url:hub}],[2,{url:'https://robinhood.com/crypto/BTC'}],[3,{url:current}]]);
  const state={enabled:true,eventTabId:1,spotTabId:2,collectorCommandId:7,
    collectorRecovery:{collectorCommandId:7,hubAttempted:true,windowEnd:cutoff,cutoff,reloads:2,
      lastProgressAt:cutoff+10000,lastReloadAt:cutoff+190000,lastNow:now},
    collectorDiagnostics:PublicRecords.sanitizeCollectorDiagnostics({at:iso(),phase:'hub',sourceUrl:hub,
      plannedAction:'WAIT',attemptedAction:'NONE',recoveryAttemptCount:2,discoveryCandidateCount:0,publicFeedStatus:'not_checked'})};
  const requests=[],reloads=[],records=[];
  class Clock extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
  class Socket{constructor(){socket=this;this.readyState=1;}send(data){this.result=JSON.parse(data);}}
  const chrome={
    storage:{local:{async get(keys){return Object.fromEntries([keys].flat().map(key=>[key,state[key]]));},
      async set(patch){Object.assign(state,patch);}},onChanged:{addListener(){}}},
    runtime:{id:'synthetic',onMessage:{addListener(){}}},
    alarms:{create(){},onAlarm:{addListener(){}}},
    tabs:{onUpdated:{addListener(fn){this.fire=fn;}},async get(id){return tabs.get(id);},
      async query(){return [...tabs].map(([id,tab])=>({id,...tab}));},async reload(id){reloads.push(id);},
      async sendMessage(id,{type,generation,cycleId}){
        requests.push([id,type]);
        const sourceUrl=tabs.get(id).url.split('?')[0];
        if(sourceUrl===hub)return {status:'incomplete'};
        const readAt=iso(),health={lastReadAt:readAt,lastSourceUpdateAt:readAt,sourceStatus:'fresh'};
        const result={status:type==='identifyObserverRole'?'identified':'captured',generation,cycleId,documentId:'doc-'+id,readAt,sourceUrl};
        if(id===2)return {...result,kind:'spot',spot:{price:'$64,123.45',observedAt:readAt,...health}};
        return {...result,kind:'event',observation:{sourceUrl,title,terms,window:terms.window,observedAt:readAt,sourceHealth:health}};
      }},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{
    Date:Clock,chrome,Market,PublicRecords,Acquisition,WebSocket:Socket,URL,crypto:require('node:crypto').webcrypto,
    setTimeout,clearTimeout,AbortSignal,fetch:async(url,options)=>{
      if(url.endsWith('/records'))records.push(JSON.parse(options.body));
      return new Response('{}');
    },
  });
  socket.onopen();
  return {state,tabs,chrome,requests,reloads,records,Clock,async tick(delta=0){
    now+=delta;
    socket.onmessage({data:JSON.stringify({type:'collect',generation:'synthetic',cycleId:++cycleId,at:iso()})});
    await new Promise(resolve=>setImmediate(resolve));
    return socket.result;
  }};
}

test('a settled empty hub after rollover recovers the unique verified successor before pairing',async()=>{
  const f=worker();
  assert.equal((await f.tick()).status,'reattached');
  assert.equal(f.state.eventTabId,3);
  assert.equal(f.state.observationBinding,null);
  assert.equal(f.state.collectorReadyCommandId,null);
  assert.equal(f.records.length,0);
  assert.equal((await f.tick(1000)).status,'received');
  assert.equal(f.state.observationBinding.sourceUrl,current);
  assert.equal(f.state.observation.window.start,'2026-12-20T23:00:00.000Z');
  assert.equal(f.state.observation.terms.cutoff,'6:15 PM EST on December 20, 2026');
  assert.equal(f.state.observation.acquisition.cycleId,2);
  assert.deepEqual(f.records.map(r=>r.type),['observation']);
  assert.deepEqual(f.reloads,[]);
});

test('a failed hub with one visible link recovers to a verified current tab before pairing',async()=>{
  const f=worker();
  f.state.collectorStatus='recovery_failed';
  f.state.collectorRecovery.reloads=3;
  Object.assign(f.state.collectorDiagnostics,{discoveryCandidateCount:1,recoveryAttemptCount:3});

  assert.equal((await f.tick()).status,'reattached');
  assert.equal(f.state.eventTabId,3);
  assert.equal(f.state.observationBinding,null);
  assert.equal(f.records.length,0);
  assert.equal((await f.tick(1000)).status,'received');
  assert.equal(f.state.observationBinding.sourceUrl,current);
  assert.equal(f.state.observation.terms.cutoff,'6:15 PM EST on December 20, 2026');
  assert.equal(f.state.observation.acquisition.cycleId,2);
  assert.deepEqual(f.records.map(record=>record.type),['observation']);
  assert.deepEqual(f.reloads,[]);
});

test('the content script waits for the successor document, then verifies About despite a TBD label',async()=>{
  const f=worker(),send=f.chrome.tabs.sendMessage;
  const node=innerText=>({innerText,children:[],getClientRects:()=>[1]});
  const header={...node('About'),textContent:'About',closest:()=>node(about)};
  const label=node('Yes · $TBD or above'),quote=node('Bid 30¢ · Ask 31¢');
  label.parentElement={contains:value=>value===label||value===quote};
  let receive;
  const runtime={id:'synthetic',onMessage:{addListener(fn){receive=fn;}},
    async sendMessage(message){return message.type==='checkTab'?f.state.eventTabId===3:true;}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/content.js'),'utf8'),{
    chrome:{runtime,storage:f.chrome.storage},Date:f.Clock,URL,location:new URL(current),
    Market,Acquisition,PublicRecords,CollectorPolicy:require('../extension/collector-policy.js'),
    document:{querySelector:name=>name==='h1'?node(title):null,
      querySelectorAll:name=>name==='h2'?[header]:name==='body *'?[label,quote]:[]},
    setTimeout:()=>1,clearTimeout(){},
  });
  f.chrome.tabs.sendMessage=(id,message)=>id===3
    ?new Promise(resolve=>receive(message,{id:'synthetic'},resolve)):send(id,message);
  assert.equal((await f.tick()).status,'incomplete');
  assert.equal(f.state.eventTabId,1);
  f.state.collectorDiagnostics.at='2026-12-20T23:04:01.000Z';
  assert.equal((await f.tick(5000)).status,'reattached');
  assert.equal(f.state.eventTabId,3);
  assert.equal((await f.tick(1000)).status,'received');
  assert.equal(f.state.observation.terms.threshold,'64,100.00');
  assert.equal(f.state.observation.pairs[0].thresholdProvenance,'About');
  assert.equal(f.state.observation.pairs[0].ask,31);
  assert.equal(f.state.collectorReadyCommandId,null);
});

test('hub lookup respects settling, stale and ambiguous diagnostics, and in-progress navigation',async()=>{
  for(const change of [
    f=>{f.state.collectorDiagnostics.discoveryCandidateCount=null;},
    f=>{f.state.collectorDiagnostics.discoveryCandidateCount=2;},
    f=>{
      f.state.collectorStatus='catching_up';f.state.collectorRecovery.reloads=3;
      Object.assign(f.state.collectorDiagnostics,{discoveryCandidateCount:1,recoveryAttemptCount:3});
    },
    f=>{f.state.collectorDiagnostics.at='2026-12-20T23:03:51.000Z';},
    f=>{f.state.collectorDiagnostics.plannedAction='FIND_CURRENT';},
    f=>{f.state.collectorDiagnostics.attemptedAction='RELOAD';},
    f=>{f.state.collectorRecovery.lastReloadAt=cutoff+231001;},
    f=>{f.state.collectorRecovery.lastProgressAt=cutoff+231001;},
    f=>{f.state.collectorDiagnostics.phase='title_guard';f.state.collectorDiagnostics.titleRecognized=false;},
    f=>{f.state.collectorRecovery.lastNow++;},
    f=>{f.state.collectorRecovery.collectorCommandId--;},
    f=>{f.tabs.get(1).pendingUrl=current;},
    f=>{f.tabs.get(3).status='loading';},
    f=>{f.tabs.get(3).url=current+'?source=event_contract_position';},
    f=>{f.tabs.get(3).url='https://other.invalid/events/example';},
  ]){
    const f=worker();change(f);
    assert.equal((await f.tick()).status,'incomplete',String(change));
    assert.equal(f.state.eventTabId,1);
    assert.equal(f.requests.some(([,type])=>type==='identifyObserverRole'),false,String(change));
    assert.deepEqual(f.records.map(r=>r.type),['spot']);
  }
});

test('multiple verified successors hold the existing role and rate-limit further checks',async()=>{
  const f=worker();
  f.tabs.set(4,{url:current+'?source=fixture'});
  const probes=()=>f.requests.filter(([,type])=>type==='identifyObserverRole').map(([id])=>id);
  assert.equal((await f.tick()).status,'incomplete');
  assert.deepEqual(probes(),[3,4]);
  assert.equal(f.state.eventTabId,1);
  f.tabs.delete(4);
  assert.equal((await f.tick(4999)).status,'incomplete');
  assert.deepEqual(probes(),[3,4]);
  f.state.collectorDiagnostics.at='2026-12-20T23:04:01.000Z';
  assert.equal((await f.tick(1)).status,'reattached');
  assert.deepEqual(probes(),[3,4,3]);
  assert.equal(f.state.eventTabId,3);
});

test('an expired or unverifiable identity cannot replace an empty hub',async()=>{
  for(const change of [
    result=>{result.observation.terms=null;},
    result=>{result.observation.conflicts=['Quote threshold conflicts with About'];},
    result=>{result.observation.title='BTC 15 min · 6:15–6:30 PM EST';},
    result=>{result.readAt='2026-12-20T23:03:51.000Z';},
    result=>{result.generation='old';},
    result=>{
      const title='BTC 15 min · 5:45–6:00 PM EST';
      const expired=Market.parseAbout("Will the price of Bitcoin be at or above the $63,100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:00 PM EST on December 20, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 5:45 PM EST on December 20, 2026, then the market resolves to Yes.",title,null);
      Object.assign(result.observation,{title,terms:expired,window:expired.window});
      result.recoveryOnly=true;
    },
  ]){
    const f=worker(),send=f.chrome.tabs.sendMessage;
    f.chrome.tabs.sendMessage=async(id,message)=>{
      const result=await send(id,message);
      if(message.type==='identifyObserverRole')change(result);
      return result;
    };
    assert.equal((await f.tick()).status,'incomplete',String(change));
    assert.equal(f.state.eventTabId,1);
    assert.deepEqual(f.records.map(r=>r.type),['spot']);
  }
});

test('a Stop, new command, route change or same-URL navigation during identification prevents reassignment',async()=>{
  for(const change of [
    f=>{f.state.enabled=false;},
    f=>{f.state.collectorCommandId++;},
    f=>{f.state.collectorDiagnostics.discoveryCandidateCount=1;},
    f=>{f.chrome.tabs.onUpdated.fire(1,{status:'loading'});},
    f=>{f.chrome.tabs.onUpdated.fire(3,{status:'loading'});},
    f=>{f.tabs.set(1,{url:current});},
    f=>{f.tabs.set(3,{url:current,pendingUrl:hub});},
  ]){
    const f=worker(),send=f.chrome.tabs.sendMessage;
    f.chrome.tabs.sendMessage=async(id,message)=>{
      const result=await send(id,message);
      if(message.type==='identifyObserverRole')change(f);
      return result;
    };
    await f.tick();
    assert.equal(f.requests[0][1],'identifyObserverRole');
    assert.equal(f.state.eventTabId,1,String(change));
    assert.deepEqual(f.reloads,[]);
  }
});

test('hub discovery resuming during the existing-tab probe prevents reassignment',async t=>{
  for(const [name,candidateCount] of [['link remains visible',1],['hub becomes empty',0]]){
    await t.test(name,async()=>{
      const f=worker(),send=f.chrome.tabs.sendMessage;
      f.state.collectorStatus='recovery_failed';
      f.state.collectorRecovery.reloads=3;
      Object.assign(f.state.collectorDiagnostics,{discoveryCandidateCount:1,recoveryAttemptCount:3});
      f.chrome.tabs.sendMessage=async(id,message)=>{
        const result=await send(id,message);
        if(message.type==='identifyObserverRole'){
          f.state.collectorStatus='catching_up';
          f.state.collectorDiagnostics.discoveryCandidateCount=candidateCount;
        }
        return result;
      };

      assert.equal((await f.tick()).status,'incomplete');
      assert.deepEqual(f.requests[0],[3,'identifyObserverRole']);
      assert.equal(f.state.eventTabId,1);
      assert.deepEqual(f.records.map(record=>record.type),['spot']);
      assert.deepEqual(f.reloads,[]);
    });
  }
});
