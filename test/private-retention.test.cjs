const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const NOW = Date.parse('2026-11-15T18:34:00Z');
const ROUND = 'synthetic-current-round';
const ORDER = 'synthetic-order-1';
const clone = value => JSON.parse(JSON.stringify(value));
const manualMessages = f => f.forwarded.filter(message=>['PREPARE','PREPARE_CANCEL','COMMIT'].includes(message.event));

function replyFixture({documentId='document-a',roundKey=ROUND,order={kind:'IDLE'},items=[],ordersState='known',position={state:'none'}}={}) {
  return {status:{kind:'OFF'},order,snapshot:{observedAt:new Date(NOW).toISOString(),
    binding:{tabId:1,documentId,roundKey,sourceUrl:'https://robinhood.com/events/synthetic-retention'},
    orders:{state:ordersState,items,submissionPendingQuantity:0,pendingEntryQuantity:0,
      filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0},position}};
}

function harness(t) {
  let listener,sequence=0,reply=replyFixture(),transport=null,entryReads=0;
  const writes=[],requests=[],forwarded=[];
  const state={eventTabId:1,enabled:true,observation:{roundKey:ROUND}};
  class ClockDate extends Date {constructor(...args){super(...(args.length?args:[NOW]));}static now(){return NOW;}}
  const chrome={
    runtime:{id:'owned',getURL:path=>'chrome-extension://owned/'+path,onMessage:{addListener(value){listener=value;}}},
    storage:{local:{async get(keys){return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,state[key]]));},
      async set(value){writes.push(clone(value));},async remove(value){writes.push({remove:value});}}},
    tabs:{async get(id){assert.equal(id,1);return {url:'https://robinhood.com/events/synthetic-retention'};},
      async sendMessage(id,message){assert.equal(id,1);forwarded.push(clone(message));return transport?transport(message,clone(reply)):clone(reply);}},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{
    chrome,Date:ClockDate,setTimeout,clearTimeout,
    AbortSignal,fetch:async(url,options)=>{
      requests.push([url,options]);assert.equal(url,'http://127.0.0.1:8765/entry');assert.equal(options.method,undefined);assert.equal(options.body,undefined);
      return new Response(JSON.stringify({roundKey:state.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:new Date(NOW).toISOString()}));},
  });
  t.after(()=>{
    assert.equal(writes.length,1);assert.deepEqual(Object.keys(writes[0]),['researchEntryAuthority']);
    const value=writes[0].researchEntryAuthority;assert.deepEqual(Object.keys(value).sort(),['blocked','epoch','instance']);
    assert.equal(typeof value.instance,'string');assert.ok(value.instance.length>0);assert.equal(value.epoch,0);assert.equal(value.blocked,false);
    assert.doesNotMatch(JSON.stringify(writes),/synthetic-order|document-|position|orders|review|holdings/);
    assert.equal(requests.length,entryReads,'private retention must not post or fetch account/provider data');
    for(const [url,options]of requests){assert.equal(url,'http://127.0.0.1:8765/entry');assert.equal(options.method,undefined);assert.equal(options.body,undefined);}
  });
  const api={forwarded,setReply(value){reply=value;},setTransport(value){transport=value;},setRound(roundKey){state.observation={roundKey};},
    invoke(event,extra={}) {return new Promise(resolve=>{
      const message={type:'privateTicket',event,commandId:++sequence,expiresAt:NOW+8000,...extra};
      if(!listener(message,{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve))resolve({rejected:true});
    });}};
  api.prepareEntry=async()=>{
    entryReads++;
    const view=await new Promise(resolve=>listener({type:'RESEARCH_ENTRY_STATUS',roundKey:state.observation.roundKey},{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));
    return api.invoke('PREPARE',{proposal:{action:'BUY',side:'YES',quantity:1,roundKey:state.observation.roundKey,limits:{recommendedCents:42},entryAuthority:view.authority}});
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
    const f=harness(t);await replaceUnresolvedDocument(f);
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
  const f=harness(t),review={id:'synthetic-review',action:'BUY',side:'YES',quantity:1,limitCents:42};
  const matching={side:'YES',action:'BUY',quantity:1,limitCents:42,status:'FILLED'};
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
    [{...matching,id:ORDER,limitCents:43}],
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
  const before=manualMessages(f).length;await f.invoke('PREPARE');assert.equal(manualMessages(f).length,before+1);
  assert.equal(f.forwarded.filter(message=>message.event==='COMMIT').length,1,'a lost submit must never be retried');
});

test('simultaneous COMMIT requests reserve one review and forward only one submission',async t=>{
  const f=harness(t),reviewId='synthetic-review';let rejectCommit;
  const pending=new Promise((_,reject)=>{rejectCommit=reject;});
  f.setReply(replyFixture({order:{kind:'REVIEW_READY',review:{id:reviewId,action:'BUY',side:'YES',quantity:1,limitCents:42}}}));
  await f.prepareEntry();
  f.setTransport((message,value)=>message.event==='COMMIT'?pending:value);
  const first=f.invoke('COMMIT',{reviewId}),second=f.invoke('COMMIT',{reviewId});
  const blocked=await second;
  assert.equal(blocked.order.kind,'SUBMITTING');assert.equal(blocked.order.review.id,reviewId);
  assert.equal(f.forwarded.filter(message=>message.event==='COMMIT').length,1);
  rejectCommit(Error('synthetic lost response'));assert.equal((await first).order.kind,'UNKNOWN');
  f.setReply(replyFixture({documentId:'document-b'}));
  assert.equal((await f.invoke('READ')).order.kind,'UNKNOWN');
  await f.invoke('COMMIT',{reviewId});
  assert.equal(f.forwarded.filter(message=>message.event==='COMMIT').length,1);
});

test('a delayed pre-submit READ cannot restore a review while its submission is reserved',async t=>{
  const f=harness(t),reviewId='synthetic-review';let releaseRead,rejectCommit;
  const delayedRead=new Promise(resolve=>{releaseRead=resolve;}),pendingCommit=new Promise((_,reject)=>{rejectCommit=reject;});
  const prepared=replyFixture({order:{kind:'REVIEW_READY',review:{id:reviewId,action:'BUY',side:'YES',quantity:1,limitCents:42}}});
  f.setReply(prepared);await f.prepareEntry();
  f.setTransport((message,value)=>message.event==='READ'?delayedRead:message.event==='COMMIT'?pendingCommit:value);
  const reading=f.invoke('READ');await new Promise(resolve=>setImmediate(resolve));
  const submitting=f.invoke('COMMIT',{reviewId});await new Promise(resolve=>setImmediate(resolve));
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
