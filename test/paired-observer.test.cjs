const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const Acquisition=require('../extension/acquisition.js');
const Market=require('../extension/market.js');
const PublicRecords=require('../extension/public-records.js');
const now=Date.parse('2026-11-14T23:34:00Z');
const iso=offset=>new Date(now+offset).toISOString();
const request={generation:'session-a',cycleId:1,at:iso(0)};
function capture(kind,offset=0){return {status:'captured',kind,generation:'session-a',cycleId:1,
  documentId:kind+'-doc',sourceUrl:kind==='event'?'https://robinhood.com/events/example':'https://robinhood.com/crypto/BTC',readAt:iso(offset),
  ...(kind==='event'?{observation:{observedAt:iso(offset)}}:{spot:{price:'$64,123.45',observedAt:iso(offset)}})};}

test('paired captures require the same generation, deadline and bounded skew',()=>{
  const good=Acquisition.pair(capture('event'),capture('spot',1000),request,now+1000);
  assert.equal(good.status,'paired');assert.equal(good.observation.spotContext.price,'$64,123.45');
  assert.equal(good.observation.acquisition.pairSkewMs,1000);
  assert.equal(Acquisition.pair(capture('event'),capture('spot',2001),request,now+2001).status,'skewed');
  assert.equal(Acquisition.pair(capture('event'),capture('spot'),request,now+5000).status,'stale');
  assert.equal(Acquisition.pair(capture('event'),{...capture('spot'),generation:'old'},request,now).status,'incomplete');
  assert.equal(Acquisition.pair(capture('event'),{...capture('spot'),cycleId:2},request,now).status,'incomplete');
  assert.equal(Acquisition.pair(capture('event'),null,request,now).status,'incomplete');
});

test('unchanged DOM reads do not establish or extend price feed freshness',()=>{
  const track=Acquisition.createSourceTracker();
  assert.equal(track('BTC','$64,123.45',now).sourceStatus,'unknown');
  assert.equal(track('BTC','$64,123.45',now+1000).lastSourceUpdateAt,null);
  assert.equal(track('BTC','$64,123.46',now+2000).sourceStatus,'fresh');
  assert.equal(track('BTC','$64,123.46',now+6999).sourceStatus,'fresh');
  const stale=track('BTC','$64,123.46',now+7000);
  assert.equal(stale.sourceStatus,'stale');assert.equal(stale.lastSourceUpdateAt,iso(2000));
  assert.equal(track('BTC',null,now+8000).sourceStatus,'missing');
});

test('non-quarter event windows cannot become event identities',()=>{
  assert.equal(Market.windowUtc('November 14, 2026','BTC 15 min · 6:31–6:46 PM EST'),null);
  assert.equal(Market.roundKey({start:'2026-11-14T23:31:00Z',end:'2026-11-14T23:46:00Z'},'100.00','https://robinhood.com/events/example'),null);
});

