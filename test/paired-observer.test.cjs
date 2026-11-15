const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const Acquisition=require('../extension/acquisition.js');
const Market=require('../extension/market.js');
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

function worker({reply,blockedLogs=false}={}){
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
    chrome,Date:ClockDate,WebSocket:Socket,Acquisition,AbortSignal,setTimeout,clearTimeout,TextEncoder,
    crypto:require('node:crypto').webcrypto,
    PublicRecords:{sanitizeObservation:value=>value,mergeObservations:(prior,next)=>next},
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
  assert.deepEqual(f.reloads,[1,1,1]);assert.equal(f.state.collectorRecovery.reloads,3);
  assert.equal(f.state.acquisitionDiagnostics.event.result,'frozen');
});

test('source responses from another page cannot form a paired observation',async()=>{
  const f=worker({reply:(id,message)=>({...capture(id===1?'event':'spot'),generation:message.generation,cycleId:message.cycleId,
    sourceUrl:id===1?'https://robinhood.com/events/another':'https://robinhood.com/crypto/BTC'})});
  f.tick();await f.flush();assert.equal(f.state.observation,undefined);
  assert.equal(f.state.acquisitionDiagnostics.event.result,'document_changed');
});
