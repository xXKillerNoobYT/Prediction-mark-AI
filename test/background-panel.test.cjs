const test=require('node:test');const assert=require('node:assert/strict');const vm=require('node:vm');const fs=require('node:fs');
const PublicRecords=require('../extension/public-records.js');

test('visible-panel bridge reads only owned allowed tabs at selected cadence without relying on document title',async()=>{
  let now=100000;let listener;const requests=[];const behavior=[];
  const state={enabled:true,eventTabId:1,spotTabId:2,intervalSeconds:5};
  const tabs=new Map([[1,{url:'https://robinhood.com/events/fixture',title:'Unverified document title'}],
    [2,{url:'https://robinhood.com/crypto/BTC',title:'Bitcoin'}]]);
  class ClockDate extends Date {static now(){return now;}}
  const chrome={storage:{local:{async get(keys){return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,state[k]]));},async set(values){Object.assign(state,values);}}},
    tabs:{async get(id){return tabs.get(id);},async sendMessage(id,message){requests.push({id,message});return {status:'completed'};}},
    runtime:{id:'owned',getURL:path=>'chrome-extension://owned/'+path,onMessage:{addListener(fn){listener=fn;}}},
    sidePanel:{async setPanelBehavior(value){behavior.push(value);}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{
    chrome,PublicRecords,Date:ClockDate,AbortSignal,setTimeout,clearTimeout,fetch:async()=>new Response('{}'),crypto:require('node:crypto').webcrypto,TextEncoder,
  });
  const invoke=(sender)=>new Promise(resolve=>{if(!listener({type:'panelTick'},sender,resolve))resolve({status:'rejected'});});
  const sender={id:'owned',url:'chrome-extension://owned/sidepanel.html'};
  assert.equal((await invoke(sender)).status,'requested');assert.deepEqual(requests.map(r=>r.id),[1,2]);
  assert.equal((await invoke(sender)).status,'coalesced');assert.equal(requests.length,2);
  now+=5000;assert.equal((await invoke(sender)).status,'requested');assert.equal(requests.length,4);
  state.enabled=false;now+=5000;assert.equal((await invoke(sender)).status,'inactive');assert.equal(requests.length,4);
  assert.equal((await invoke({id:'owned',url:'chrome-extension://owned/popup.html'})).status,'rejected');
  assert.equal(behavior[0].openPanelOnActionClick,true);
});

test('nonreplying owned-tab messages reach a deadline and release the bridge for later checks',async()=>{
  let now=100000,listener,timerId=0;const timers=new Map(),requests=[];
  const state={enabled:true,eventTabId:1,spotTabId:2,intervalSeconds:5};
  const chrome={storage:{local:{async get(keys){return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,state[k]]));},async set(value){Object.assign(state,value);}}},
    tabs:{async get(id){return {url:id===1?'https://robinhood.com/events/fixture':'https://robinhood.com/crypto/BTC',frozen:true,discarded:false};},
      async sendMessage(id){requests.push(id);return new Promise(()=>{});}},
    runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}}};
  class ClockDate extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{chrome,PublicRecords,Date:ClockDate,AbortSignal,
    setTimeout(callback){const id=++timerId;timers.set(id,callback);return id;},clearTimeout(id){timers.delete(id);},
    fetch:async()=>new Response('{}')});
  const invoke=()=>new Promise(resolve=>listener({type:'panelTick'},{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const fire=()=>{const [id,callback]=timers.entries().next().value;timers.delete(id);callback();};
  const pending=invoke();await flush();fire();await flush();fire();await pending;
  assert.equal(state.panelBridgeDiagnostics.event.result,'timeout');assert.equal(state.panelBridgeDiagnostics.spot.result,'timeout');
  assert.equal(state.panelBridgeDiagnostics.event.frozen,true);assert.deepEqual(requests,[1,2]);
  now+=5000;const next=invoke();await flush();assert.equal(requests.length,3);
  fire();await flush();fire();await next;assert.equal(requests.length,4);
});
