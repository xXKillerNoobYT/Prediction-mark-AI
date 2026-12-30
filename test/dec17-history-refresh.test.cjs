'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const PredictHistory=require('../extension/predict-history.js');
const code=fs.readFileSync(require.resolve('../extension/background.js'),'utf8');
const start=code.indexOf('async function readPredictHistory()'),end=code.indexOf('chrome.runtime.onMessage.addListener',start);
const close=Date.parse('2026-12-16T15:00:00Z'),due=close+300000;
function fixture(){
  const memory={enabled:true,eventTabId:1,collectorCommandId:1,offeredHistory:1,dedicatedHistoryId:2},times=[],reloads=[],writes=[],calls=[],requests=new Map();
  const tab={id:2,incognito:false,windowId:7,url:'https://robinhood.com/account/history?type=eventContracts',active:false,status:'complete'};
  const state={at:due-1,document:'old',safe:true,tab,memory,times,reloads,writes,calls};
  const store={get:async()=>structuredClone(memory),set:async item=>Object.assign(memory,structuredClone(item))};
  const book={ledgerId:'fixture',historyMarketEnds:[new Date(close).toISOString()],readTargets:[
    {state:'PENDING',brokerOrderId:'owned',lastReceipt:{feeCents:0}}],historyComparisons:[]};
  const chrome={storage:{local:store,session:store},alarms:{create:(key,{when})=>times.push(when)},
    tabs:{query:async()=>[tab],get:async id=>id===1?{id,windowId:7,incognito:false}:{...tab},reload:async id=>reloads.push(id),
      sendMessage:async(id,msg)=>{
        calls.push(msg);if(state.noReceiver)throw Error('Receiving end does not exist.');
        requests.get(msg.requestId).resolve({documentId:state.document,receivedAt:state.at,
          result:{requestId:msg.requestId,observedAt:state.at,rows:[],refreshSafe:state.safe,...state.reply}});
      }}};
  state.wake=()=>vm.runInNewContext(code.slice(start,end)+'\ncheckPredictHistory',{
    observerStartEpoch:0,collectorBindingVersion:1,observerBoot:null,crypto:{randomUUID:()=>String(calls.length)},
    Date:class extends Date{static now(){return state.at;}},chrome,privateRequests:new Set(),autoSession:{status:()=>({state:state.busy?'submitting':'off'})},setTimeout:state.clock,
    tabNavigationVersions:new Map(),predictHistoryRequests:requests,PredictHistory,messageDeadline:p=>p,
    missingReceiver:()=>true,collectorTab:()=>tab,
    ownExecution:{readBook:async()=>book,reconcilePredictHistory:async ev=>{writes.push(ev.binding.documentId);return 0;}}
  });
  state.chrome=chrome;state.book=book;return state;
}
for(const active of [true,false])test('an unavailable user History page defers automatic refresh across wake, active '+active,async()=>{
  const f=fixture();f.at=due;f.noReceiver=true;f.tab.active=active;f.memory.dedicatedHistoryId=9;f.memory.offeredHistory=0;
  const offered=[];
  f.chrome.tabs.create=async options=>{offered.push({...options});return {id:4};};
  assert.equal((await f.wake()(true)).status,'history_refresh_deferred');
  assert.equal((await f.wake()(false)).status,'history_unverified');
  f.noReceiver=false;f.tab.id=12;
  assert.equal((await f.wake()(true)).status,'history_refresh_deferred');
  assert.deepEqual(offered,[]);assert.deepEqual(f.writes,[]);assert.deepEqual(f.reloads,[]);
  assert.equal(f.memory.predictHistoryProgress,undefined);assert.equal(f.memory.dedicatedHistoryId,9);
  assert.equal((await f.wake()(false)).status,'history_checked');
  assert.deepEqual(f.writes,['old']);assert.equal(f.memory.predictHistoryProgress,undefined);
  assert.ok(f.calls.every(msg=>!msg.expandMatching&&!msg.checkRefresh&&!msg.expandHistorical));
});
test('automatic and manual checks stay passive after restart and on a user-reopened tab',async()=>{
  const f=fixture(),created=[];
  f.memory.offeredHistory=0;
  f.chrome.tabs.create=async options=>created.push(options);
  f.book.historyComparisons=[{attemptId:'local',side:'YES',limitCents:20,quantity:1,priceCents:20,
    roundKey:'example|60,000.00',marketWindow:{start:new Date(close-900000).toISOString(),end:new Date(close).toISOString()}}];
  for(const id of [2,6,9]){
    f.tab.id=id;
    const check=f.wake();
    assert.equal((await check(true)).status,'history_checked');
    assert.equal((await check(false)).status,'history_checked');
    assert.equal(f.memory.dedicatedHistoryId,2);
  }
  assert.equal(f.writes.length,6);assert.deepEqual(created,[]);assert.deepEqual(f.reloads,[]);
  assert.ok(f.calls.every(msg=>msg.confirmations.length===1&&!msg.expandMatching&&!msg.checkRefresh));
});
test('wrong window, private, filtered, pending and unavailable History tabs block reads and creation',async()=>{
  for(const flags of [{windowId:9},{incognito:true},{id:-1},{discarded:true},{frozen:true},{status:'loading'},
    {url:'https://robinhood.com/account/history?type=stocks'},{url:'https://robinhood.com/account/history/'},
    {url:'https://robinhood.com/account/history?type=eventContracts&type=stocks'},
    {url:'about:blank',pendingUrl:'https://robinhood.com/account/history'}]){
    const f=fixture(),created=[];delete f.memory.offeredHistory;
    Object.assign(f.tab,flags);
    f.chrome.tabs.create=async options=>created.push(options);
    assert.equal((await f.wake()(true)).status,'history_tab_required');
    assert.equal((await f.wake()(false)).status,'history_tab_required');
    assert.deepEqual(created,[]);assert.deepEqual(f.calls,[]);assert.deepEqual(f.reloads,[]);
  }
});
test('creation checks for a new History match again, and coalesces creation across repeat starts and wake',async()=>{
  const f=fixture(),created=[];delete f.memory.offeredHistory;delete f.memory.dedicatedHistoryId;
  const check=f.wake();
  f.chrome.tabs.create=async options=>{created.push({...options});return {...options,id:8,incognito:false};};
  f.chrome.tabs.query=async query=>query.windowId?[]:[f.tab];
  assert.equal((await check(true)).status,'history_tab_required');
  assert.deepEqual(created,[]);
  f.chrome.tabs.query=async()=>[{id:5,url:'https://robinhood.com.example/account/history?type=eventContracts'},
    {id:7,url:'https://other@robinhood.com/account/history?type=eventContracts'}];
  assert.equal((await check(false)).status,'history_tab_required');
  const results=await Promise.all([check(true),check(true)]);
  assert.deepEqual(results.map(r=>r.status),['history_opening','history_opening']);
  assert.equal((await f.wake()(true)).status,'history_tab_required');
  assert.deepEqual(created,[{url:f.tab.url,active:false,windowId:7}]);assert.equal(f.memory.dedicatedHistoryId,8);
  assert.deepEqual(f.calls,[]);
});
for(const step of ['passive','manual','due','renew','create','reply','reload']){
  test('moving the event tab out of the History window blocks '+step,async()=>{
    const f=fixture(),{tabs,storage}=f.chrome,created=[];
    const get=tabs.get,send=tabs.sendMessage,set=storage.session.set;
    let moved=false;
    if(['passive','manual','reply','create'].includes(step))delete f.memory.dedicatedHistoryId;
    if(step==='create')delete f.memory.offeredHistory;
    if(['due','reload'].includes(step))f.at=due;
    if(step==='renew'){
      f.memory.collectorCommandId=2;f.reply={readSafe:true};
      f.memory.dedicatedHistoryDocument={id:2,windowId:7,documentId:'old'};
    }
    tabs.query=async query=>{
      if(step==='create'){if(query.url)moved=true;return [];}
      if(!['reply','reload'].includes(step))moved=true;
      return [f.tab];
    };
    tabs.get=async id=>id===1&&moved?{id,windowId:12,incognito:false}:get(id);
    tabs.sendMessage=async(...args)=>{if(step==='reply')moved=true;return send(...args);};
    storage.session.set=async patch=>{if(step==='reload'&&patch.predictHistoryReload)moved=true;return set(patch);};
    tabs.create=async options=>{created.push(options);return {...options,id:4,incognito:false};};
    const result=await f.wake()(step!=='manual');
    assert.equal(moved,true);
    assert.deepEqual(created,[]);assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);
    assert.equal(f.calls.length,['reply','reload'].includes(step)?1:0);
    assert.equal(result.status,step==='create'?'history_tab_required':step==='reload'?'history_refresh_deferred':'history_unverified');
    assert.equal(f.memory.predictHistoryProgress,undefined);
    if(step==='renew')assert.equal(f.memory.offeredHistory,1);
  });
}
test('a moved tab or revoked dedication stops dispatch and revocation during reload leaves refresh due',async()=>{
  for(const change of ['moved','released','during reload']){
    const f=recent(),{tabs,storage}=f.chrome;
    const get=tabs.get,store=storage.session,set=store.set,read=store.get;
    tabs.get=async id=>{
      const tab=await get(id);
      if(id===2&&change==='moved')tab.windowId=12;
      return tab;
    };
    store.get=async keys=>{
      const result=await read(keys);
      if(change==='released'&&keys.includes('predictHistoryReload'))f.memory.dedicatedHistoryId=null;
      return result;
    };
    store.set=async patch=>{
      await set(patch);
      if(change==='during reload'&&patch.predictHistoryReload)f.memory.dedicatedHistoryId=null;
    };
    const result=await f.wake()(true);
    assert.equal(result.status,change==='during reload'?'history_refresh_deferred':'history_unverified');
    assert.equal(f.calls.length,change==='during reload'?1:0);
    assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);assert.equal(f.memory.predictHistoryProgress,undefined);
  }
});
test('a new observer command reuses only the same attested untouched document after a worker restart',async()=>{
  for(const change of ['none','other document','other id','active','touched','no receiver','no proof','stale','stop']){
    const f=fixture(),created=[],tabs=f.chrome.tabs;
    tabs.create=async options=>{created.push(options);return {...options,incognito:false,id:2};};
    delete f.memory.dedicatedHistoryId;delete f.memory.offeredHistory;
    tabs.query=async()=>[];
    assert.equal((await f.wake()(true)).status,'history_opening');
    tabs.query=async()=>[f.tab];
    assert.equal((await f.wake()(true)).status,'history_checked');
    f.calls.length=0;f.writes.length=0;
    f.memory.collectorCommandId=2;f.at=due;
    f.reply={readSafe:true};
    if(change==='other document')f.document='user-reopened';
    if(change==='other id')f.tab.id=5;
    if(change==='active')f.tab.active=true;
    if(change==='touched'){f.safe=false;f.reply={};}
    if(change==='no receiver')f.noReceiver=true;
    if(change==='no proof')delete f.memory.dedicatedHistoryDocument;
    if(change==='stale')f.reply.observedAt=f.at-6000;
    if(change==='stop'){
      const send=tabs.sendMessage;
      tabs.sendMessage=async(...args)=>{f.memory.enabled=false;return send(...args);};
    }
    const check=f.wake();
    await Promise.all([check(true),check(true)]);
    assert.equal(created.length,1,change);assert.deepEqual(f.writes,[],change);
    assert.equal(f.memory.predictHistoryProgress,undefined,change);
    if(change==='none'){
      assert.equal(f.memory.offeredHistory,2);assert.deepEqual(f.reloads,[2]);
      assert.deepEqual([...f.calls[0].orderIds],[]);assert.equal(f.calls[0].checkRefresh,true);
      f.document='replacement';assert.equal((await f.wake()(true)).status,'history_checked');
      assert.equal(f.memory.predictHistoryProgress.completed,due);
      assert.deepEqual(f.writes,['replacement']);
    }else{
      assert.equal(f.memory.offeredHistory,1,change);assert.deepEqual(f.reloads,[],change);
      assert.ok(f.calls.every(m=>!m.orderIds.length&&!m.expandMatching&&!m.expandHistorical),change);
    }
  }
});
test('post-close alarm survives wake, never reconciles the pre-refresh document, and coalesces duplicate ticks',async()=>{
  const f=fixture(),check=f.wake();
  await check(true);assert.ok(f.times.includes(due));assert.deepEqual(f.reloads,[]);
  f.writes.length=0;f.at=due;
  await Promise.all([check(true),check(true)]);assert.deepEqual(f.reloads,[2]);assert.deepEqual(f.writes,[]);
  const again=f.wake();await again(true);assert.deepEqual(f.reloads,[2]);assert.deepEqual(f.writes,[]);
  f.document='replacement';await again(true);assert.deepEqual(f.writes,['replacement']);
  await f.wake()(true);assert.deepEqual(f.reloads,[2]);
  f.at+=90000;await again(true);assert.deepEqual(f.reloads,[2]);
  f.at+=900000;await again(true);assert.deepEqual(f.reloads,[2,2]);
});
test('interrupted refresh never commits the old page and retries once in the next scheduled interval',async()=>{
  const f=fixture();f.at=due;await f.wake()(true);
  assert.deepEqual(f.reloads,[2]);assert.equal(f.memory.predictHistoryReload.due,due);
  // The worker can stop after persisting the marker, before navigation happens.
  f.at+=60000;await f.wake()(true);assert.deepEqual(f.reloads,[2]);
  f.at=due+900000;
  assert.equal((await f.wake()(false)).status,'history_refresh_pending');
  f.tab.active=true;await f.wake()(true);assert.deepEqual(f.reloads,[2]);
  f.tab.active=false;await f.wake()(true);await f.wake()(true);
  assert.deepEqual(f.reloads,[2,2]);assert.deepEqual(f.writes,[]);
  f.document='after-recovery';await f.wake()(true);
  assert.deepEqual(f.writes,['after-recovery']);assert.equal(f.memory.predictHistoryProgress.completed,due+900000);
});
test('a corroborated fill without a broker ID still gets its scheduled read, without heartbeat duplication',async()=>{
  const f=fixture();f.book.readTargets=[];
  f.book.historyComparisons=[{attemptId:'local',matched:true,side:'YES',limitCents:20,quantity:1,priceCents:20,
    roundKey:'example|60,000.00',marketWindow:{start:new Date(close-900000).toISOString(),end:new Date(close).toISOString()}}];
  await f.wake()(true);assert.ok(f.times.includes(due));assert.equal(f.calls.length,0);
  f.at=due;await f.wake()(true);assert.deepEqual(f.reloads,[2]);assert.equal(f.writes.length,0);
  f.document='new';await f.wake()(true);
  assert.equal(f.calls.at(-1).confirmations.length,1);assert.equal(f.memory.predictHistoryProgress.completed,due);
  assert.equal(f.writes.length,0);const count=f.calls.length;
  f.at+=30000;await f.wake()(true);assert.equal(f.calls.length,count);
  f.at=due+900000;await f.wake()(true);assert.deepEqual(f.reloads,[2,2]);
});
test('manual reads cannot commit a document pending replacement',async()=>{
  const f=fixture();f.at=due;await f.wake()(true);
  const result=await f.wake()(false);
  assert.equal(result.status,'history_refresh_pending');assert.deepEqual(f.writes,[]);
  f.document='fresh';await f.wake()(true);assert.deepEqual(f.writes,['fresh']);
});
test('receiver loss gives no authority to reload an unrelated hidden page',async()=>{
  const f=fixture();f.at=due;f.noReceiver=true;const check=f.wake();
  await check(true);assert.deepEqual(f.reloads,[]);
  f.noReceiver=false;await check(true);assert.deepEqual(f.reloads,[2]);
  f.document='new';await check(true);assert.deepEqual(f.reloads,[2]);
});
test('an overdue history read waits for observer permission and a verified untouched hidden document',async()=>{
  const f=fixture(),check=f.wake();f.at=due+86400001;f.memory.enabled=false;
  await check(true);assert.equal(f.calls.length,0);f.memory.enabled=true;
  f.tab.active=true;await check(true);assert.equal(f.reloads.length,0);
  f.tab.active=false;f.safe=false;await check(true);assert.equal(f.reloads.length,0);
  f.safe=true;await check(true);assert.equal(f.reloads.length,1);
});
test('unmatched history hints are processed through more than one batch without starvation',async()=>{
  const f=fixture();f.book.historyComparisons=Array.from({length:299},(_,i)=>({
    attemptId:String(i),side:'YES',limitCents:20,quantity:1,priceCents:20,roundKey:'test-'+i,
    marketWindow:{start:new Date(close-900000).toISOString(),end:new Date(close).toISOString()}}));
  const original=PredictHistory.confirmationHints;
  try{
    PredictHistory.confirmationHints=rows=>rows.map(r=>({round:r.roundKey}));
    const check=f.wake();await check(true);await check(true);
    assert.equal(new Set(f.calls.flatMap(c=>c.confirmations||[]).map(h=>h.round)).size,299);
  }finally{PredictHistory.confirmationHints=original;}
});
function recent(){
  const f=fixture(),timers=[];f.at=close-60000;
  f.book.historyPendingAt=f.at-500;
  f.memory.dedicatedHistoryId=f.tab.id;
  f.memory.offeredHistory=1;
  f.timers=timers;
  f.clock=(fn,ms)=>{timers.push({fn,ms});return timers.length;};
  return f;
}
test('a dispatched purchase replaces stale history before close, reads late rows and still schedules close +5',async()=>{
  const f=recent(),check=f.wake();
  await check(true);
  assert.deepEqual(f.reloads,[2]);assert.deepEqual(f.writes,[]);
  await f.wake()(true);assert.deepEqual(f.writes,[]);
  f.document='fresh';await f.wake()(true);
  assert.deepEqual(f.writes,['fresh']);assert.equal(f.memory.predictHistoryProgress?.completed,undefined);
  assert.ok(f.timers.length);
  f.at+=1000;
  await f.timers.at(-1).fn();
  assert.deepEqual(f.writes,['fresh','fresh']);
  assert.equal(f.memory.predictHistoryStatus.reason,'no_verified_change');
  delete f.book.historyPendingAt;
  f.at=due;await check(true);assert.deepEqual(f.reloads,[2,2]);
  f.document='settlement';await check(true);
  assert.equal(f.memory.predictHistoryProgress.completed,due);
});
test('a busy submission retries after quiet without touching a visible or duplicate user tab',async()=>{
  const f=recent();delete f.memory.dedicatedHistoryId;delete f.memory.offeredHistory;
  f.tab.active=true;f.busy=true;
  const created=[];
  f.chrome.tabs.query=async()=>[f.tab,{...f.tab,id:3,active:false}];
  f.chrome.tabs.create=async options=>{created.push({...options});return {...options,incognito:false,id:4};};
  const check=f.wake();
  assert.equal((await check(true)).status,'submission_pending');
  f.busy=false;await f.timers.at(-1).fn();
  assert.deepEqual(created,[]);assert.equal(f.memory.predictHistoryStatus.reason,'history_tab_required');
  assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);
  f.chrome.tabs.query=async()=>[];
  assert.equal((await check(true)).status,'history_opening');
  assert.deepEqual(created,[{url:f.tab.url,active:false,windowId:7}]);
  const dedicated={...f.tab,id:4,active:false,status:'loading'};
  f.chrome.tabs.query=async()=>[dedicated];f.chrome.tabs.get=async id=>id===1?{id,windowId:7,incognito:false}:dedicated;
  await check(true);assert.equal(f.calls.length,0);
  dedicated.status='complete';f.document='created';await check(true);
  assert.deepEqual(f.writes,['created']);assert.deepEqual(f.reloads,[]);
});
for(const flags of [{active:true},{discarded:true},{frozen:true},{pendingUrl:'https://example.org/'}]){
  test('no post-submit navigation on unavailable history '+JSON.stringify(flags),async()=>{
    const f=recent();Object.assign(f.tab,flags);await f.wake()(true);
    assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);
    f.memory.enabled=false;await f.timers.at(-1).fn();
    assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);
  });
}

