'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const code=fs.readFileSync(require.resolve('../extension/background.js'),'utf8');
const start=code.indexOf('const predictHistoryRequests='),end=code.indexOf('chrome.runtime.onMessage.addListener',start);
const origin='https://robinhood.com/account/history?type=eventContracts';
const marker={schema:'app-owned-enrollment/v1',ledgerId:'local',profileScope:'scope'};
function fixture(persisted={}){
  const now=Date.parse('2026-12-20T23:00Z'),events=[],memory={enabled:true,eventTabId:1,collectorCommandId:8,appOwnedEntryEnrollment:marker};
  const dedicated={id:4,windowId:7,incognito:false,status:'complete',active:false,url:origin};
  const ctx={memory,events,dedicated,now,document:'doc',online:true};
  const storage={get:async()=>structuredClone(memory),set:async val=>{
    assert.deepEqual(Object.keys(val),['verifiedPredictActivity']);
    if(ctx.fail)throw Error('disk');
    Object.assign(memory,structuredClone(val));
  }};
  const tabs=ctx.tabs={query:async()=>[dedicated],get:async id=>id===1?{id,windowId:7,incognito:false}:{...dedicated},sendMessage:async(id,msg,scope)=>{
    assert.equal(id,4);assert.equal(scope.frameId,0);assert.equal(msg.type,'predictHistoryRead');
    assert.equal(msg.readHistoricalFills,true);assert.equal(msg.expandHistorical,true);assert.deepEqual([...msg.orderIds],[]);
    events.push(msg.historyCursor);
    if(ctx.interrupt)ctx.interrupt(msg);
    const result={requestId:msg.requestId,rows:[],observedAt:ctx.now,historicalFills:[{fill:msg.historyCursor,
      filledAt:msg.historyCursor?now-15*86400000:now}],historicalPayouts:[],
      historyPage:{pagination:msg.historyCursor?'incomplete':'advanced',nextCursor:msg.historyCursor?null:1,unverified:0,reachedCutoff:!!msg.historyCursor}};
    if(ctx.corrupt)ctx.corrupt(result);
    ctx.api.pending.get(msg.requestId).resolve({result,documentId:ctx.document,receivedAt:ctx.now});
  }};
  const session={get:async()=>({dedicatedHistoryId:ctx.online?4:null,offeredHistory:8,...structuredClone(persisted)}),
    set:async patch=>Object.assign(persisted,structuredClone(patch))};
  const chrome={storage:{local:storage,session},tabs};
  const sandbox={chrome,ownEnrollmentKey:'appOwnedEntryEnrollment',privateRequests:new Set(),autoSession:{status:()=>({state:ctx.busy?'submitting':'off'})},
    observerStartEpoch:0,collectorBindingVersion:1,tabNavigationVersions:new Map(),crypto:{randomUUID:()=>String(events.length)},
    messageDeadline:p=>p,setTimeout:fn=>queueMicrotask(fn),Date:class extends Date{static now(){return ctx.now;}},
    OwnExecution:{mergePredictActivity:(old,input)=>({...marker,fills:input.historicalFills,payouts:input.historicalPayouts}),
      predictActivitySummary:a=>({buys:a.fills.length,sells:0}),
      predictActivityReport:a=>({recent:{buys:a.fills.length,sells:0},
        latest:{settled:0,oldestStart:null,ambiguous:0,conflicts:0}})}};
  ctx.api=vm.runInNewContext(code.slice(start,end)+'\n({run:backfillPredictActivity,release:releaseHistoryTab,read:predictActivityStatus,pending:predictHistoryRequests,tick:maybeReadAccountHistory,engine:v=>{globalThis.OwnExecution=v;}})',sandbox);
  return ctx;
}
test('Activity on a newly created tab preserves a released tab’s pending reload without blocking',async()=>{
  const reload={tabId:3,documentId:'old',due:123};
  const state={dedicatedHistoryId:3,offeredHistory:7,predictHistoryReload:reload},f=fixture(state),created=[];
  f.api.release(3);await new Promise(setImmediate);
  assert.equal(state.dedicatedHistoryId,null);
  f.tabs.query=async()=>created.length?[f.dedicated]:[];
  f.tabs.create=async options=>{created.push({...options});return f.dedicated;};
  const result=await f.api.run();
  assert.deepEqual(created,[{url:origin,active:false,windowId:7}]);
  assert.equal(state.dedicatedHistoryId,4);assert.equal(state.offeredHistory,8);
  assert.equal(result.status,'history_range_read');assert.deepEqual(f.events,[0,1]);
  assert.deepEqual(state.predictHistoryReload,reload);
});
test('Activity blocks a pending reload on the same tab across documents and during a scan',async()=>{
  for(const tabId of [4,undefined,'4',-1]){
    const f=fixture({predictHistoryReload:{tabId,documentId:'old',due:123}});
    assert.equal((await f.api.run()).status,'history_unverified');assert.deepEqual(f.events,[]);
  }
  const state={predictHistoryReload:{tabId:3,documentId:'old',due:123}},f=fixture(state);
  f.interrupt=()=>{state.predictHistoryReload={tabId:4,documentId:'doc',due:456};};
  assert.equal((await f.api.run()).status,'history_unverified');assert.deepEqual(f.events,[0]);
  assert.equal(f.memory.verifiedPredictActivity,undefined);
});
test('Activity stops when the event tab moves after discovery or during a read',async()=>{
  for(const during of [false,true]){
    const f=fixture(),get=f.tabs.get;
    let moved=false;
    f.tabs.query=async()=>{moved=!during;return [f.dedicated];};
    f.tabs.get=async id=>id===1&&moved?{id,windowId:12,incognito:false}:get(id);
    f.interrupt=()=>{moved=true;};
    assert.equal((await f.api.run()).status,'history_unverified');
    assert.deepEqual(f.events,during?[0]:[]);assert.equal(f.memory.verifiedPredictActivity,undefined);
  }
});
test('manual and automatic Activity scans never adopt, expand or duplicate a user History tab',async()=>{
  for(const url of [origin,'https://robinhood.com/account/history',origin+'&page=2']){
    const state={dedicatedHistoryId:3,offeredHistory:7},f=fixture(state),opened=[];
    f.dedicated.url=url;f.memory.collectorReadyCommandId=8;
    f.tabs.create=async options=>{opened.push(options);throw Error('unexpected creation');};
    assert.equal((await f.api.run()).status,'history_tab_required');
    assert.equal((await f.api.tick({status:'no_known_receipts'})).status,'history_tab_required');
    assert.deepEqual(state,{dedicatedHistoryId:3,offeredHistory:7});assert.deepEqual(opened,[]);assert.deepEqual(f.events,[]);
    assert.equal(f.memory.verifiedPredictActivity,undefined);
  }
});
test('Activity can renew only its original inactive document after another Start',async()=>{
  for(const change of ['none','replacement','touched','no proof']){
    const session={},first=fixture(session);
    assert.equal((await first.api.run()).status,'history_range_read');
    const next=fixture(session),send=next.tabs.sendMessage,probes=[];
    next.memory.collectorCommandId=9;
    if(change==='no proof')delete session.dedicatedHistoryDocument;
    if(change==='replacement')next.document='other';
    next.tabs.sendMessage=async(id,msg,scope)=>{
      if(msg.checkRefresh){
        probes.push({id,document:scope.documentId,ids:[...msg.orderIds],expand:!!msg.expandHistorical||!!msg.expandMatching});
        const result={requestId:msg.requestId,observedAt:next.now,rows:[],readSafe:true,refreshSafe:change!=='touched'};
        next.api.pending.get(msg.requestId).resolve({result,documentId:next.document,receivedAt:next.now});
        return;
      }
      assert.equal(scope.documentId,'doc');
      return send(id,msg,scope);
    };
    const result=await next.api.run();
    assert.deepEqual(probes,change==='no proof'?[]:[{id:4,document:'doc',ids:[],expand:false}]);
    if(change==='none'){
      assert.equal(result.status,'history_range_read');assert.deepEqual(next.events,[0,1]);assert.equal(session.offeredHistory,9);
    }else{
      assert.equal(result.status,'history_tab_required');assert.deepEqual(next.events,[]);
      assert.equal(session.offeredHistory,undefined);assert.equal(next.memory.verifiedPredictActivity,undefined);
    }
  }
});
test('a dedicated read scans older cards, saves only reporting evidence, reads it back and coalesces',async()=>{
  const f=fixture();
  const [a,b]=await Promise.all([f.api.run(),f.api.run()]);
  assert.deepEqual(f.events,[0,1]);assert.equal(a.buys,2);assert.equal(b.buys,2);
  assert.equal(a.reachedCutoff,true);assert.equal(a.status,'history_range_read');
  assert.equal((await f.api.read()).buys,2);
  assert.equal(f.memory.appOwnedEntryEnrollment,marker);
  assert.equal(a.fills,undefined);
});
for(const key of ['busy','disabled','not dedicated','active','moved','stopped','stale','wrong request','later document','disk','malformed cursor']){
  test('historical read rejects '+key,async()=>{
    const f=fixture();
    if(key==='busy')f.busy=true;
    if(key==='disabled')f.memory.enabled=false;
    if(key==='not dedicated')f.online=false;
    if(key==='active')f.dedicated.active=true;
    if(key==='disk')f.fail=true;
    if(key==='moved')f.interrupt=()=>{f.dedicated.url+='&private=1';};
    if(key==='stopped')f.interrupt=()=>{f.memory.enabled=false;};
    if(key==='stale')f.corrupt=r=>{r.observedAt-=9999;};
    if(key==='wrong request')f.corrupt=r=>{r.requestId='different';};
    if(key==='malformed cursor')f.corrupt=r=>{r.historyPage.nextCursor=0;};
    if(key==='later document')f.interrupt=msg=>{if(msg.historyCursor)f.document='new';};
    const out=await f.api.run();
    assert.notEqual(out.status,'history_range_read');
    assert.ok(!f.memory.verifiedPredictActivity?.reachedCutoff);
    if(['busy','disabled','not dedicated','active'].includes(key))assert.equal(f.events.length,0);
  });
}
test('account reporting uses the real parser, matches payout IDs and survives reload without app order evidence',async()=>{
  const f=fixture(),parse=require('../extension/predict-history.js').parseHistoricalEvidence;
  const event='Will the price of bitcoin be above $12,345.10 at the end of time period Dec 8 - 8:00PM EST to 8:15PM EST?';
  const link=kind=>'/events/btc-15-min?source=event_contract_'+kind+'&contract=12345678-1234-1234-1234-123456789abc';
  const buy=parse({header:'$12,345.10 or above Limit Buy\nNo · Dec 8\n-$0.41\n1 contract @39.50¢',
    body:['Event',event,'Order status','Filled','Submitted','Dec 8, 2026','Limit price','$0.40',
      'Avg filled price','$0.395','Filled quantity','1 of 1','Filled','Dec 8, 2026 at 6:05 PM MST',
      'Commission and fees','$0.015','Total cost','$0.41'].join('\n'),event:[link('order')]},f.now);
  const payout=parse({header:'$12,345.10 or above Payout\nNo · Dec 8\n+$0.00',
    body:['Event',event,'Settlement time','Dec 8, 2026 at 6:20 PM MST','Settlement price','$0.00',
      'Quantity','1','Realized loss','$0.40'].join('\n'),event:[link('payout')]},f.now);
  assert.ok(buy&&payout);
  f.api.engine(require('../extension/own-execution.js'));
  f.corrupt=r=>{
    const newer=r.historyPage.nextCursor===1;
    r.historicalFills=newer?[]:[buy];
    r.historicalPayouts=newer?[payout]:[];
    if(!newer){r.historyPage.pagination='exhausted';r.historyPage.reachedCutoff=false;}
  };
  for(let i=0;i<2;i++){
    const out=await f.api.run();
    assert.equal(out.status,'history_range_read');
    assert.equal(out.netCents,-41);assert.equal(out.losses,1);assert.equal(out.actualRate,0);
    assert.equal(out.pending,0);assert.equal(out.pairedSells,0);
    assert.equal(out.fills,undefined);
  }
  const reopened=fixture();reopened.api.engine(require('../extension/own-execution.js'));
  reopened.memory.verifiedPredictActivity=structuredClone(f.memory.verifiedPredictActivity);
  assert.equal((await reopened.api.read()).losses,1);
  reopened.memory.appOwnedEntryEnrollment={...marker,profileScope:'changed'};
  assert.equal((await reopened.api.read()).status,'history_not_read');
  assert.equal(f.memory.appOwnedEntryJournal,undefined);
  // Three quarters, two outside the date filter. One older pair was already
  // marked missing. A 14-day pass can change only the covered quarter.
  const partial=fixture();
  partial.api.engine(require('../extension/own-execution.js'));
  function shift(row,days,id){
    const copy=structuredClone(row),offset=days*86400000;
    copy.contractId=id+'-1234-1234-1234-123456789abc';
    if('filledAt' in copy)copy.filledAt-=offset;
    else copy.settledAt-=offset;
    for(const k of ['start','end'])copy.marketWindow[k]=new Date(Date.parse(row.marketWindow[k])-offset).toISOString();
    return copy;
  }
  function scan(rows,end){
    partial.corrupt=r=>{
      const cursor=partial.events.at(-1),row=rows[cursor],last=cursor===rows.length-1;
      r.historicalFills=row.filledAt?[row]:[];
      r.historicalPayouts=row.settledAt?[row]:[];
      r.historyPage={pagination:last?end:'advanced',nextCursor:last?null:cursor+1,
        unverified:0,reachedCutoff:(row.filledAt??row.settledAt)<partial.now-14*86400000};
    };
    return partial.api.run();
  }
  const older=[payout,buy].map(r=>shift(r,6,'ae678910'));
  const oldest=[payout,buy].map(r=>shift(r,7,'be678910'));
  const boundary=shift(buy,5,'ce678910');
  const all=[payout,buy,boundary,...older,...oldest];
  assert.equal((await scan(all,'exhausted')).latest.settled,3);
  const prior=await scan(all.slice(0,-2),'exhausted');
  assert.equal(prior.latest.omitted,1);assert.equal(prior.latest.settled,2);
  const partialMissing=await scan([buy,boundary],'incomplete');
  assert.equal(partialMissing.status,'history_partial');
  assert.equal(partialMissing.omitted,1);
  assert.equal(partialMissing.pairedPayouts,0);
  assert.equal(partialMissing.latest.omitted,2);
  assert.equal(partialMissing.latest.settled,1);
  assert.equal(partial.memory.verifiedPredictActivity.activity.payouts.length,3);
  const partialRestored=await scan([payout,buy,boundary],'incomplete');
  assert.equal(partialRestored.status,'history_range_read');
  assert.equal(partialRestored.losses,1);
  assert.equal(partialRestored.latest.omitted,1);
  assert.equal(partialRestored.latest.settled,2);
  assert.equal(partialRestored.latest.evRate,0);
  assert.equal(partialRestored.latest.complete,false);
  // The newest 100 are ordered by settlement, not the quarter when we bought.
  // A late payout may be covered even when its original buy is out of range.
  const q=900000,day=86400000;
  function contract(i){
    const start=f.now-i*16*q,contractId=String(i).padStart(8,'0')+'-1234-1234-1234-123456789abc';
    const marketWindow={start:new Date(start).toISOString(),end:new Date(start+q).toISOString()};
    return [{...payout,marketWindow,contractId,settledAt:start+q+60000},
      {...buy,marketWindow,contractId,filledAt:start+300000}];
  }
  const losses=Array.from({length:100},(_,i)=>contract(i+1)).flat();
  const [late,earlyBuy]=contract(103);
  Object.assign(late,{settledAt:f.now-13*day+10000,payoutCents:100,settlementPriceCents:100});
  delete late.reportedGrossCents;
  const ordered=rows=>rows.sort((a,b)=>(b.settledAt??b.filledAt)-(a.settledAt??a.filledAt));
  delete partial.memory.verifiedPredictActivity;
  const priorLate=await scan(ordered([...losses,late,earlyBuy]),'exhausted');
  assert.equal(priorLate.latest.wins,1);
  const refreshed=[...losses,contract(101)[1],contract(102)[1]];
  const noLate=await scan(ordered(refreshed),'incomplete');
  assert.equal(noLate.latest.wins,0);
  assert.equal(noLate.latest.losses,100);
  assert.equal(noLate.latest.evRate,0);
  assert.equal(noLate.latest.omitted,1);
  assert.equal(noLate.latest.complete,false);
  assert.equal((await partial.api.read()).latest.wins,0);
  // Reappearance on a fresh, covered scan can use a retained, verified buy.
  const lateAgain=await scan(ordered([...refreshed,late]),'incomplete');
  assert.equal(lateAgain.latest.wins,1);
  assert.equal(lateAgain.latest.losses,99);
  assert.equal(lateAgain.latest.evRate,.01);
  assert.equal(lateAgain.latest.omitted,0);
  // Preserve broker evidence, but a later exhaustive pass must not renew an
  // omitted record's membership in either report, even after a worker restart.
  f.corrupt=r=>{
    r.historicalFills=[];r.historicalPayouts=[];
    r.historyPage={pagination:'exhausted',nextCursor:null,reachedCutoff:false,unverified:0};
  };
  const empty=await f.api.run();
  assert.equal(empty.latest.settled,0);
  assert.equal(empty.pairedPayouts,0);
  assert.equal(empty.latest.complete,false);
  assert.equal(empty.status,'history_partial');
  assert.equal(empty.latest.omitted,1);
  const saved=structuredClone(f.memory.verifiedPredictActivity);
  assert.equal(saved.activity.fills.length,1);assert.equal(saved.activity.payouts.length,1);
  reopened.memory.appOwnedEntryEnrollment=marker;
  reopened.memory.verifiedPredictActivity=saved;
  assert.equal((await reopened.api.read()).latest.settled,0);
  f.corrupt=r=>{
    const newer=r.historyPage.nextCursor===1;
    r.historicalFills=[];r.historicalPayouts=newer?[payout]:[];
    if(!newer)r.historyPage={pagination:'exhausted',nextCursor:null,reachedCutoff:false,unverified:1};
  };
  assert.equal((await f.api.run()).latest.settled,0);
  f.corrupt=r=>{
    const newer=r.historyPage.nextCursor===1;
    r.historicalFills=newer?[]:[buy];r.historicalPayouts=newer?[payout]:[];
    if(!newer)r.historyPage={pagination:'exhausted',nextCursor:null,reachedCutoff:false,unverified:0};
  };
  const restored=await f.api.run();
  assert.equal(restored.latest.settled,1);assert.equal(restored.latest.evRate,0);
  assert.equal(restored.latest.complete,true);assert.equal(restored.losses,1);
  assert.equal(f.memory.appOwnedEntryJournal,undefined);
});
test('background refresh waits for the pair and gives receipt checks priority, then throttles',async()=>{
  const f=fixture();
  await f.api.tick({status:'no_known_receipts'});
  assert.equal(f.events.length,0);
  f.memory.collectorReadyCommandId=8;
  await f.api.tick({status:'submission_pending'});
  assert.equal(f.events.length,0);
  await f.api.tick({status:'no_known_receipts'});
  await f.api.tick({status:'history_checked'});
  assert.deepEqual(f.events,[0,1]);
});
test('account report renders payout rate, filled sales, zero and loss separately',async()=>{
  const src=fs.readFileSync(require.resolve('../extension/popup.js'),'utf8');
  for(const page of ['popup','sidepanel']){
    const html=fs.readFileSync(require.resolve('../extension/'+page+'.html'),'utf8');
    assert.ok(html.includes('id="readPredictActivity"'));
    const values={},calls=[],button={};
    const result={status:'history_partial',checkedAt:Date.now(),actualRate:0,buys:3,sells:1,
      pairedSells:1,pairedPayouts:1,wins:0,losses:1,netCents:-9,pending:1,ambiguous:1,unverified:2};
    const read=vm.runInNewContext(src.slice(src.indexOf('let accountReading='),src.indexOf('async function checkPredictHistory()'))+
      '\nreadAccountHistory',{byId:()=>button,setText:(id,value)=>{values[id]=value;},
        chrome:{runtime:{sendMessage:async msg=>{calls.push(msg.type);return result;}}}});
    await read();await read(true);
    assert.deepEqual(calls,['PREDICT_ACTIVITY_STATUS','PREDICT_ACTIVITY_READ']);
    assert.equal(button.disabled,false);assert.equal(values.accountRate,'0%');
    assert.equal(values.accountNet,'−$0.09');assert.match(values.accountTrades,/3 buys · 1 filled sells/);
    assert.match(values.accountCoverage,/1 ambiguous/);assert.match(values.accountCoverage,/2 unverified/);
    result.status='history_unverified';await read(true);
    assert.match(values.accountReadStatus,/could not be verified/);
    assert.equal(values.accountNet,'−$0.09');
  }
});

