const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const AutoSession=require('../extension/auto-session.js');
const T=Date.parse('2026-11-16T01:01:00Z'),iso=n=>new Date(n).toISOString();
function rig(){
  let listener,providerReads=0,entryReads=0,events=[],changes,order={kind:'IDLE'};
  const binding={tabId:1,documentId:'synthetic',collectorCommandId:1,roundKey:'round',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'};
  const state={enabled:true,jevRunning:true,safetyState:'healthy',eventTabId:1,collectorCommandId:1,collectorReadyCommandId:1,observationBinding:{...binding,eventTabId:1},
    observation:{roundKey:'round',sourceUrl:binding.sourceUrl,window:{start:iso(T-60000),end:iso(T+840000)}},spot:{},orderSizing:{}};
  const account={binding,observedAt:iso(T),position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,
    pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}};
  const p={...binding,id:'decision',action:'BUY',side:'YES',eligible:true,quantity:1,limits:{recommendedCents:40},probability:.8,
    strength:8,scenarioEdgeCents:38,inputFingerprint:'input',inputAsOf:iso(T),expiresAt:iso(T+15000)};
  const provider={running:true,safety:{ready:true,state:'healthy'},lastForecast:{},analysisSession:{phase:'active',anchorStart:iso(T-60000),
    deadline:iso(T+3540000),limit:4,elapsedWindows:1}};
  const reply=()=>({snapshot:structuredClone(account),order:structuredClone(order),status:{kind:'OFF'}});
  const chrome={storage:{local:{async get(){return structuredClone(state);},async set(v){Object.assign(state,v);}},onChanged:{addListener(fn){changes=fn;}}},
    tabs:{async get(){return {url:binding.sourceUrl};},async sendMessage(id,m){events.push(m);
      if(m.event==='PREPARE')order={kind:'REVIEW_READY',review:{id:'review',verified:true,binding,action:p.action,side:p.side,quantity:1,
        limitCents:40,feesCents:2,timeInForce:'Good till date',expiration:'Synthetic cutoff',preparedAt:iso(T)}};
      if(m.event==='COMMIT')order={kind:'FILLED',result:{id:'synthetic-receipt',action:'BUY',side:'YES',quantity:1,limitCents:40,status:'FILLED'}};
      if(m.event==='PAUSE')order={kind:'PAUSED',reason:'user_pause'};
      return reply();}},runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}}};
  class Clock extends Date{constructor(...a){super(...(a.length?a:[T]));}static now(){return T;}}
  const context=vm.createContext({chrome,Date:Clock,AutoSession,AbortSignal,setTimeout,clearTimeout,console,
    OrderSizing:{fingerprint:()=> 'sizing'},PublicRecords:{snapshot:()=>({liveUsable:true}),quoteStatuses:()=>({YES:{status:'fresh'},NO:{status:'fresh'}})},
    Proposals:{build:input=>({current:true,orders:account.orders,position:account.position,sides:{YES:[{...p,eligible:input.entry?.hold===false}],NO:[]}})},
    fetch:async(url,options)=>{
      assert.equal(options.method,undefined,'automatic inspection never writes to companion');
      if(url.endsWith('/provider/status')){providerReads++;return new Response(JSON.stringify(provider));}
      if(url.endsWith('/entry')){entryReads++;return new Response(JSON.stringify({roundKey:'round',state:'none',hold:false}));}
      throw Error('unexpected route');
    }});
  vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),context);
  const limits={maxSpendCents:200,maxContracts:2,maxOrders:2,minRating:7,roundLimit:4,runningCostCentsPerOrder:1};
  const invoke=(message,sender={id:'owned',url:'chrome-extension://owned/sidepanel.html'})=>new Promise(resolve=>{
    if(!listener(message,sender,resolve))resolve(null);
  });
  return {invoke,limits,events,provider,account,state,changes:()=>changes,reads:()=>({providerReads,entryReads}),
    tick:()=>vm.runInContext('autoSession.tick()',context),status:()=>vm.runInContext('autoSession.status()',context)};
}
test('trusted explicit arm reads separate current entry gate and background ticks use one verified commit',async()=>{
  const r=rig();const ready=await r.invoke({type:'AUTO_STATUS'});assert.equal(ready.canArm,true);
  assert.equal(r.events.filter(x=>x.event!=='READ').length,0);
  assert.equal((await r.invoke({type:'AUTO_ARM',limits:r.limits})).state,'armed');
  await Promise.all([r.tick(),r.tick()]);assert.equal(r.events.filter(x=>x.event==='COMMIT').length,1);
  assert.ok(r.reads().entryReads>=3);assert.equal(r.status().progress.spentCents,43);
  assert.ok(r.events.every((e,i,a)=>i===0||e.commandId>a[i-1].commandId));
});
test('page messages cannot arm and disarmed inspection never sends native pause',async()=>{
  const r=rig();await r.invoke({type:'AUTO_ARM',limits:r.limits},{id:'owned',url:'https://robinhood.com/events/synthetic',tab:{id:1},frameId:0});
  assert.equal(r.status().state,'disarmed');await r.invoke({type:'AUTO_DISARM'});await new Promise(setImmediate);
  assert.equal(r.events.length,0);
});
test('paused status polling avoids duplicate private reads while explicit arm still validates fresh context',async()=>{
  const r=rig();r.state.jevRunning=false;
  assert.equal((await r.invoke({type:'AUTO_STATUS'})).canArm,false);assert.equal(r.events.length,0);
  assert.deepEqual(r.reads(),{providerReads:0,entryReads:0});
  await r.invoke({type:'AUTO_ARM',limits:r.limits});assert.equal(r.status().state,'paused');
  assert.equal(r.events.filter(event=>event.event==='READ').length,1);assert.equal(r.reads().providerReads,1);
  const p=rig();p.provider.safety.ready=false;
  assert.equal((await p.invoke({type:'AUTO_STATUS'})).canArm,false);assert.equal(p.events.length,0);
});
test('manual preparation supersedes active automatic pause in one monotonically ordered relay',async()=>{
  const r=rig();await r.invoke({type:'AUTO_ARM',limits:r.limits});
  const response=await r.invoke({type:'privateTicket',event:'PREPARE',proposal:{},commandId:1,expiresAt:T+8000});
  assert.equal(r.status().state,'disarmed');assert.equal(response.order.kind,'REVIEW_READY');
  const mutations=r.events.filter(x=>x.event!=='READ');assert.deepEqual(mutations.map(x=>x.event),['PAUSE','PREPARE']);
  assert.ok(mutations[1].commandId>mutations[0].commandId);
});
test('fault or changed observation settings revoke automation without rearming',async()=>{
  const r=rig();await r.invoke({type:'AUTO_ARM',limits:r.limits});
  r.changes()({enabled:{newValue:false}},'local');await r.tick();
  assert.equal(r.status().state,'disarmed');assert.equal(r.events.some(x=>x.event==='COMMIT'),false);
  r.state.enabled=true;await r.tick();assert.equal(r.status().state,'disarmed');
});