function worker({reply,blockedLogs=false,deadlineTimer=setTimeout}={}){
  let time=now,listener;
  const state={enabled:true,eventTabId:1,spotTabId:2,collectorCommandId:5,history:[]};
  const requests=[],writes=[],sockets=[],alarms=[],reloads=[];
  const tabMap=new Map([[1,{url:'https://robinhood.com/events/example'}],[2,{url:'https://robinhood.com/crypto/BTC'}]]);
  class ClockDate extends Date{constructor(...args){super(...(args.length?args:[time]));}static now(){return time;}}
  class Socket{
    constructor(url){this.url=url;this.readyState=0;this.sent=[];sockets.push(this);}
    send(message){this.sent.push(JSON.parse(message));}
    close(){this.readyState=3;this.onclose?.();}
  }
  const observation={title:'BTC 15 min · 6:30–6:45 PM EST',window:{start:'2026-11-14T23:30:00Z',end:'2026-11-14T23:45:00Z'},terms:{verified:true},
    sourceHealth:{lastReadAt:iso(0),lastSourceUpdateAt:iso(0),sourceStatus:'fresh'},observedAt:iso(0),roundKey:'test-round'};
  const chrome={storage:{local:{async get(keys){return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,state[key]]));},async set(value){Object.assign(state,value);}}},
    tabs:{async get(id){return tabMap.get(id);},async reload(id){reloads.push(id);},async sendMessage(id,message){requests.push({id,message});
      if(reply)return reply(id,message);
      return {...capture(id===1?'event':'spot'),generation:message.generation,cycleId:message.cycleId,
        ...(id===1?{observation}:{spot:{price:'$64,123.45',observedAt:iso(0),lastReadAt:iso(0),lastSourceUpdateAt:iso(0),sourceStatus:'fresh'}})};}},
    runtime:{id:'owned',getURL:path=>'chrome-extension://owned/'+path,onMessage:{addListener(fn){listener=fn;}}},
    alarms:{create(name,settings){alarms.push({name,settings});},onAlarm:{addListener(fn){this.fire=fn;}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{
    chrome,Date:ClockDate,WebSocket:Socket,Acquisition,AbortSignal,setTimeout:deadlineTimer,clearTimeout,TextEncoder,
    crypto:require('node:crypto').webcrypto,
    PublicRecords:{...PublicRecords,sanitizeObservation:value=>value,mergeObservations:(prior,next)=>next},
    fetch:async(url,options)=>{writes.push(JSON.parse(options.body));return blockedLogs?new Promise(()=>{}):new Response('{}');},
  });
  const socket=sockets[0];socket.readyState=1;socket.onopen();
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  return {state,requests,writes,socket,sockets,alarms,chrome,tabMap,flush,observation,reloads,
    tick(cycleId=1,generation='session-a'){socket.onmessage({data:JSON.stringify({type:'collect',generation,cycleId,at:new Date(time).toISOString()})});},
    setNow(value){time=value;},panel(){return new Promise(resolve=>listener({type:'panelTick'},{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));}};
}

test('companion tick captures both inactive tabs concurrently and publishes without waiting for logs',async()=>{
  const f=worker({blockedLogs:true});f.tick();await f.flush();
  assert.deepEqual(f.requests.map(value=>value.id),[1,2]);
  assert.ok(f.requests.every(value=>value.message.type==='capturePair'));
  assert.equal(f.state.observation.spotContext.price,'$64,123.45');
  assert.equal(f.state.observation.acquisition.status,'paired');
  assert.equal(f.socket.sent[0].status,'received');
  assert.equal((await f.panel()).status,'background_owned');
  assert.equal(f.requests.length,2);assert.equal(f.alarms[0].settings.periodInMinutes,0.5);
});

test('late capture after Stop is discarded and overlapping ticks coalesce',async()=>{
  const pending=[];const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();assert.equal(pending.length,2);
  f.tick(2);await f.flush();assert.equal(f.socket.sent[0].status,'coalesced');
  f.state.enabled=false;
  for(const p of pending)p.resolve({...capture(p.id===1?'event':'spot'),generation:p.message.generation,cycleId:p.message.cycleId,
    ...(p.id===1?{observation:f.observation}:{})});
  await f.flush();assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('duplicate and changed-generation ticks are ignored within a connection',async()=>{
  const f=worker();f.tick();await f.flush();
  f.tick();f.tick(2,'another-session');await f.flush();
  assert.equal(f.requests.length,2);
  f.socket.close();assert.equal(f.state.observerConnection.status,'disconnected');
  f.chrome.alarms.onAlarm.fire({name:'observer-reconnect'});assert.equal(f.sockets.length,2);
});

test('frozen tabs recover without focus changes and preserve the three-reload budget',async()=>{
  const f=worker();f.tabMap.set(1,{url:'https://robinhood.com/events/example',frozen:true});
  f.tick();await f.flush();assert.equal(f.reloads.length,0);assert.equal(f.state.collectorReadyCommandId,null);
  let cycle=2;
  for(const offset of [60000,180000,420000,900000]){
    f.setNow(now+offset);f.tick(cycle++);await f.flush();
  }
  assert.deepEqual(f.reloads,[1,1,1]);assert.equal(f.state.eventTransportRecovery.reloads,3);
  assert.equal(f.state.acquisitionDiagnostics.event.result,'frozen');
});

test('source responses from another page cannot form a paired observation',async()=>{
  const f=worker({reply:(id,message)=>({...capture(id===1?'event':'spot'),generation:message.generation,cycleId:message.cycleId,
    sourceUrl:id===1?'https://robinhood.com/events/another':'https://robinhood.com/crypto/BTC'})});
  f.tick();await f.flush();assert.equal(f.state.observation,undefined);
  assert.equal(f.state.acquisitionDiagnostics.event.result,'document_changed');
});

function freshSpot(message,overrides={}){
  const readAt=overrides.readAt||iso(0);
  const value={...capture('spot'),readAt,generation:message.generation,cycleId:message.cycleId,
    spot:{price:'$64,123.45',observedAt:readAt,lastReadAt:readAt,lastSourceUpdateAt:readAt,sourceStatus:'fresh'}};
  return {...value,...overrides,spot:{...value.spot,...overrides.spot}};
}
function incompleteEvent(message){return {...capture('event'),generation:message.generation,cycleId:message.cycleId,status:'incomplete'};}

test('an incomplete event keeps independently captured BTC current without refreshing the prior pair',async()=>{
  const f=worker({reply:(id,message)=>id===1?incompleteEvent(message):freshSpot(message)});
  const priorSpot={price:'$64,120.00',observedAt:iso(-1000),lastReadAt:iso(-1000),lastSourceUpdateAt:iso(-1000),sourceStatus:'fresh'};
  const prior={...f.observation,observedAt:iso(-1000),conflicts:[],pairs:[{side:'YES',bid:45,ask:46,observedAt:iso(-1000)}],selectedSide:'YES',threshold:'64100',
    sourceHealth:{lastReadAt:iso(-1000),lastSourceUpdateAt:iso(-1000),sourceStatus:'fresh'},spotContext:priorSpot,
    acquisition:{status:'paired',generation:'session-a',cycleId:0,eventReadAt:iso(-1000),spotReadAt:iso(-1000),capturedAt:iso(-1000),pairSkewMs:0}};
  f.state.observation=prior;f.state.spot=priorSpot;f.state.history=[prior];
  assert.equal(PublicRecords.snapshot(prior,priorSpot,false,'Recording',now).liveUsable,true);
  f.tick();await f.flush();
  assert.equal(f.state.spot.price,'$64,123.45');assert.equal(f.state.spot.lastReadAt,iso(0));
  assert.equal(f.state.observation,prior);assert.deepEqual(f.state.history,[prior]);
  assert.equal(f.state.collectorReadyCommandId,null);
  const snapshot=PublicRecords.snapshot(prior,f.state.spot,false,'Recording',now);
  assert.equal(snapshot.spotStatus,'fresh');assert.equal(snapshot.liveUsable,false);
  assert.deepEqual(f.writes.map(record=>record.type),['spot']);
  assert.equal(f.writes[0].spot.lastSourceUpdateAt,iso(0));
  assert.equal(f.socket.sent[0].status,'incomplete');
});

test('standalone BTC rejects stale, mismatched, or replayed captures without freshening prior evidence',async()=>{
  const cases=[
    {generation:'old'}, {cycleId:99}, {kind:'event'}, {documentId:''}, {status:'incomplete'},
    {sourceUrl:'https://robinhood.com/crypto/ETH'},
    {readAt:iso(-5000),spot:{observedAt:iso(-5000),lastReadAt:iso(-5000)}},
    {readAt:iso(1001),spot:{observedAt:iso(1001),lastReadAt:iso(1001)}},
    {spot:{lastSourceUpdateAt:iso(-5000)}}, {spot:{sourceStatus:'unknown'}},
    {spot:{sourceStatus:'stale'}}, {spot:{observedAt:iso(-5000)}},
    {spot:{lastReadAt:iso(-1000)}}, {spot:{price:'invalid'}}, {readAt:iso(0)},
  ];
  for(const rejected of cases){
    let overrides=null;
    const f=worker({reply:(id,message)=>id===1?incompleteEvent(message):freshSpot(message,overrides===null?{}:{readAt:iso(1000),...overrides})});
    f.tick();await f.flush();assert.equal(f.state.spot?.price,'$64,123.45');
    const prior=f.state.spot;overrides=rejected;f.setNow(now+1000);f.tick(2);await f.flush();
    assert.equal(f.state.spot,prior);assert.equal(f.writes.length,1);
    assert.equal(f.state.collectorReadyCommandId,null);
  }
});

test('an expired captured event cannot prevent fresh standalone BTC or replace the old event',async()=>{
  let expired;
  const f=worker({reply:(id,message)=>id===1?{...capture('event'),generation:message.generation,cycleId:message.cycleId,observation:expired}:freshSpot(message)});
  expired={...f.observation,window:{start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'}};
  f.state.observation=expired;
  f.tick();await f.flush();
  assert.equal(f.state.spot.price,'$64,123.45');assert.equal(f.state.observation,expired);
  assert.deepEqual(f.writes.map(record=>record.type),['spot']);
  assert.equal(f.state.collectorReadyCommandId,null);assert.equal(f.socket.sent[0].status,'finding_current_market');
});

test('standalone BTC cannot publish after Stop, session replacement, tab reassignment, or disconnect',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},
    f=>{f.state.spotTabId=3;},f=>{f.state.eventTabId=3;},f=>f.socket.close()]){
    const pending=[];
    const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
    f.tick();await f.flush();change(f);
    for(const value of pending)value.resolve(value.id===1?incompleteEvent(value.message):freshSpot(value.message));
    await f.flush();assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
    if(f.socket.readyState===1)assert.equal(f.socket.sent[0].status,'superseded');
  }
});

test('a superseded capture cannot publish standalone BTC after a newer tick coalesces',async()=>{
  const pending=[];
  const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();f.tick(2);await f.flush();
  assert.equal(f.socket.sent[0].status,'coalesced');
  for(const value of pending)value.resolve(value.id===1?incompleteEvent(value.message):freshSpot(value.message));
  await f.flush();assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('standalone BTC rechecks its tab URL after the event capture finishes',async()=>{
  const pending=[];
  const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();
  const spot=pending.find(value=>value.id===2);spot.resolve(freshSpot(spot.message));await f.flush();
  f.tabMap.set(2,{url:'https://robinhood.com/crypto/ETH'});
  const event=pending.find(value=>value.id===1);event.resolve(incompleteEvent(event.message));await f.flush();
  assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.state.collectorReadyCommandId,null);assert.equal(f.socket.sent[0].status,'incomplete');
});

test('a healthy pair publishes exactly one BTC record and one event record',async()=>{
  const f=worker();f.tick();await f.flush();
  assert.deepEqual(f.writes.map(record=>record.type),['spot','observation']);
  assert.equal(f.state.observation.acquisition.status,'paired');
  assert.equal(f.socket.sent[0].status,'received');
});

test('missing receivers recover both owned tabs with persisted cooldowns and at most three reloads',async()=>{
  const f=worker({reply:async()=>{throw Error('Could not establish connection. Receiving end does not exist.');}});
  f.tabMap.set(1,{url:'https://robinhood.com/prediction-markets?category=fixture-btc'});
  let cycle=1;
  for(const offset of [0,59999,60000,179999,180000,419999,420000,900000]){
    f.setNow(now+offset);f.tick(cycle++);await f.flush();
  }
  assert.deepEqual(f.reloads,[1,2,1,2,1,2]);
  assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.state.spotRecovery.reloads,3);
  f.state.enabled=false;f.tick(cycle++);await f.flush();
  f.state.enabled=true;f.state.collectorCommandId++;f.setNow(now+1000000);f.tick(cycle++);await f.flush();
  assert.equal(f.reloads.length,6);assert.equal(f.state.acquisitionDiagnostics.event.result,'unavailable');
  assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
});

test('timed-out receivers recover and a later valid capture clears the failure streak',async()=>{
  let missing=true,offset=0;
  const f=worker({deadlineTimer:(callback,ms)=>setTimeout(callback,Math.min(ms,1)),reply:(id,message)=>{
    if(missing)return new Promise(()=>{});
    return id===1?{...capture('event'),readAt:iso(offset),generation:message.generation,cycleId:message.cycleId,
      observation:{...f.observation,observedAt:iso(offset),sourceHealth:{lastReadAt:iso(offset),lastSourceUpdateAt:iso(offset),sourceStatus:'fresh'}}}
      :freshSpot(message,{readAt:iso(offset)});
  }});
  f.tick();await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(f.state.acquisitionDiagnostics.event.result,'timeout');assert.equal(f.reloads.length,0);
  offset=60000;f.setNow(now+offset);f.tick(2);await new Promise(resolve=>setTimeout(resolve,20));
  assert.deepEqual(f.reloads,[1,2]);
  missing=false;offset=61000;f.setNow(now+offset);f.tick(3);await f.flush();
  assert.equal(f.state.observation.acquisition.cycleId,3);assert.equal(f.socket.sent.at(-1).status,'received');
  assert.equal(f.state.eventTransportRecovery.unavailableSince,undefined);
  assert.equal(f.state.eventTransportRecovery.reloads,1);assert.equal(f.state.spotRecovery.unavailableSince,undefined);
});

test('ordinary incomplete and coalesced replies retain their status and clear transport failures without reloads',async()=>{
  for(const status of ['incomplete','coalesced']){
    let mode='failure';
    const f=worker({reply:async()=>{if(mode==='failure')throw Error('Receiving end does not exist.');return {status};}});
    f.tick();await f.flush();assert.equal(f.state.acquisitionDiagnostics.event.result,'unavailable');
    mode='reply';f.setNow(now+60000);f.tick(2);await f.flush();
    assert.equal(f.state.acquisitionDiagnostics.event.result,status);assert.equal(f.reloads.length,0);
    assert.equal(f.state.eventTransportRecovery.unavailableSince,undefined);
    mode='failure';f.setNow(now+120000);f.tick(3);await f.flush();
    assert.equal(f.reloads.length,0);
    f.setNow(now+180000);f.tick(4);await f.flush();assert.deepEqual(f.reloads,[1,2]);
  }
});

test('context-invalidated replies trigger bounded recovery instead of being mislabeled as navigation',async()=>{
  const f=worker({reply:async()=>({status:'context_invalidated'})});
  f.tick();await f.flush();assert.equal(f.state.acquisitionDiagnostics.event.result,'context_invalidated');
  assert.equal(f.reloads.length,0);
  f.setNow(now+60000);f.tick(2);await f.flush();assert.deepEqual(f.reloads,[1,2]);
});

test('transport recovery rechecks Stop, tab ownership, URL, and connection before reloading',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},
    f=>{f.state.eventTabId=3;},f=>{f.tabMap.set(1,{url:'https://robinhood.com/crypto/ETH'});},
    f=>f.socket.close()]){
    const f=worker({reply:async(id,message)=>{if(id===1)throw Error('Receiving end does not exist.');return freshSpot(message);}});
    f.tick();await f.flush();assert.equal(f.state.spot.price,'$64,123.45');
    const originalGet=f.chrome.tabs.get;let release,calls=0;
    f.chrome.tabs.get=async id=>{
      if(id===1&&++calls===2)return new Promise(resolve=>{release=()=>resolve(originalGet(id));});
      return originalGet(id);
    };
    f.setNow(now+60000);f.tick(2);await f.flush();assert.equal(typeof release,'function');
    change(f);release();await f.flush();assert.equal(f.reloads.length,0);
    assert.equal(f.state.observation,undefined);
  }
});

