const test=require('node:test');const assert=require('node:assert/strict');const vm=require('node:vm');const fs=require('node:fs');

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
    chrome,Date:ClockDate,AbortSignal,fetch:async()=>new Response('{}'),crypto:require('node:crypto').webcrypto,TextEncoder,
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
