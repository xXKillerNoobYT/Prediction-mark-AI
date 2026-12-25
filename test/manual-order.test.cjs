const test=require('node:test'),assert=require('node:assert/strict');
const {create}=require('../extension/order-controller.js');
const {fingerprint}=require('../extension/order-sizing.js');
const T=Date.parse('2026-11-14T23:34:00Z');
function rig(action='BUY'){
  let time=T,clicks=0,prepares=0,afterSubmit=null,onPrepare=null,book=null;
  const binding={tabId:1,documentId:'document-1',collectorCommandId:4,roundKey:'round',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'contract'};
  const account={binding,contractFingerprint:'contract',liveUsable:true,observedAt:new Date(T).toISOString(),quotes:{YES:{status:'fresh',bid:40,ask:42}},
    position:action==='CLOSE'?{state:'held',side:'YES',quantity:3,availableCloseQuantity:2}:{state:'none'},
    orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:action==='CLOSE'?1:0,filledCloseQuantity:0,items:[]}};
  const proposal={...binding,id:'synthetic-current-proposal',action,mode:action==='CLOSE'?'CLOSE':'BUY',side:'YES',quantity:action==='CLOSE'?2:1,eligible:true,
    expiresAt:new Date(T+30000).toISOString(),limits:{minimumCents:30,recommendedCents:40,maximumCents:50}};
  const review={verified:true,binding,action,side:'YES',quantity:proposal.quantity,limitCents:40,feesCents:2,timeInForce:'Good till date',expiration:'November 15, 2026 3:00 AM EST'};
  const adapter={readAccount:()=>account,readReview:()=>review,
    async prepare(p,tabId,check){prepares++;if(onPrepare)await onPrepare();return check()?review:{verified:false};},
    async prepareCancel(orderId,tabId,check){prepares++;return check()?review:{verified:false};},
    async submit(){clicks++;if(afterSubmit)return afterSubmit();return {clicked:true};},
    async submitOwned(review,tabId,permit,current){return current()?this.submit():{clicked:false};}};
  const controller=create({adapter,now:()=>time,readExecutionBook:()=>book});
  return {controller,account,proposal,review,clicks:()=>clicks,prepares:()=>prepares,setTime:v=>{time=v;},setBook:v=>{book=v;},
    onSubmit:f=>{afterSubmit=f;},onPrepare:f=>{onPrepare=f;}};
}
test('manual preparation never submits, explicit submit clicks once, and a lost receipt cannot replay',async()=>{
  const r=rig(),ready=await r.controller.prepare(r.proposal,1);
  assert.equal(ready.kind,'REVIEW_READY');assert.equal(ready.review.proposalId,r.proposal.id);assert.equal(r.clicks(),0);
  const results=await Promise.all([r.controller.submit(ready.review.id,1),r.controller.submit(ready.review.id,1)]);
  assert.equal(r.clicks(),1);assert.equal(results[0].kind,'UNKNOWN');
  await r.controller.prepare(r.proposal,1);await r.controller.submit(ready.review.id,1);
  assert.equal(r.prepares(),1);assert.equal(r.clicks(),1);
});
test('confirmed placed order remains pending until an explicit filled record arrives',async()=>{
  const r=rig(),ready=await r.controller.prepare(r.proposal,1);await r.controller.submit(ready.review.id,1);
  const item={id:'order-new',action:'BUY',side:'YES',roundKey:'round',quantity:1,limitCents:40,status:'PENDING',filledQuantity:0,remainingQuantity:1};
  r.account.orders.items=[item];r.account.orders.pendingEntryQuantity=1;
  assert.equal(r.controller.reconcile(1).kind,'PENDING');assert.equal(r.account.position.state,'none');
  item.status='FILLED';item.filledQuantity=1;item.remainingQuantity=0;r.account.orders.pendingEntryQuantity=0;r.account.orders.filledEntryQuantity=1;
  assert.equal(r.controller.reconcile(1).kind,'FILLED');
  const next=await r.controller.prepare(r.proposal,1);assert.equal(next.kind,'REVIEW_READY');assert.notEqual(next.review.id,ready.review.id);
});
test('ambiguous receipts and unrelated existing order IDs do not establish a fill',async()=>{
  const r=rig();r.account.orders.filledEntryQuantity=1;
  r.account.orders.items=[{id:'existing',action:'BUY',side:'YES',roundKey:'round',quantity:1,filledQuantity:1,limitCents:40,status:'FILLED'}];
  const ready=await r.controller.prepare(r.proposal,1);await r.controller.submit(ready.review.id,1);
  assert.equal(r.controller.reconcile(1).kind,'UNKNOWN');
  r.account.orders.items.push({id:'new1',action:'BUY',side:'YES',quantity:1,limitCents:40,status:'FILLED'},
    {id:'new2',action:'BUY',side:'YES',quantity:1,limitCents:40,status:'FILLED'});
  assert.equal(r.controller.reconcile(1).kind,'UNKNOWN');
});
for(const field of ['quantity','limitCents','feesCents','side','timeInForce','expiration'])test(`changed review ${field} requires another explicit review`,async()=>{
  const r=rig(),ready=await r.controller.prepare(r.proposal,1);
  r.review[field]=typeof r.review[field]==='number'?r.review[field]+1:'changed';
  assert.equal((await r.controller.submit(ready.review.id,1)).kind,'PAUSED');assert.equal(r.clicks(),0);
});
test('a changed document or reservation cannot submit the old close-all review',async()=>{
  for(const mutation of [r=>{r.account.binding={...r.account.binding,documentId:'document-2'};},r=>{r.account.orders.pendingCloseQuantity=2;}]){
    const r=rig('CLOSE'),ready=await r.controller.prepare(r.proposal,1);mutation(r);
    assert.equal((await r.controller.submit(ready.review.id,1)).kind,'PAUSED');assert.equal(r.clicks(),0);
  }
});
test('partial close fills reconcile without another submission',async()=>{
  const r=rig('CLOSE'),ready=await r.controller.prepare(r.proposal,1);await r.controller.submit(ready.review.id,1);
  r.account.orders.items=[{id:'new-close',action:'CLOSE',side:'YES',quantity:2,limitCents:40,status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:1}];
  assert.equal(r.controller.reconcile(1).kind,'PARTIALLY_FILLED');await r.controller.submit(ready.review.id,1);assert.equal(r.clicks(),1);
  r.account.orders.items[0].status='FILLED';assert.equal(r.controller.reconcile(1).kind,'FILLED');
});
test('stale observations and non-one-contract additions fail before native preparation',async()=>{
  for(const mutation of [r=>{r.account.liveUsable=false;},r=>{r.account.quotes.YES.status='stale';},r=>{r.proposal.quantity=2;},r=>{r.setTime(T+5000);}]){
    const r=rig('BUY_MORE');mutation(r);assert.equal((await r.controller.prepare(r.proposal,1)).kind,'PAUSED');assert.equal(r.prepares(),0);
  }
});
test('pause cancels an in-flight preparation and never creates a ready review',async()=>{
  const r=rig();let release;r.onPrepare(()=>new Promise(resolve=>{release=resolve;}));
  const pending=r.controller.prepare(r.proposal,1);r.controller.pause();release();
  assert.equal((await pending).kind,'PAUSED');assert.equal(r.clicks(),0);
});
test('duplicate preparation coalesces while the original native preparation is pending',async()=>{
  const r=rig();let release;r.onPrepare(()=>new Promise(resolve=>{release=resolve;}));
  const pending=r.controller.prepare(r.proposal,1);
  assert.equal((await r.controller.prepare(r.proposal,1)).kind,'PREPARING');assert.equal(r.prepares(),1);
  release();assert.equal((await pending).kind,'REVIEW_READY');
});
test('a thrown submission result stays unknown and cannot be submitted again',async()=>{
  const r=rig();r.onSubmit(()=>{throw Error('lost response');});
  const ready=await r.controller.prepare(r.proposal,1);assert.equal((await r.controller.submit(ready.review.id,1)).kind,'UNKNOWN');
  await r.controller.submit(ready.review.id,1);assert.equal(r.clicks(),1);
});
test('unresolved prior-round submission stays unknown after rollover',async()=>{
  const r=rig(),ready=await r.controller.prepare(r.proposal,1);await r.controller.submit(ready.review.id,1);
  r.account.binding={...r.account.binding,roundKey:'next'};r.account.orders.items=[];
  assert.equal(r.controller.reconcile(1).kind,'UNKNOWN');assert.equal(r.controller.status().review.binding.roundKey,'round');
});
test('native controller distinguishes a retained earlier app attempt from a current entry',async()=>{
  for(const proof of ['verified','wrong-review','unexpired']){
    const r=rig(),{controller,account,proposal,review}=r;
    account.orderSizing={mode:'manual',manualContracts:1,autoBudgetCents:null,autoMaxContracts:null,revision:1};
    const settings=fingerprint(account.orderSizing);
    Object.assign(proposal,{eligibilityScope:'app-owned-entry',probability:.5,exitFeeReserveCents:2,sizing:{settingsFingerprint:settings}});
    const book={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',ledgerId:'ledger',revision:1,state:'ready',reason:null,
      validatedAt:T,activeRun:{closedAt:null,quantitySettingsFingerprint:settings,maxContractsPerCycle:1,maxPriceCents:60},budget:{availableDeclaredCents:200},
      currentRound:{roundKey:'round',contractFingerprint:'contract',ownOrders:{...account.orders},ownPosition:{state:'none'}},priorOwnedRounds:[]};
    r.setBook(book);
    async function submitPrepared(ready,at){
      book.revision++;book.state='blocked';book.reason='own_submission_unresolved';book.currentRound.ownOrders.submissionPendingQuantity=1;
      const permit={scope:'app-owned-entry',ledgerId:book.ledgerId,revision:book.revision,attemptId:'attempt-'+at,submitRequestId:'request-'+at,
        binding:{...account.binding,generation:1},issuedAt:at,expiresAt:at+1000,reviewId:ready.review.id,reviewFingerprint:ready.review.fingerprint,
        action:review.action,side:review.side,quantity:review.quantity,limitCents:review.limitCents,feesCents:review.feesCents};
      await controller.submit(ready.review.id,1,permit,1);await controller.submit(ready.review.id,1,permit,1);
    }
    const first=await controller.prepare(proposal,1);assert.equal(first.kind,'REVIEW_READY');
    await submitPrepared(first,T);assert.equal(controller.pause().kind,'UNKNOWN');assert.equal(r.clicks(),1);
    const now=T+900000,next={...account.binding,roundKey:'new-round',sourceUrl:'https://robinhood.com/events/synthetic-next',contractFingerprint:'new-contract'};
    r.setTime(now);Object.assign(account,{binding:next,contractFingerprint:next.contractFingerprint,observedAt:new Date(now).toISOString()});
    Object.assign(proposal,next,{expiresAt:new Date(now+30000).toISOString()});review.binding=next;
    Object.assign(book,{state:'ready',reason:null,validatedAt:now,priorMarketSubmissionHeld:true,
      priorOrderMarkets:[{roundKey:'round',end:new Date(now+(proof==='unexpired'?1:-1)).toISOString()}],
      priorOwnedRounds:[{...first.review.binding,state:'UNKNOWN',reviewFingerprint:proof==='wrong-review'?'unrelated':first.review.fingerprint}],
      currentRound:{roundKey:next.roundKey,contractFingerprint:next.contractFingerprint,ownOrders:{...account.orders},ownPosition:{state:'none'}}});
    const second=await controller.prepare(proposal,1);
    if(proof!=='verified'){assert.equal(second.kind,'UNKNOWN',proof);assert.equal(r.prepares(),1);assert.equal(r.clicks(),1);continue;}
    assert.equal(second.kind,'REVIEW_READY');assert.equal(r.clicks(),1);
    await submitPrepared(second,now);assert.equal(r.clicks(),2);
    assert.equal(controller.status().review.binding.roundKey,'new-round');
  }
});
test('cancellation needs an explicit frozen confirmation and reconciled matching order',async()=>{
  const r=rig();r.account.orders.items=[{id:'cancel-me',action:'BUY',side:'YES',quantity:1,remainingQuantity:1,status:'PENDING'}];
  Object.assign(r.review,{action:'CANCEL',orderId:'cancel-me',timeInForce:null,expiration:null,feesCents:0});
  const ready=await r.controller.prepareCancel('cancel-me',1);assert.equal(ready.kind,'REVIEW_READY');assert.equal(r.clicks(),0);
  await r.controller.submit(ready.review.id,1);assert.equal(r.clicks(),1);
  r.account.orders.items[0].status='CANCELED';assert.equal(r.controller.reconcile(1).kind,'CANCELED');
});

