const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const Market=require('../extension/market.js');
const PublicRecords=require('../extension/public-records.js');
const AutoPolicy=require('../extension/auto-policy.js');
const Proposals=require('../extension/proposals.js');
const OrderSizing=require('../extension/order-sizing.js');

const NOW=Date.parse('2026-11-16T01:01:00Z');
const SOURCE='https://robinhood.com/events/synthetic-retention';
const TITLE='BTC 15 min · 8:00–8:15 PM EST';
const CONDITION="If the simple average of the sixty seconds of CF Benchmarks' BRTI before 8:15 PM EST on Nov 15, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 8:00 PM EST on November 15, 2026, then the market resolves to Yes.";
const TERMS=Market.parseAbout('Will the price of Bitcoin be at or above the $100.00 target price? '+CONDITION,TITLE,null);
const ROUND=Market.roundKey(TERMS.window,TERMS.threshold,SOURCE);
const iso=at=>new Date(at).toISOString();
const ORDER = 'synthetic-order-1';
const clone = value => JSON.parse(JSON.stringify(value));
const manualMessages = f => f.forwarded.filter(message=>['PREPARE','PREPARE_CANCEL','COMMIT'].includes(message.event));

function replyFixture({documentId='document-a',roundKey=ROUND,order={kind:'IDLE'},items=[],ordersState='known',position={state:'none'}}={}) {
  return {status:{kind:'OFF'},order,snapshot:{observedAt:new Date(NOW).toISOString(),
    binding:{tabId:1,documentId,roundKey,sourceUrl:SOURCE},
    orders:{state:ordersState,items,submissionPendingQuantity:0,pendingEntryQuantity:0,
      filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0},position}};
}

function qualifyingManualInputs(){
  const at=iso(NOW),sourceAt=iso(NOW-100);
  const quoteEvidence={kind:'companion-public-book',sourceUrl:SOURCE,roundKey:ROUND,
    eventId:'11111111-1111-4111-8111-111111111111',instrumentId:'22222222-2222-4222-8222-222222222222',
    symbol:'KXBTC15M-26NOV152015-15',sourceUpdatedAt:sourceAt,receivedAt:at,validatedAt:at,identityVerifiedAt:at,
    metadataReceivedAt:at,quoteState:'active'};
  const observation=PublicRecords.sanitizeObservation({sourceUrl:SOURCE,title:TITLE,terms:TERMS,window:TERMS.window,observedAt:at,
    sourceHealth:{sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:sourceAt},
    pairs:[['YES',14,16],['NO',83,85]].map(([side,bid,ask])=>({side,bid,ask,threshold:'100.00',condition:'or above',
      observedAt:sourceAt,thresholdProvenance:'About',provenance:'companion-public-book',quoteEvidence}))});
  observation.acquisition={generation:'fixture',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'};
  const contractFingerprint=PublicRecords.contractFingerprint(observation);
  const spot={price:'$101.00',observedAt:at,lastReadAt:at,lastSourceUpdateAt:sourceAt,sourceStatus:'fresh'};
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',probabilityYes:.85,strength:9,
    inputObservation:{...observation,spotContext:spot},inputAsOf:at,expiresAt:iso(NOW+5000),roundKey:ROUND,
    contractFingerprint,inputFingerprint:PublicRecords.marketFingerprint(observation,spot)};
  const limits={minRating:7},orderSizing=OrderSizing.normalize();
  const state={observation,spot,orderSizing,collectorCommandId:1,collectorReadyCommandId:1,jevRunning:true,safetyState:'healthy',
    workflowPreferences:{limits},
    observationBinding:{eventTabId:1,collectorCommandId:1,roundKey:ROUND,sourceUrl:SOURCE,contractFingerprint}};
  const [entry]=AutoPolicy.buildScenarios({forecast,observation,spot,orderSizing,running:true,position:{state:'none'},entryMode:'manual',
    executionBook:{scope:'app-owned-entry'}},NOW).sides.YES;
  assert.equal(entry.publicInputsReady,true);
  assert.ok(entry.strength>=limits.minRating);
  const proposal={...entry,tabId:1,collectorCommandId:1,validFrom:Date.parse(entry.inputAsOf),validUntil:Date.parse(entry.expiresAt)};
  return {state,proposal,provider:{running:true,safety:{ready:true},lastForecast:forecast},limits};
}