test('a user-touched hidden History leaves refresh due without opening a separate tab',async()=>{
  const f=recent(),opened=[];
  f.safe=false;delete f.memory.offeredHistory;delete f.memory.dedicatedHistoryId;
  f.chrome.tabs.create=async options=>{opened.push({...options});return {id:9};};
  await f.wake()(true);
  assert.deepEqual(opened,[]);
  assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);
  assert.equal(f.memory.predictHistoryStatus.readAt,null);
  assert.equal(f.memory.predictHistoryStatus.reason,'history_refresh_deferred');
  assert.equal(f.memory.predictHistoryProgress,undefined);
});
test('Stop during replacement prevents receipt writes and cancels the retry',async()=>{
  const f=recent(),check=f.wake();
  await check(true);f.document='new';f.memory.enabled=false;
  await f.timers.at(-1).fn();
  assert.deepEqual(f.writes,[]);assert.equal(f.calls.length,1);
});

test('an expanded neighbor forbids reload but permits reading the fresh replacement',async()=>{
  const f=recent(),check=f.wake();
  Object.assign(f.book.readTargets[0],{roundKey:'example|120.00',side:'YES',quantity:2,limitCents:45,
    marketWindow:{start:new Date(close-900000).toISOString(),end:new Date(close).toISOString()}});
  await check(true);f.document='replacement';f.safe=false;
  f.reply={readSafe:true};
  assert.equal((await check(true)).status,'history_checked');
  assert.deepEqual(f.writes,['replacement']);assert.deepEqual(f.reloads,[2]);
  assert.equal(f.calls.at(-1).knownHints[0].target,'120.00');
  assert.equal(f.calls.at(-1).expandMatching,true);
  assert.equal(f.memory.predictHistoryProgress.refreshedThrough,f.book.historyPendingAt);
});

test('manual and scheduled settlement checks rotate across restarts behind pending reads',async()=>{
  const f=fixture();
  const past=Array.from({length:41},(_,i)=>({state:'SETTLED',brokerOrderId:'past'+i,lastReceipt:{feeCents:1},
    marketWindow:{start:new Date(close-900000).toISOString(),end:new Date(close).toISOString()}}));
  f.book.readTargets.unshift(...past);
  await f.wake()(true);
  assert.deepEqual([...f.calls[0].orderIds],['owned']);
  const seen=[new Set(),new Set()];
  for(let i=0;i<6;i++){
    if(i%2){
      f.at=due+i*900000;
      await f.wake()(true);f.document='fresh'+i;
    }
    await f.wake()(i%2===1);
    const ids=f.calls.at(-1).orderIds;
    assert.deepEqual([...f.calls.at(-2).orderIds],['owned']);assert.equal(ids.length,16);
    for(const id of ids)seen[i%2].add(id);
  }
  assert.deepEqual(seen.map(ids=>ids.size),[41,41]);
});