for(const pendingStatus of ['PENDING','PARTIALLY_FILLED'])test(`an explicitly selected ${pendingStatus} order can be canceled after our own submission`,async()=>{
  const r=rig(),ready=await r.controller.prepare(r.proposal,1);
  await r.controller.submit(ready.review.id,1);
  const item={id:'our-entry',action:'BUY',side:'YES',quantity:1,limitCents:40,status:pendingStatus,filledQuantity:0,remainingQuantity:1};
  r.account.orders.items=[item];r.account.orders.pendingEntryQuantity=1;
  assert.equal(r.controller.reconcile(1).kind,pendingStatus);
  assert.equal((await r.controller.prepareCancel('unrelated',1)).kind,pendingStatus);
  Object.assign(r.review,{action:'CANCEL',orderId:item.id,timeInForce:null,expiration:null,feesCents:0});
  const canceled=await r.controller.prepareCancel(item.id,1);
  assert.equal(canceled.kind,'REVIEW_READY');assert.equal(r.clicks(),1);
  r.onSubmit(()=>{item.status='CANCELED';item.remainingQuantity=0;r.account.orders.pendingEntryQuantity=0;return {clicked:true};});
  assert.equal((await r.controller.submit(canceled.review.id,1)).kind,'CANCELED');
  await r.controller.submit(canceled.review.id,1);assert.equal(r.clicks(),2);
});