test('newer coalesced ticks do not erase the in-flight timeout recovery streak',async()=>{
  const deadlines=[];
  const f=worker({reply:()=>new Promise(()=>{}),deadlineTimer:callback=>{deadlines.push(callback);return null;}});
  f.tick();await f.flush();f.tick(2);await f.flush();
  for(const deadline of deadlines.splice(0))deadline();await f.flush();
  assert.equal(f.state.acquisitionDiagnostics.event.result,'timeout');
  assert.equal(f.state.eventTransportRecovery.unavailableSince,now);assert.equal(f.reloads.length,0);
  f.setNow(now+60000);f.tick(3);await f.flush();f.tick(4);await f.flush();
  for(const deadline of deadlines.splice(0))deadline();await f.flush();
  assert.deepEqual(f.reloads,[1,2]);assert.equal(f.state.eventTransportRecovery.reloads,1);
  assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('late content recovery writes cannot erase the seeded transport reload budget or hub state',async()=>{
  let failing=true;
  const f=worker({reply:async()=>{if(failing)throw Error('Receiving end does not exist.');return {status:'incomplete'};}});
  const original={reloads:1,lastReloadAt:now-200000,hubCategoryAttempted:true};
  f.state.collectorRecovery=original;
  f.tick();await f.flush();assert.equal(f.state.eventTransportRecovery.reloads,1);
  assert.equal(f.state.collectorRecovery,original);
  f.setNow(now+120000);f.tick(2);await f.flush();assert.equal(f.state.eventTransportRecovery.reloads,2);
  const delayedContent={reloads:0,hubCategoryAttempted:true,controlAttempted:true};
  f.state.collectorRecovery=delayedContent;
  f.setNow(now+360000);f.tick(3);await f.flush();
  f.setNow(now+900000);f.tick(4);await f.flush();
  assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.reloads.filter(id=>id===1).length,2);
  failing=false;f.tick(5);await f.flush();
  assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.state.eventTransportRecovery.unavailableSince,undefined);
  assert.equal(f.state.collectorRecovery,delayedContent);
});

test('a superseded healthy pair cannot publish after a newer cycle coalesces',async()=>{
  const pending=[];
  const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();f.tick(2);await f.flush();assert.equal(f.socket.sent[0].status,'coalesced');
  for(const value of pending)value.resolve(value.id===1?{...capture('event'),generation:value.message.generation,
    cycleId:value.message.cycleId,observation:f.observation}:freshSpot(value.message));
  await f.flush();assert.equal(f.state.observation,undefined);assert.equal(f.state.spot,undefined);
  assert.equal(f.writes.length,0);assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('paired publication checks the current cycle again after its awaited storage read',async()=>{
  const f=worker(),originalGet=f.chrome.storage.local.get;let release;
  f.chrome.storage.local.get=async keys=>{
    if(Array.isArray(keys)&&keys.length===2&&keys.includes('enabled')&&keys.includes('collectorCommandId')){
      return new Promise(resolve=>{release=()=>resolve(originalGet(keys));});
    }
    return originalGet(keys);
  };
  f.tick();await f.flush();assert.equal(typeof release,'function');
  f.tick(2);await f.flush();assert.equal(f.socket.sent[0].status,'coalesced');
  release();await f.flush();assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'inactive');
});
