const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const AutoSession=require('../extension/auto-session.js');
const WorkflowSession=require('../extension/workflow-session.js');
const T=Date.parse('2026-11-16T01:01:00Z'),iso=n=>new Date(n).toISOString();
function rig({workflowWrites=false}={}){
  let listener,providerReads=0,entryReads=0,events=[],changes,order={kind:'IDLE'},now=T,liveUsable=true;const writes=[];
  const binding={tabId:1,documentId:'synthetic',collectorCommandId:1,roundKey:'round',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'};
  const state={enabled:true,jevRunning:true,safetyState:'healthy',eventTabId:1,spotTabId:2,collectorCommandId:1,collectorReadyCommandId:1,observationBinding:{...binding,eventTabId:1},
    observation:{roundKey:'round',sourceUrl:binding.sourceUrl,window:{start:iso(T-60000),end:iso(T+840000)}},spot:{},orderSizing:{}};
  const account={binding,observedAt:iso(T),position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,
    pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}};
  const p={...binding,id:'decision',action:'BUY',side:'YES',eligible:true,publicInputsReady:true,entryTradingNetCents:36,entryPlanningNetCents:34,quantity:1,limits:{recommendedCents:40},probability:.8,
    strength:8,scenarioEdgeCents:38,inputFingerprint:'input',inputAsOf:iso(T),expiresAt:iso(T+15000)};
  const provider={configured:true,estimateValidity:{forecastCurrent:true},settings:{intervalSeconds:5,screenshotEnabled:false,missingScanThreshold:2,roundLimit:4},runningCostEstimate:{status:'assumed',value:2,roundStart:iso(T-60000),asOf:iso(T-60000)},running:true,safety:{ready:true,state:'healthy'},lastForecast:{},analysisSession:{phase:'active',anchorStart:iso(T-60000),
    deadline:iso(T+3540000),limit:4,elapsedWindows:1}};
  const reply=()=>({snapshot:structuredClone(account),order:structuredClone(order),status:{kind:'OFF'}});
  const chrome={storage:{local:{async get(){return structuredClone(state);},async set(v){Object.assign(state,v);}},onChanged:{addListener(fn){changes=fn;}}},
    tabs:{async get(){return {url:binding.sourceUrl};},async sendMessage(id,m){events.push(m);
      if(m.event==='PREPARE')order={kind:'REVIEW_READY',review:{id:'review',verified:true,binding,action:p.action,side:p.side,quantity:1,
        limitCents:40,feesCents:2,timeInForce:'Good till date',expiration:'Synthetic cutoff',preparedAt:iso(now)}};
      if(m.event==='COMMIT'){
        order={kind:'FILLED',result:{id:'synthetic-receipt-'+p.action,action:p.action==='CLOSE'?'CLOSE':'BUY',side:'YES',quantity:1,limitCents:40,status:'FILLED'}};
        account.position=p.action==='CLOSE'?{state:'none'}:{state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
      }
      if(m.event==='PAUSE')order={kind:'PAUSED',reason:'user_pause'};
      return reply();}},runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}}};
  class Clock extends Date{constructor(...a){super(...(a.length?a:[now]));}static now(){return now;}}
  const context=vm.createContext({chrome,Date:Clock,AutoSession,WorkflowSession,AbortSignal,setTimeout,clearTimeout,console,
    OrderSizing:{fingerprint:()=> 'sizing'},PublicRecords:{snapshot:()=>({liveUsable}),quoteStatuses:()=>({YES:{status:'fresh'},NO:{status:'fresh'}})},
    Proposals:{build:input=>({current:!!input.forecast,orders:account.orders,position:account.position,sides:{YES:[{...p,eligible:input.entry?.hold===false}],NO:[]}})},
    fetch:async(url,options)=>{
      if(options.method){
        assert.equal(workflowWrites,true,'automatic inspection never writes to companion');
        const body=JSON.parse(options.body);writes.push({url,body});
        if(url.endsWith('/provider/settings')){provider.settings=body;provider.analysisSession.limit=body.roundLimit;}
        else if(url.endsWith('/provider/control')){
          provider.running=body.action!=='stop';
          if(body.action==='wait_next_cycle'){provider.state='waiting_for_next_cycle';provider.lastForecast=null;}
        }
        else throw Error('unexpected write route');
        return new Response(JSON.stringify(provider));
      }
      if(url.endsWith('/provider/status')){providerReads++;return new Response(JSON.stringify(provider));}
      if(url.endsWith('/entry')){entryReads++;return new Response(JSON.stringify({roundKey:state.observation.roundKey,state:'none',hold:false}));}
      throw Error('unexpected route');
    }});
  vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),context);
  const limits={maxSpendCents:200,maxContracts:2,maxOrders:2,minRating:7,roundLimit:4,runningCostCentsPerOrder:1};
  const invoke=(message,sender={id:'owned',url:'chrome-extension://owned/sidepanel.html'})=>new Promise(resolve=>{
    if(!listener(message,sender,resolve))resolve(null);
  });
  return {invoke,limits,events,writes,provider,account,state,proposal:p,changes:()=>changes,reads:()=>({providerReads,entryReads}),advance:ms=>now+=ms,stale:()=>liveUsable=false,
    tick:()=>vm.runInContext('autoSession.tick()',context),status:()=>vm.runInContext('autoSession.status()',context)};
}
test('trusted explicit arm reads separate current entry gate and background ticks use one verified commit',async()=>{
  const r=rig();const ready=await r.invoke({type:'AUTO_STATUS'});assert.equal(ready.canArm,true);
  assert.equal(r.events.filter(x=>x.event!=='READ').length,0);
  assert.equal((await r.invoke({type:'AUTO_ARM',limits:r.limits})).state,'armed');
  await Promise.all([r.tick(),r.tick()]);assert.equal(r.events.filter(x=>x.event==='COMMIT').length,1);
  assert.ok(r.reads().entryReads>=3);assert.equal(r.status().progress.spentCents,46);
  assert.ok(r.events.every((e,i,a)=>i===0||e.commandId>a[i-1].commandId));
});
test('only trusted explicit workflow start starts Jev and manual mode never arms automation',async()=>{
  const r=rig({workflowWrites:true});
  await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits},{id:'owned',url:'https://robinhood.com/events/synthetic',tab:{id:1},frameId:0});
  assert.equal(r.writes.length,0);assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).state,'stopped');
  const started=await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
  assert.equal(started.state,'running');assert.equal(started.mode,'manual');assert.equal(r.status().state,'disarmed');
  assert.equal(r.writes.at(-1).body.newSession,true);
  await r.invoke({type:'WORKFLOW_STOP'});assert.equal(r.state.enabled,true);assert.equal(r.writes.at(-1).body.action,'stop');
  assert.ok(r.writes.at(-1).body.commandId>r.writes.at(-2).body.commandId);
});
test('a manual workflow submit consumes one cycle entry and stopped workflow rejects new preparations',async()=>{
  const r=rig({workflowWrites:true});await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
  const proposal={action:'BUY',side:'YES',roundKey:'round',quantity:1,limits:{recommendedCents:40}};
  const prepare=()=>r.invoke({type:'privateTicket',event:'PREPARE',proposal,expiresAt:T+8000});
  assert.equal((await prepare()).order.kind,'REVIEW_READY');
  const result=await r.invoke({type:'privateTicket',event:'COMMIT',reviewId:'review',proposal,expiresAt:T+2000});
  assert.equal(result.order.kind,'FILLED');assert.equal((await prepare()).order.reason,'cycle_action_limit_reached');
  await r.invoke({type:'WORKFLOW_STOP'});
  assert.equal((await prepare()).order.reason,'workflow_not_running');assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1);
});
async function completedAutoCycle(){
  const r=rig({workflowWrites:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:{...r.limits,maxOrders:4}})).state,'running');
  await r.tick();assert.equal(r.account.position.state,'held');
  Object.assign(r.proposal,{id:'close-decision',action:'CLOSE',probability:.1});
  await r.tick();await new Promise(setImmediate);
  assert.equal(r.account.position.state,'none');assert.equal(r.provider.state,'waiting_for_next_cycle');assert.equal(r.provider.lastForecast,null);
  return r;
}
test('confirmed flat auto cycle stays armed while intentional waiting has no forecast or further mutations',async()=>{
  const r=await completedAutoCycle(),mutations=r.events.filter(event=>event.event!=='READ').length;
  await r.tick();const status=await r.invoke({type:'WORKFLOW_STATUS'});
  assert.equal(status.state,'running');assert.equal(status.reason,'pending_next_cycle');assert.equal(r.status().state,'armed');
  assert.equal(r.status().reason,'pending_next_cycle');assert.equal(r.provider.running,true);
  assert.equal(r.events.filter(event=>event.event!=='READ').length,mutations);
  assert.equal(r.writes.some(write=>write.body.action==='stop'),false);
  r.advance(840000);Object.assign(r.account.binding,{roundKey:'next-round'});r.account.observedAt=iso(T+840000);
  Object.assign(r.state.observation,{roundKey:'next-round',window:{start:iso(T+840000),end:iso(T+1740000)}});
  r.state.observationBinding.roundKey='next-round';r.provider.state='running';r.provider.lastForecast={};r.provider.analysisSession.elapsedWindows=2;
  r.provider.runningCostEstimate={status:'assumed',value:2,roundStart:iso(T+840000),asOf:iso(T+840000)};
  Object.assign(r.proposal,{id:'next-entry',roundKey:'next-round',action:'BUY',probability:.8,inputAsOf:iso(T+840000),expiresAt:iso(T+850000)});
  await r.tick();assert.equal(r.status().state,'armed');assert.notEqual(r.status().reason,'pending_next_cycle');
  assert.equal(r.events.filter(event=>event.event==='COMMIT').length,3,'a fresh next quarter can start the next entry episode');
});