test('pausing cancellation review retains the pending order and unknown submission cannot be canceled',async()=>{
  const r=rig(),ready=await r.controller.prepare(r.proposal,1);await r.controller.submit(ready.review.id,1);
  assert.equal((await r.controller.prepareCancel('our-entry',1)).kind,'UNKNOWN');
  const item={id:'our-entry',action:'BUY',side:'YES',quantity:1,limitCents:40,status:'PENDING',remainingQuantity:1};
  r.account.orders.items=[item];r.account.orders.pendingEntryQuantity=1;r.controller.reconcile(1);
  Object.assign(r.review,{action:'CANCEL',orderId:item.id,timeInForce:null,expiration:null,feesCents:0});
  assert.equal((await r.controller.prepareCancel(item.id,1)).kind,'REVIEW_READY');
  assert.equal(r.controller.pause().kind,'PENDING');
  item.status='FILLED';assert.equal(r.controller.reconcile(1).kind,'FILLED');assert.equal(r.clicks(),1);
});


test('Manual quantity and frozen Auto sizing accept explicit presets but reject fee overflow and changed revision',async()=>{
  const S=require('../extension/order-sizing.js');
  for(const mode of ['manual','auto']){
    const r=rig();r.account.orderSizing={mode,manualContracts:3,autoBudgetCents:150,autoMaxContracts:3,revision:1};
    r.proposal.sizing=S.resolve(r.account.orderSizing,{ask:40},40);r.proposal.quantity=r.proposal.sizing.quantity;r.review.quantity=r.proposal.quantity;
    const ready=await r.controller.prepare(r.proposal,1);assert.equal(ready.kind,'REVIEW_READY');assert.equal(ready.review.quantity,3);assert.deepEqual(ready.review.sizing.policy,r.account.orderSizing);
    r.account.orderSizing={...r.account.orderSizing,revision:2};
    assert.equal((await r.controller.submit(ready.review.id,1)).kind,'PAUSED');assert.equal(r.clicks(),0);
  }
  const r=rig();r.account.orderSizing={mode:'auto',manualContracts:1,autoBudgetCents:120,autoMaxContracts:3,revision:1};
  r.proposal.sizing=S.resolve(r.account.orderSizing,{ask:40},40);r.proposal.quantity=3;r.review.quantity=3;
  const result=await r.controller.prepare(r.proposal,1);assert.equal(result.kind,'PAUSED');assert.equal(result.reason,'review_total_exceeds_budget');assert.equal(r.clicks(),0);
});