function harness(t,{manualEntry=false}={}) {
  let listener,sequence=0,reply=replyFixture(),transport=null,entryReads=0;
  const writes=[],requests=[],forwarded=[];
  const inputs=manualEntry?qualifyingManualInputs():null;
  const state={eventTabId:1,enabled:true,observation:{roundKey:ROUND},...inputs?.state};
  class ClockDate extends Date {constructor(...args){super(...(args.length?args:[NOW]));}static now(){return NOW;}}
  const chrome={
    runtime:{id:'owned',getURL:path=>'chrome-extension://owned/'+path,onMessage:{addListener(value){listener=value;}}},
    storage:{local:{async get(keys){return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,state[key]]));},
      async set(value){writes.push(clone(value));},async remove(value){writes.push({remove:value});}}},
    tabs:{async get(id){assert.equal(id,1);return {url:SOURCE};},
      async sendMessage(id,message){assert.equal(id,1);forwarded.push(clone(message));return transport?transport(message,clone(reply)):clone(reply);}},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{
    chrome,Date:ClockDate,setTimeout,clearTimeout,
    ...(inputs?{PublicRecords,AutoPolicy,Proposals,OrderSizing,WorkflowSession:{create:()=>({
      status:()=>({state:'running',mode:'manual',limits:inputs.limits}),
      refresh(){},check(){},reserve(){},releaseReview(){},observePrivate(){},
    })}}:{}),
    AbortSignal,fetch:async(url,options)=>{
      requests.push([url,options]);assert.equal(options.method,undefined);assert.equal(options.body,undefined);
      if(inputs&&url==='http://127.0.0.1:8765/provider/status')return new Response(JSON.stringify(inputs.provider));
      assert.equal(url,'http://127.0.0.1:8765/entry');
      return new Response(JSON.stringify({roundKey:state.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:new Date(NOW).toISOString()}));},
  });
  t.after(()=>{
    assert.equal(writes.length,1);assert.deepEqual(Object.keys(writes[0]),['researchEntryAuthority']);
    const value=writes[0].researchEntryAuthority;assert.deepEqual(Object.keys(value).sort(),['blocked','epoch','instance']);
    assert.equal(typeof value.instance,'string');assert.ok(value.instance.length>0);assert.equal(value.epoch,0);assert.equal(value.blocked,false);
    assert.doesNotMatch(JSON.stringify(writes),/synthetic-order|document-|position|orders|review|holdings/);
    assert.equal(requests.filter(([url])=>url==='http://127.0.0.1:8765/entry').length,entryReads);
    for(const [url,options]of requests){
      assert.ok(url==='http://127.0.0.1:8765/entry'||inputs&&url==='http://127.0.0.1:8765/provider/status',
        'retention may only read entry authority and current Manual analysis evidence');
      assert.equal(options.method,undefined);assert.equal(options.body,undefined);
    }
  });
  const api={forwarded,setReply(value){reply=value;},setTransport(value){transport=value;},setRound(roundKey){state.observation={roundKey};},
    invoke(event,extra={}) {return new Promise(resolve=>{
      const message={type:'privateTicket',event,commandId:++sequence,expiresAt:NOW+8000,...extra};
      if(!listener(message,{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve))resolve({rejected:true});
    });}};
  api.entryLimit=inputs?.proposal.limits.recommendedCents;
  api.prepareEntry=async()=>{
    const proposal=inputs.proposal;
    Object.assign(reply.order.review,{verified:true,proposalId:proposal.id,limitCents:api.entryLimit,feesCents:2});
    entryReads++;
    const view=await new Promise(resolve=>listener({type:'RESEARCH_ENTRY_STATUS',roundKey:state.observation.roundKey},{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));
    const prepared=await api.invoke('PREPARE',{proposal:{...proposal,entryAuthority:view.authority}});
    assert.equal(prepared.order.kind,'REVIEW_READY',prepared.order.reason);
    return prepared;
  };
  return api;
}

async function replaceUnresolvedDocument(f,{kind='PENDING',result={id:ORDER,status:'PENDING'}}={}) {
  f.setReply(replyFixture({order:{kind,result}}));
  assert.equal((await f.invoke('READ')).order.kind,kind);
  f.setReply(replyFixture({documentId:'document-b'}));
  const replaced=await f.invoke('READ');
  assert.equal(replaced.order.kind,'UNKNOWN');
  assert.equal(replaced.order.reason,'previous_document_submission_unresolved');
  return replaced;
}

test('pending and unknown submissions survive document replacement and repeated empty READs without replay',async t=>{
  for(const kind of ['SUBMITTING','UNKNOWN','PENDING','PARTIALLY_FILLED']) {
    const f=harness(t);
    const first=await replaceUnresolvedDocument(f,{kind});
    assert.equal(first.order.result.id,ORDER);
    for(let index=0;index<3;index++) {
      const read=await f.invoke('READ');
      assert.equal(read.order.kind,'UNKNOWN');
      assert.equal(read.order.result.id,ORDER);
      assert.equal(read.order.reason,'previous_document_submission_unresolved');
    }
    const before=manualMessages(f).length;
    for(const event of ['PREPARE','COMMIT','PREPARE_CANCEL']) {
      const blocked=await f.invoke(event,{reviewId:'synthetic-review'});
      assert.equal(blocked.order.kind,'UNKNOWN');
      assert.equal(blocked.status.reason,'previous_document_submission_unresolved');
    }
    assert.equal(manualMessages(f).length,before,'unresolved actions must be blocked before reaching the content script');
    assert.ok(f.forwarded.every(message=>['READ','CANCEL'].includes(message.event)));
  }
});

test('only a known terminal receipt for the same order releases a retained submission block',async t=>{
  for(const terminal of ['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']) {
    const f=harness(t,{manualEntry:true});await replaceUnresolvedDocument(f);
    for(const evidence of [
      {items:[{id:'different-synthetic-order',status:terminal}]},
      {items:[{id:ORDER,status:'PENDING'}]},
      {items:[{id:ORDER,status:terminal}],ordersState:'unknown'},
    ]) {
      f.setReply(replyFixture({documentId:'document-b',...evidence}));
      assert.equal((await f.invoke('READ')).order.kind,evidence.items[0].status==='PENDING'?'PENDING':'UNKNOWN');
      const before=manualMessages(f).length;
      assert.equal((await f.invoke('COMMIT',{reviewId:'synthetic-review'})).order.reason,'previous_document_submission_unresolved');
      assert.equal(manualMessages(f).length,before);
    }
    const receipt={id:ORDER,status:terminal,quantity:1};
    f.setReply(replyFixture({documentId:'document-b',items:[receipt]}));
    const resolved=await f.invoke('READ');
    assert.equal(resolved.order.kind,terminal);assert.equal(resolved.order.reason,null);
    assert.deepEqual(clone(resolved.order.result),receipt);
    const before=manualMessages(f).length;
    f.setReply(replyFixture({documentId:'document-b',order:{kind:'REVIEW_READY',review:{id:'new-synthetic-review',action:'BUY',side:'YES',quantity:1,limitCents:42}}}));
    await f.prepareEntry();await f.invoke('COMMIT',{reviewId:'new-synthetic-review'});
    assert.deepEqual(manualMessages(f).slice(before).map(message=>message.event),['PREPARE','COMMIT']);
  }
});

test('a submission with no established order ID remains unknown even if the replacement page lists a terminal order',async t=>{
  const f=harness(t);await replaceUnresolvedDocument(f,{kind:'UNKNOWN',result:null});
  f.setReply(replyFixture({documentId:'document-b',items:[{id:ORDER,status:'FILLED'}]}));
  for(let index=0;index<3;index++) {
    const read=await f.invoke('READ');
    assert.equal(read.order.kind,'UNKNOWN');assert.equal(read.order.reason,'previous_document_submission_unresolved');
  }
  const before=manualMessages(f).length;
  await f.invoke('PREPARE');await f.invoke('COMMIT',{reviewId:'synthetic-review'});
  assert.equal(manualMessages(f).length,before,'an unrelated receipt cannot establish an unknown order identity');
});

test('moving to a new round preserves a minimal unresolved previous-round summary through repeated reads',async t=>{
  const f=harness(t);await replaceUnresolvedDocument(f);
  f.setRound('synthetic-next-round');
  f.setReply(replyFixture({roundKey:'synthetic-next-round',documentId:'document-c'}));
  for(let index=0;index<3;index++) {
    const next=await f.invoke('READ');
    assert.deepEqual(clone(next.snapshot.previousRounds),[{roundKey:ROUND,status:'unresolved',orderKind:'UNKNOWN'}]);
    assert.equal(JSON.stringify(next.snapshot.previousRounds).includes(ORDER),false,'summary must not expose order details');
  }
  f.setRound(ROUND);
  f.setReply(replyFixture({documentId:'document-d',items:[{id:ORDER,status:'CANCELED'}]}));
  assert.equal((await f.invoke('READ')).order.kind,'CANCELED');
  f.setRound('synthetic-next-round');
  f.setReply(replyFixture({roundKey:'synthetic-next-round',documentId:'document-c'}));
  assert.deepEqual(clone((await f.invoke('READ')).snapshot.previousRounds),[],'known terminal orders no longer appear unresolved');
});

test('a held previous-round position remains summarized after its entry order is terminal',async t=>{
  const f=harness(t);
  f.setReply(replyFixture({order:{kind:'FILLED',result:{id:ORDER,status:'FILLED'}},
    position:{state:'held',side:'YES',quantity:2,syntheticPrivateValue:'fixture-private-position'}}));
  await f.invoke('READ');
  f.setRound('synthetic-next-round');
  f.setReply(replyFixture({roundKey:'synthetic-next-round',documentId:'document-b'}));
  const next=await f.invoke('READ');
  assert.deepEqual(clone(next.snapshot.previousRounds),[{roundKey:ROUND,status:'unresolved',orderKind:'FILLED'}]);
  assert.doesNotMatch(JSON.stringify(next.snapshot.previousRounds),/fixture-private-position|quantity|side/);
  assert.doesNotMatch(JSON.stringify(f.forwarded),/fixture-private-position/);
});

test('eleven unresolved private records cannot silently evict an old unknown order at the retention bound',async t=>{
  const f=harness(t);
  for(let index=0;index<12;index++){
    const key='unresolved-'+index;f.setRound(key);f.setReply(replyFixture({roundKey:key,order:{kind:'UNKNOWN',result:{id:'private-'+index}}}));
    const read=await f.invoke('READ');
    if(index>0)assert.ok(read.snapshot.previousRounds.some(item=>item.roundKey==='unresolved-0'));
    if(index===11)assert.ok(read.snapshot.previousRounds.some(item=>item.status==='capacity_blocked'));
  }
  f.setRound('new-flat');f.setReply(replyFixture({roundKey:'new-flat'}));const read=await f.invoke('READ');
  assert.ok(read.snapshot.previousRounds.some(item=>item.roundKey==='unresolved-0'));
  assert.ok(read.snapshot.previousRounds.some(item=>item.roundKey==='unresolved-11'),'the first overflow evidence is retained in RAM');
  const before=manualMessages(f).length;
  for(const event of ['PREPARE','COMMIT','PREPARE_CANCEL'])assert.equal((await f.invoke(event)).order.reason,'private_history_capacity');
  assert.equal(manualMessages(f).length,before);assert.doesNotMatch(JSON.stringify(read.snapshot.previousRounds),/private-\d/);
});

test('the retention bound prunes only known-flat terminal records and keeps unknown positions and pending quantities',async t=>{
  const f=harness(t);
  f.setReply(replyFixture({position:{state:'unknown'}}));await f.invoke('READ');
  for(let index=0;index<20;index++){
    const key='flat-'+index;f.setRound(key);f.setReply(replyFixture({roundKey:key}));const read=await f.invoke('READ');
    assert.ok(read.snapshot.previousRounds.some(item=>item.roundKey===ROUND));
    assert.ok(!read.snapshot.previousRounds.some(item=>item.status==='capacity_blocked'),'known-flat slots can make room without discarding the unknown position');
  }
});

test('a lost COMMIT response retains its reserved review across page replacement until one matching new order is known terminal',async t=>{
  const f=harness(t,{manualEntry:true}),review={id:'synthetic-review',action:'BUY',side:'YES',quantity:1,limitCents:f.entryLimit};
  const matching={side:'YES',action:'BUY',quantity:1,limitCents:f.entryLimit,status:'FILLED'};
  const baseline={...matching,id:'synthetic-preexisting-order'};
  f.setReply(replyFixture({order:{kind:'REVIEW_READY',review},items:[baseline]}));
  assert.equal((await f.prepareEntry()).order.review.id,review.id);
  f.setTransport((message,value)=>{
    if(message.event==='COMMIT')throw Error('synthetic document replaced before response');
    return value;
  });
  const lost=await f.invoke('COMMIT',{reviewId:review.id});
  assert.equal(lost.order.kind,'UNKNOWN');assert.equal(lost.order.review.id,review.id);
  f.setReply(replyFixture({documentId:'document-b'}));
  for(let index=0;index<3;index++)assert.equal((await f.invoke('READ')).order.kind,'UNKNOWN');
  for(const items of [
    [baseline],
    [{...matching,id:ORDER,side:'NO'}],
    [{...matching,id:ORDER,quantity:2}],
    [{...matching,id:ORDER,limitCents:f.entryLimit+1}],
    [{...matching,id:ORDER},{...matching,id:'synthetic-ambiguous-order'}],
  ]) {
    f.setReply(replyFixture({documentId:'document-b',items}));
    assert.equal((await f.invoke('READ')).order.kind,'UNKNOWN');
    const before=manualMessages(f).length;
    assert.equal((await f.invoke('PREPARE')).order.kind,'UNKNOWN');
    assert.equal((await f.invoke('COMMIT',{reviewId:review.id})).order.kind,'UNKNOWN');
    assert.equal(manualMessages(f).length,before);
  }
  f.setReply(replyFixture({documentId:'document-b',items:[{...matching,id:ORDER,status:'PENDING'}]}));
  const pending=await f.invoke('READ');assert.equal(pending.order.kind,'PENDING');assert.equal(pending.order.result.id,ORDER);
  f.setReply(replyFixture({documentId:'document-b',items:[{...matching,id:'synthetic-unrelated-final'}]}));
  assert.equal((await f.invoke('READ')).order.kind,'UNKNOWN','once identified, only that order can resolve the submission');
  f.setReply(replyFixture({documentId:'document-b',items:[{...matching,id:ORDER}]}));
  assert.equal((await f.invoke('READ')).order.kind,'FILLED');
  const before=manualMessages(f).length;
  f.setReply(replyFixture({documentId:'document-b',order:{kind:'REVIEW_READY',review:{...review,id:'next-synthetic-review'}}}));
  await f.prepareEntry();
  assert.equal(manualMessages(f).length,before+1);
  assert.equal(f.forwarded.filter(message=>message.event==='COMMIT').length,1,'a lost submit must never be retried');
});

test('simultaneous COMMIT requests reserve one review and forward only one submission',async t=>{
  const f=harness(t,{manualEntry:true}),reviewId='synthetic-review';let rejectCommit;
  const pending=new Promise((_,reject)=>{rejectCommit=reject;});
  f.setReply(replyFixture({order:{kind:'REVIEW_READY',review:{id:reviewId,action:'BUY',side:'YES',quantity:1,limitCents:42}}}));
  await f.prepareEntry();
  f.setTransport((message,value)=>message.event==='COMMIT'?pending:value);
  const first=f.invoke('COMMIT',{reviewId}),second=f.invoke('COMMIT',{reviewId});
  const blocked=await second;
  assert.deepEqual(clone(blocked.order),{kind:'PAUSED',reason:'review_not_current',noClickConfirmed:true});
  assert.equal(f.forwarded.filter(message=>message.event==='COMMIT').length,1);
  rejectCommit(Error('synthetic lost response'));
  const lost=await first;
  assert.equal(lost.order.kind,'UNKNOWN');assert.equal(lost.order.review.id,reviewId);
  f.setReply(replyFixture({documentId:'document-b'}));
  assert.equal((await f.invoke('READ')).order.kind,'UNKNOWN');
  await f.invoke('COMMIT',{reviewId});
  assert.equal(f.forwarded.filter(message=>message.event==='COMMIT').length,1);
});

test('a delayed pre-submit READ cannot restore a review while its submission is reserved',async t=>{
  const f=harness(t,{manualEntry:true}),reviewId='synthetic-review';let releaseRead,rejectCommit;
  const delayedRead=new Promise(resolve=>{releaseRead=resolve;}),pendingCommit=new Promise((_,reject)=>{rejectCommit=reject;});
  const prepared=replyFixture({order:{kind:'REVIEW_READY',review:{id:reviewId,action:'BUY',side:'YES',quantity:1,limitCents:42}}});
  f.setReply(prepared);await f.prepareEntry();
  f.setTransport((message,value)=>message.event==='READ'?delayedRead:message.event==='COMMIT'?pendingCommit:value);
  const reading=f.invoke('READ');await new Promise(resolve=>setImmediate(resolve));
  const submitting=f.invoke('COMMIT',{reviewId});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.forwarded.filter(message=>message.event==='COMMIT').length,1);
  releaseRead(clone(prepared));const stale=await reading;
  assert.equal(stale.order.kind,'SUBMITTING','the late reply must return the active reservation instead of its obsolete review');
  assert.equal(stale.order.review.id,reviewId);
  assert.equal(stale.status.kind,'PAUSED');
  assert.equal(stale.status.reason,'native_order_pending');
  assert.equal(stale.snapshot,undefined);
  const duplicate=f.invoke('COMMIT',{reviewId});await new Promise(resolve=>setImmediate(resolve));
  const count=f.forwarded.filter(message=>message.event==='COMMIT').length;
  rejectCommit(Error('synthetic lost response'));await Promise.all([submitting,duplicate]);
  assert.equal(count,1,'a stale READ must not reinstate an already-consumed review');
});
