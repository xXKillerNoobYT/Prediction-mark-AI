'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const PredictHistory=require('../extension/predict-history.js');
const code=fs.readFileSync(require.resolve('../extension/background.js'),'utf8');
const start=code.indexOf('async function readPredictHistory()'),end=code.indexOf('chrome.runtime.onMessage.addListener',start);
const close=Date.parse('2026-12-16T15:00:00Z'),due=close+300000;
function fixture(){
  const memory={enabled:true,collectorCommandId:1},times=[],reloads=[],writes=[],calls=[],requests=new Map();
  const tab={id:2,url:'https://robinhood.com/account/history?type=eventContracts',active:false,status:'complete'};
  const state={at:due-1,document:'old',safe:true,tab,memory,times,reloads,writes,calls};
  const store={get:async()=>structuredClone(memory),set:async item=>Object.assign(memory,structuredClone(item))};
  const book={ledgerId:'fixture',historyMarketEnds:[new Date(close).toISOString()],readTargets:[
    {state:'PENDING',brokerOrderId:'owned',lastReceipt:{feeCents:0}}],historyComparisons:[]};
  const chrome={storage:{local:store,session:store},alarms:{create:(key,{when})=>times.push(when)},
    tabs:{query:async()=>[tab],get:async()=>({...tab}),reload:async id=>reloads.push(id),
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
for(const active of [true,false])test('a dedicated history document replaces an unavailable refresh route once across wake, active '+active,async()=>{
  const f=fixture();f.at=due;f.noReceiver=true;f.tab.active=active;
  const offered=[];
  f.chrome.tabs.create=async options=>{offered.push({...options});return {id:4};};
  await f.wake()(true);
  assert.deepEqual(offered,[{url:f.tab.url,active:false}]);assert.deepEqual(f.writes,[]);
  const dedicated={...f.tab,id:4,active:false};
  f.chrome.tabs.query=async()=>[f.tab,dedicated];
  f.chrome.tabs.get=async id=>{assert.equal(id,4);return dedicated;};
  f.document='owned';f.noReceiver=false;await f.wake()(true);
  assert.deepEqual(f.writes,['owned']);assert.deepEqual(f.reloads,[]);
  assert.equal(f.memory.predictHistoryProgress.completed,due);assert.equal(offered.length,1);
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
  f.chrome.tabs.create=async options=>{created.push({...options});return {id:4};};
  const check=f.wake();
  assert.equal((await check(true)).status,'submission_pending');
  f.busy=false;await f.timers.at(-1).fn();
  assert.deepEqual(created,[{url:f.tab.url,active:false}]);
  assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);
  const dedicated={...f.tab,id:4,active:false,status:'loading'};
  f.chrome.tabs.query=async()=>[f.tab,dedicated];f.chrome.tabs.get=async()=>dedicated;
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

test('a user-touched hidden History gets a separate background read without refreshing that page',async()=>{
  const f=recent(),opened=[];
  f.safe=false;delete f.memory.offeredHistory;delete f.memory.dedicatedHistoryId;
  f.chrome.tabs.create=async options=>{opened.push({...options});return {id:9};};
  await f.wake()(true);
  assert.deepEqual(opened,[{url:f.tab.url,active:false}]);
  assert.deepEqual(f.reloads,[]);assert.deepEqual(f.writes,[]);
  assert.equal(f.memory.predictHistoryStatus.readAt,null);
  assert.equal(f.memory.predictHistoryStatus.reason,'history_opening');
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