for(const side of ['YES','NO'])test('native '+side+' close uses its fresh bid while missing ask is harmless',async()=>{
 const r=rig('CLOSE');r.proposal.side=side;r.review.side=side;r.account.position.side=side;
 r.account.quotes={[side]:{status:'partial',bidStatus:'fresh',askStatus:'unavailable',bid:40,ask:null}};
 assert.equal((await r.controller.prepare(r.proposal,1)).kind,'REVIEW_READY');assert.equal(r.clicks(),0);
});
test('native close blocks missing zero or stale bid and unknown orders or fees',async()=>{
 for(const change of [r=>r.account.quotes.YES.bid=null,r=>r.account.quotes.YES.bid=0,r=>r.account.quotes.YES.status='stale',
  r=>r.account.orders.state='unknown',r=>r.account.position.state='unknown',r=>r.review.feesCents=null]){
  const r=rig('CLOSE');change(r);assert.equal((await r.controller.prepare(r.proposal,1)).kind,'PAUSED');assert.equal(r.clicks(),0);
 }
});

for(const side of ['YES','NO'])test(`native ${side} entry blocks an unresolved opposite fill before preparation`,async()=>{
  const r=rig(),opposite=side==='YES'?'NO':'YES';r.proposal.side=side;r.review.side=side;
  r.account.quotes={[side]:{status:'fresh',bid:40,ask:42}};
  Object.assign(r.account.orders,{filledEntryQuantity:1,filledCloseQuantity:0,items:[{id:'opposite-fill',action:'BUY',side:opposite,
    roundKey:'round',quantity:1,filledQuantity:1,remainingQuantity:0,status:'FILLED'}]});
  const blocked=await r.controller.prepare(r.proposal,1);
  assert.equal(blocked.kind,'PAUSED');assert.equal(blocked.reason,'opposite_entry_fill_unresolved');
  assert.equal(r.prepares(),0);assert.equal(r.clicks(),0);assert.equal(r.account.position.state,'none');
});