test('an exhausted Unlimited dollar limit ends the shared run once after its close receipt is retained',async()=>{
  for(const cap of [46,47]){
  const r=rig({workflowWrites:true});r.provider.analysisSession.deadline=null;
  const limits={...r.limits,maxSpendCents:cap,maxOrders:4,roundLimit:0,maxContractsPerCycle:1,runningCostCentsPerOrder:2};
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:0,limits})).state,'running');
  await r.tick();assert.equal(r.account.position.state,'held');assert.equal(r.provider.running,true);
  Object.assign(r.proposal,{id:'budget-close',action:'CLOSE',probability:.1});
  await r.tick();assert.equal(r.account.position.state,'none');
  await r.tick();await new Promise(setImmediate);
  const status=await r.invoke({type:'WORKFLOW_STATUS'});
  assert.equal(status.state,'completed');assert.equal(status.reason,'spending_limit_reached');assert.equal(status.remainingCycles,null);
  assert.equal(status.spentCents,46);assert.equal(r.provider.running,false);
  assert.equal(r.writes.filter(item=>item.body.action==='stop').length,1);
  assert.equal(r.writes.filter(item=>item.body.action==='wait_next_cycle').length,0);
  assert.equal(r.events.filter(item=>item.event==='COMMIT').length,2);
  }
});
test('waiting without completed-cycle proof or with stale sources still pauses automatic actions',async()=>{
  const missing=rig({workflowWrites:true});await missing.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:missing.limits});
  missing.provider.state='waiting_for_next_cycle';missing.provider.lastForecast=null;await missing.tick();
  assert.equal(missing.status().state,'paused');assert.equal(missing.status().reason,'forecast_unavailable_or_changed');
  const stale=await completedAutoCycle();stale.stale();await stale.tick();assert.equal(stale.status().state,'paused');
  assert.equal(stale.status().reason,'fresh_observed_quotes_required');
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