test('a cursor invalidation restarts once without merging the abandoned pass',async()=>{
  const f=fixture();
  f.corrupt=r=>{
    if(f.events.length===2){
      r.historicalFills=[];
      r.historyPage={pagination:'changed',nextCursor:null,unverified:0,reachedCutoff:false};
    }
  };
  const out=await f.api.run();
  assert.deepEqual(f.events,[0,1,0,1]);
  assert.equal(out.status,'history_range_read');
  assert.equal(out.buys,2);
});
test('persistent cursor churn cannot certify history or loop indefinitely',async()=>{
  const f=fixture();
  f.corrupt=r=>{
    if(f.events.length%2===0){
      r.historicalFills=[];
      r.historyPage={pagination:'changed',nextCursor:null,unverified:0,reachedCutoff:false};
    }
  };
  const out=await f.api.run();
  assert.deepEqual(f.events,[0,1,0,1]);
  assert.equal(out.status,'history_partial');
  assert.equal(out.buys,1);
});

test('a single pass crosses 14 days and keeps older records through the 100th result quarter',async()=>{
  const f=fixture(),boundary=f.now-16*86400000;
  f.api.engine({
    mergePredictActivity:(_,input)=>({...marker,fills:input.historicalFills}),
    predictActivitySummary:a=>({buys:a.fills.length}),
    predictActivityReport:a=>({recent:{buys:a.fills.length},latest:{
      settled:a.fills.length>=200?100:99,oldestStart:boundary,ambiguous:0,conflicts:0}})
  });
  f.corrupt=r=>{
    const n=f.events.length;
    r.historicalFills=[{filledAt:n===1?f.now:boundary+(201-n)*1000}];
    r.historyPage={pagination:'rendered',nextCursor:n,unverified:0,reachedCutoff:n>1};
  };
  await f.api.run();
  const saved=f.memory.verifiedPredictActivity;
  assert.equal(saved.activity.fills.length,202);
  assert.equal(saved.reachedCutoff,true);
  assert.equal(saved.exhausted,false);
  assert.equal(saved.latestCovered,true);
});
test('a bounded pass resumes at the next card and rechecks the same owner',async()=>{
  for(const change of [false,true]){
    const f=fixture();
    f.corrupt=r=>{
      const cursor=f.events.at(-1),last=cursor===513;
      r.historicalFills[0].filledAt=f.now-cursor;
      r.historicalFills[0].marketWindow={start:new Date(Math.floor((f.now-cursor)/900000)*900000).toISOString()};
      r.historyPage={pagination:last?'exhausted':'rendered',nextCursor:last?null:cursor+1,unverified:0,reachedCutoff:false};
    };
    assert.equal((await f.api.run()).status,'history_partial');
    assert.equal(f.events.length,512);
    if(change)f.memory.collectorCommandId++;
    const out=await f.api.run();
    if(change){
      assert.notEqual(out.status,'history_range_read');
      assert.equal(f.events.length,512);
    }else{
      assert.deepEqual(f.events.slice(512),[512,513]);
      assert.equal(out.buys,514);
      assert.equal(f.memory.verifiedPredictActivity.exhausted,true);
    }
  }
});
function historyWorker(session,previous){
  const f=fixture(session);
  if(previous){
    f.now=previous.now+120000;
    f.memory.verifiedPredictActivity=structuredClone(previous.memory.verifiedPredictActivity);
  }
  f.api.engine(require('../extension/own-execution.js'));
  f.interrupt=()=>{f.now+=1150;};
  f.corrupt=r=>{
    const cursor=f.events.at(-1),n=Math.floor(cursor/2),last=cursor===69;
    const from=Date.parse('2026-12-19T23:00:00Z')-n*86400000;
    const market={sourceUrl:'https://robinhood.com/events/synthetic-'+n,side:'YES',targetCents:1234510,quantity:1,
      marketWindow:{start:new Date(from).toISOString(),end:new Date(from+900000).toISOString()}};
    r.historicalFills=cursor%2?[{...market,action:'BUY',brokerOrderId:null,filledAt:from+60000,filledQuantity:1,
      limitCents:40,priceCents:39,feeCents:2,debitCents:41,creditCents:null,status:'FILLED',netPayoutCents:null}]:[];
    r.historicalPayouts=cursor%2?[]:[{...market,settledAt:from+905000,settlementPriceCents:100,payoutCents:100}];
    r.historyPage={pagination:last?'exhausted':'rendered',nextCursor:last?null:cursor+1,unverified:0,
      reachedCutoff:from+(cursor%2?60000:905000)<f.now-14*86400000};
  };
  return f;
}
test('worker suspensions resume the same dedicated scan from nine to 35 verified pairs',async()=>{
  const session={};
  let f=historyWorker(session);
  assert.equal((await f.api.run()).latest.settled,9);
  for(const cursor of [18,36,54]){
    assert.doesNotMatch(JSON.stringify(session),/sourceUrl|filledAt|payoutCents/);
    f=historyWorker(session,f);
    const out=await f.api.run();
    assert.equal(f.events[0],cursor);
    if(cursor===36)assert.equal(out.status,'history_partial');
    if(cursor===54){
      assert.equal(out.latest.settled,35);
      assert.equal(out.latest.actualRate,1);
      assert.equal(out.latest.evRate,.5);
      assert.equal(out.pairedPayouts,13);
      assert.equal(out.latest.complete,true);
      assert.equal(out.latest.omitted,0);
    }
  }
  const fresh=historyWorker(session,f);
  const partial=await fresh.api.run();
  assert.equal(fresh.events[0],0);
  assert.equal(partial.latest.settled,35);
  assert.equal(partial.latest.complete,false);
});
test('a stalled tail retries the same index once on the next guarded read',async()=>{
  const session={},f=historyWorker(session);
  const normal=f.corrupt;
  f.corrupt=r=>{
    normal(r);
    if(f.events.length===1)r.historyPage.pagination='waiting';
    else {
      r.historicalFills=[];
      r.historyPage={pagination:'incomplete',retryCursor:true,nextCursor:null,unverified:0,reachedCutoff:false};
    }
  };
  const stalled=await f.api.run();
  assert.equal(stalled.latest.unmatchedPayouts,1);
  const next=historyWorker(session,f);
  const out=await next.api.run();
  assert.equal(next.events[0],1);
  assert.equal(out.latest.settled,9);
  assert.equal(out.latest.ambiguous,0);
});
test('unreadable cards cannot erase previously accepted pairs or certify the refresh',async()=>{
  const session={},first=historyWorker(session);
  await first.api.run();
  const next=historyWorker({},first);
  next.corrupt=r=>{
    r.historicalFills=[];
    r.historicalPayouts=[];
    r.historyPage={pagination:'exhausted',nextCursor:null,unverified:1,reachedCutoff:false};
  };
  const out=await next.api.run();
  assert.equal(out.latest.settled,9);
  assert.equal(out.latest.complete,false);
  assert.equal(out.latest.unverified,1);
  assert.equal(out.status,'history_partial');
});
test('a new document cannot inherit the previous scan or lose its verified rows',async()=>{
  const session={},first=historyWorker(session);
  await first.api.run();
  const next=historyWorker(session,first);
  next.document='changed';
  assert.equal((await next.api.run()).status,'history_unverified');
  assert.equal((await next.api.read()).latest.settled,9);
  const fresh=historyWorker(session,next);
  await fresh.api.run();
  assert.equal(fresh.events[0],0);
});
test('a damaged or expired checkpoint cannot skip to an older card',async()=>{
  for(const change of ['expired','revision','invalid index']){
    const session={},f=historyWorker(session);
    await f.api.run();
    const next=historyWorker(session,f);
    if(change==='expired')next.now+=20*60000;
    else if(change==='revision')next.memory.verifiedPredictActivity.checkedAt--;
    else session.activityContinuation.fills[0]=9999;
    assert.equal((await next.api.run()).latest.settled,9);
    assert.equal(next.events[0],0);
  }
});
test('a delayed page keeps the last verified fill, and a cutoff claim needs dated evidence',async()=>{
  const f=fixture();
  f.corrupt=r=>{
    if(r.historyPage.nextCursor===1)r.historyPage.pagination='waiting';
  };
  assert.equal((await f.api.run()).buys,2);
  const fake=fixture();
  fake.corrupt=r=>{r.historyPage.reachedCutoff=true;};
  assert.equal((await fake.api.run()).status,'history_unverified');
  assert.equal(fake.memory.verifiedPredictActivity,undefined);
});