test('native entry accepts matching confirmed close fills and rechecks exposure before submit',async()=>{
  const r=rig();Object.assign(r.account.orders,{filledEntryQuantity:2,filledCloseQuantity:2,items:[
    {id:'old-entry',action:'BUY',side:'NO',roundKey:'round',quantity:2,filledQuantity:2,status:'FILLED'},
    {id:'old-close',action:'CLOSE',side:'NO',roundKey:'round',quantity:3,filledQuantity:2,status:'CANCELED'}]});
  const ready=await r.controller.prepare(r.proposal,1);assert.equal(ready.kind,'REVIEW_READY');assert.equal(r.prepares(),1);
  r.account.orders.items[1].filledQuantity=1;r.account.orders.filledCloseQuantity=1;
  const result=await r.controller.submit(ready.review.id,1);
  assert.equal(result.kind,'PAUSED');assert.equal(result.reason,'opposite_entry_fill_unresolved');assert.equal(r.clicks(),0);
});

test('an opposite fill discovered during native preparation cannot produce a ready review',async()=>{
  const r=rig();r.onPrepare(()=>Object.assign(r.account.orders,{filledEntryQuantity:1,items:[
    {id:'late-fill',action:'BUY',side:'NO',roundKey:'round',quantity:1,filledQuantity:1,status:'FILLED'}]}));
  const result=await r.controller.prepare(r.proposal,1);
  assert.equal(result.kind,'PAUSED');assert.equal(result.reason,'opposite_entry_fill_unresolved');assert.equal(r.prepares(),1);assert.equal(r.clicks(),0);
});

test('native close remains independent of unresolved opposite order evidence',async()=>{
  const r=rig('CLOSE');r.account.orders.filledEntryQuantity=1;r.account.orders.items=[
    {id:'other-fill',action:'BUY',side:'NO',roundKey:'round',quantity:1,filledQuantity:1,status:'FILLED'}];
  assert.equal((await r.controller.prepare(r.proposal,1)).kind,'REVIEW_READY');assert.equal(r.clicks(),0);
});

for(const side of ['YES','NO'])test('REVIEW SAFETY direct initial BUY waits for a verified Review control / '+side,async()=>{
  const r=rig();
  r.proposal.side=side;
  r.review.side=side;
  r.account.quotes[side]={status:'fresh',bid:40,ask:42};
  r.account.ticket={verified:true,stage:'ENTRY',reviewOnlyUnverified:true};

  const blocked=await r.controller.prepare(r.proposal,1);
  assert.equal(blocked.kind,'PAUSED');
  assert.equal(blocked.reason,'review_control_unavailable');
  assert.equal(r.prepares(),0);
  assert.equal(r.clicks(),0);

  delete r.account.ticket.reviewOnlyUnverified;
  const ready=await r.controller.prepare(r.proposal,1);
  assert.equal(ready.kind,'REVIEW_READY');
  assert.equal(ready.review.side,side);
  assert.equal(r.prepares(),1);
  assert.equal(r.clicks(),0);
});
