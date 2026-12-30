'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const PredictHistory=require('../extension/predict-history.js');
const worker=fs.readFileSync(require.resolve('../extension/background.js'),'utf8');
const start=worker.indexOf('async function readPredictHistory()'),end=worker.indexOf('chrome.runtime.onMessage.addListener',start);
assert.ok(start>=0&&end>start);
function fixture(change){
  const registry=new Map(),calls=[],writes=[],navigation=new Map(),historyUrl='https://robinhood.com/account/history?type=eventContracts';
  const tab={id:3,windowId:7,incognito:false,status:'complete',url:historyUrl},targets=Array.from({length:513},(_,i)=>({brokerOrderId:'test-'+i,state:'PENDING',lastReceipt:{feeCents:0}}));
  targets.splice(1,0,{brokerOrderId:'settled',state:'SETTLED',lastReceipt:{feeCents:0}});
  let serial=0,busy=false;
  const api=vm.runInNewContext(worker.slice(start,end)+'\nreadPredictHistory',{
    crypto:{randomUUID:()=>'batch-'+(++serial)},autoSession:{status:()=>({state:busy?'submitting':'off'})},
    privateRequests:new Set(),PredictHistory,tabNavigationVersions:navigation,predictHistoryRequests:registry,
    messageDeadline:promise=>promise,chrome:{storage:{local:{get:async()=>({eventTabId:1})}},
      tabs:{query:async()=>[tab],get:async id=>id===1?{id,windowId:7,incognito:false}:tab,
      async sendMessage(id,msg,options){
        assert.equal(id,tab.id);assert.equal(msg.type,'predictHistoryRead');assert.equal(options.frameId,0);
        assert.ok(msg.orderIds.length<=256);calls.push([...msg.orderIds]);
        const result={requestId:msg.requestId,observedAt:Date.now(),rows:[{brokerOrderId:msg.orderIds.at(-1)}]};
        const receipt={documentId:'test-doc',receivedAt:Date.now(),result};
        if(calls.length===2){
          if(change==='document')receipt.documentId+='-changed';
          if(change==='navigation')navigation.set(id,1);
          if(change==='foreign')result.rows=[{brokerOrderId:'test-0'}];
          if(change==='busy')busy=true;
        }
        if(change==='missing')result.rows=[];
        registry.get(msg.requestId).resolve(receipt);
      }}},
    ownExecution:{readBook:async()=>({ledgerId:'test-ledger',readTargets:targets}),async reconcilePredictHistory(batch){
      assert.equal(batch.isCurrent(),true);writes.push({ids:batch.rows.map(r=>r.brokerOrderId),doc:batch.binding.documentId,id:batch.requestId});
      return batch.rows.length;
    }}
  });
  return {api,calls,writes,registry};
}
test('read-only history batches every retained known ID with its own request and rechecks the same tab',async()=>{
  const f=fixture(),result=await f.api();
  assert.equal(result.status,'history_checked');assert.equal(result.updated,3);assert.equal(f.registry.size,0);
  assert.deepEqual(f.calls.map(batch=>batch.length),[256,256,1]);
  assert.deepEqual(f.calls.flat(),Array.from({length:513},(_,i)=>'test-'+i));
  assert.deepEqual(f.writes.map(w=>Array.from(w.ids)),[['test-255'],['test-511'],['test-512']]);
  assert.equal(new Set(f.writes.map(w=>w.id)).size,3);assert.deepEqual([...new Set(f.writes.map(w=>w.doc))],['test-doc']);
});
test('partial history stops on a document change, navigation, submission or a row from another batch',async()=>{
  for(const change of ['document','navigation','busy','foreign']){
    const f=fixture(change),result=await f.api();assert.equal(result.status,'history_unverified',change);
    assert.equal(result.updated,1);assert.equal(f.writes.length,1);assert.equal(f.calls.length,2);assert.equal(f.registry.size,0);
  }
});
test('no records visible in any history batch means zero updates',async()=>{
  const f=fixture('missing'),result=await f.api();assert.equal(result.status,'history_checked');assert.equal(result.updated,0);
  assert.equal(f.calls.length,3);assert.ok(f.writes.every(write=>!write.ids.length));
});
