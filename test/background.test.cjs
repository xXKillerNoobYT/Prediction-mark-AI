'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const Proposals=require('../extension/proposals.js'),PublicRecords=require('../extension/public-records.js');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=n=>new Date(n).toISOString();
function fixtureModule(file,edit,exports){
  const filename=path.join(__dirname,file),m=new Module(filename,module);m.filename=filename;m.paths=Module._nodeModulePaths(__dirname);
  const original=m.require.bind(m);m.require=id=>id==='node:test'?()=>{}:original(id);
  m._compile(edit(fs.readFileSync(filename,'utf8').replace(/\r\n/g,'\n'))+'\nmodule.exports='+exports+';',filename);return m.exports;
}
const publicFixture=fixtureModule('live-sync.test.cjs',text=>text,'{fixture}').fixture;
function rig({manualAuthority=false,...options}={}){
  const {rig:create}=fixtureModule('auto-background.test.cjs',text=>{
    const replace=(from,to)=>{assert.equal(text.split(from).length,2,from);text=text.replace(from,to);};
    replace("Date.parse('2026-11-16T01:01:00Z')","Date.parse('2026-11-14T23:34:00Z')");
    replace('  let listener,providerReads=0','  const storageWrites=[];let entryChangeAt=0,readCount=0,entry=null,readChange=null,entryGateAt=0,entryCalls=0,entryGate=null,entryReached=null,postFailure=false,postGate=null,tabGate=null,tabReached=null,commitGate=null,commitReached=null;\n  let listener,providerReads=0');
    replace('async set(v){Object.assign(state,v);}','async set(v){storageWrites.push(structuredClone(v));Object.assign(state,v);}');
    replace("async sendMessage(id,m){events.push(m);","async sendMessage(id,m){events.push(m);if(m.event==='READ'&&++readCount===entryChangeAt){entry={roundKey:state.observation.roundKey,state:'unknown',hold:true,origin:'user',researchRunning:true,asOf:iso(now)};if(readChange)readChange();}");
    replace("return new Response(JSON.stringify({roundKey:state.observation.roundKey,state:'none',hold:false}));","const captured=JSON.stringify(entry||{roundKey:state.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:iso(now)});if(++entryCalls===entryGateAt){entryReached();await entryGate;}return new Response(captured);");
    replace('      if(options.method){',"      if(options.method&&url.endsWith('/entry')){const body=JSON.parse(options.body);writes.push({url,body});if(postGate)await postGate;if(postFailure)throw Error('synthetic entry failure');if(entry?.state==='filled'&&body.state!=='filled')return new Response('{}',{status:409});entry={...body,origin:'user',researchRunning:true,asOf:iso(now)};return new Response(JSON.stringify(entry));}\n      if(options.method){");
    replace('tabs:{async get(id){return',"tabs:{async get(id){if(tabGate){const gate=tabGate;tabGate=null;tabReached();await gate;}return");
    replace("account.position=p.action==='CLOSE'?{state:'none'}:{state:'held',side:'YES',quantity:1,availableCloseQuantity:1};","account.position=p.action==='CLOSE'?{state:'none'}:{state:'held',side:'YES',quantity:1,availableCloseQuantity:1};if(commitGate){commitReached();await commitGate;}");
    replace('limitCents:manualBuy?m.proposal.limits.recommendedCents:40,...(manualBuy?{proposalId:m.proposal.id}:{}),',
      'limitCents:p.limits.recommendedCents,proposalId:m.proposal.id,');
    replace("quantity:1,limitCents:40,status:'FILLED'","quantity:1,limitCents:p.limits.recommendedCents,status:'FILLED'");
    replace('  return {invoke,limits,events,writes,provider,account,state,quotes,',"  return {storageWrites,enableManualPolicy:()=>{context.AutoPolicy=AutoPolicy;},delayEntry:(n,gate,reached)=>{entryGateAt=entryCalls+n;entryGate=gate;entryReached=reached;},failEntry:v=>postFailure=v,delayPost:gate=>postGate=gate,delayTab:(gate,reached)=>{tabGate=gate;tabReached=reached;},delayCommit:(gate,reached)=>{commitGate=gate;commitReached=reached;},reserveMutation:message=>{context.probeMutation=message;vm.runInContext('const originalReserve=workflow.reserve;workflow.reserve=(...args)=>{const value=originalReserve(...args);void mutateResearchEntry(probeMutation);return value;}',context);},changeAt:(n,fn)=>{entryChangeAt=n;readChange=fn;},setEntry:v=>entry=v,invoke,limits,events,writes,provider,account,state,quotes,");
    return text;
  },'{rig}');
  const r=create({...options,buildProposals:Proposals.build}),f=publicFixture();
  if(manualAuthority){
    r.enableManualPolicy();
    f.observation.pairs=f.observation.pairs.map(pair=>pair.side==='YES'?{...pair,bid:19,ask:20}:pair);
    f.forecast.probabilityYes=.5;
    f.forecast.inputObservation={...f.observation,spotContext:f.spot};
    f.forecast.inputFingerprint=PublicRecords.marketFingerprint(f.observation,f.spot);
  }
  Object.assign(r.account.binding,f.privateContext.binding);r.account.observedAt=iso(T);
  Object.assign(r.account.orders,f.privateContext.orders);r.account.position=f.privateContext.position;
  Object.assign(r.state,{observation:f.observation,spot:f.spot,orderSizing:undefined,collectorCommandId:2,collectorReadyCommandId:2,observationBinding:{...r.account.binding,eventTabId:1}});
  r.provider.lastForecast=f.forecast;
  Object.assign(r.proposal,Proposals.build({...f,privateContext:r.account,entry:{roundKey:f.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:iso(T)},threshold:1},T).sides.YES[0]);
  return r;
}
function manualRig(){return rig({workflowWrites:true,manualAuthority:true});}
async function startManual(r){
  r.provider.analysisSession.anchorStart=r.state.observation.window.start;
  r.provider.analysisSession.deadline=iso(Date.parse(r.state.observation.window.start)+4*900000);
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits})).state,'running');
  return r;
}
const mutate=(r,state='unknown',hold=true,sender)=>r.invoke({type:'RESEARCH_ENTRY_SET',roundKey:r.state.observation.roundKey,state,hold},sender);
const current=async r=>(await r.automaticContext()).proposals.find(p=>p.action==='BUY'&&p.side==='YES');
const entryMessage=(p,event='PREPARE',extra={})=>({type:'privateTicket',event,proposal:p,...extra});
for(const read of [2,3])test('shared intent revokes an entry response captured before Pause '+read,async()=>{
  const r=rig();let release,entered;const gate=new Promise(resolve=>release=resolve),reached=new Promise(resolve=>entered=resolve);
  r.delayEntry(read,gate,entered);await r.invoke({type:'AUTO_ARM',limits:r.limits});const tick=r.tick();await reached;
  const paused=await mutate(r);assert.equal(paused.blocked,true);assert.equal(paused.confirmed,true);release();await tick;
  assert.equal(r.events.some(e=>e.event==='COMMIT'),false);
});
test('a superseded read retains its original stamp after later explicit unhold',async()=>{
  const r=await startManual(manualRig());let release,entered;const gate=new Promise(resolve=>release=resolve),reached=new Promise(resolve=>entered=resolve);
  r.delayEntry(1,gate,entered);const pending=r.automaticContext();await reached;await mutate(r);const recovered=await mutate(r,'none',false);
  release();const context=await pending,p=context.proposals.find(p=>p.action==='BUY'&&p.side==='YES');
  assert.equal(p.entryAuthority.epoch,0);assert.ok(recovered.authority.epoch>p.entryAuthority.epoch);assert.equal(p.eligible,false);
  const result=await r.invoke(entryMessage({...p,eligible:true}));assert.equal(result.order.reason,'research_entry_changed');assert.equal(r.events.some(e=>e.event==='PREPARE'),false);
});
test('unconfirmed shared mutations stay closed and explicit recovery does not revive a prepared review',async()=>{
  const r=await startManual(manualRig()),p=await current(r),prepared=await r.invoke(entryMessage(p));assert.equal(prepared.order.kind,'REVIEW_READY',prepared.order.reason);
  r.failEntry(true);assert.equal((await mutate(r)).blocked,true);assert.equal((await r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:r.state.observation.roundKey})).blocked,true);
  r.failEntry(false);const recovered=await mutate(r,'none',false);assert.equal(recovered.blocked,false);assert.equal(recovered.confirmed,true);
  const result=await r.invoke(entryMessage(undefined,'COMMIT',{reviewId:prepared.order.review.id}));assert.equal(result.order.reason,'research_entry_changed');assert.equal(r.events.some(e=>e.event==='COMMIT'),false);
  const fresh=await current(r);assert.notDeepEqual(fresh.entryAuthority,p.entryAuthority);assert.equal((await r.invoke(entryMessage(fresh))).order.kind,'REVIEW_READY');
});
test('two popup senders share one serialized acknowledgement writer',async()=>{
  const r=rig();let release;const gate=new Promise(resolve=>release=resolve);r.delayPost(gate);
  const older=mutate(r,'none',false,{id:'owned',url:'chrome-extension://owned/popup.html'});await new Promise(setImmediate);
  const newer=mutate(r,'unknown',true);const during=await r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:r.state.observation.roundKey});assert.equal(during.blocked,true);
  release();const [oldReply,newReply]=await Promise.all([older,newer]);assert.ok(oldReply.authority.epoch<newReply.authority.epoch);assert.equal(oldReply.blocked,true);const final=await r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:r.state.observation.roundKey});
  assert.equal(final.blocked,true);assert.equal(final.entry.hold,true);assert.deepEqual(r.writes.filter(w=>w.url.endsWith('/entry')).map(w=>w.body.state),['none','unknown']);
});
test('final native dispatch rejects revoked PREPARE after its tab await',async()=>{
  const r=await startManual(manualRig()),p=await current(r);let release,entered;const gate=new Promise(resolve=>release=resolve),reached=new Promise(resolve=>entered=resolve);r.delayTab(gate,entered);
  const prepare=r.invoke(entryMessage(p));await reached;await mutate(r);release();const result=await prepare;
  assert.equal(result.order.reason,'research_entry_changed');assert.equal(r.events.some(e=>e.event==='PREPARE'),false);
});
test('final native dispatch rejects revocation during reservation and returns only the undispatched reservation',async()=>{
  const r=await startManual(manualRig());
  const p=await current(r),prepared=await r.invoke(entryMessage(p));assert.equal(prepared.order.kind,'REVIEW_READY',prepared.order.reason);
  r.reserveMutation({roundKey:r.state.observation.roundKey,state:'unknown',hold:true});const result=await r.invoke(entryMessage(undefined,'COMMIT',{reviewId:prepared.order.review.id}));
  assert.equal(result.order.reason,'research_entry_changed');assert.equal(r.events.some(e=>e.event==='COMMIT'),false);assert.notEqual(r.retained()[0].order.kind,'SUBMITTING');
});
test('a hold after COMMIT dispatch preserves the actual fill and charge',async()=>{
  const r=rig();let release,entered;const gate=new Promise(resolve=>release=resolve),reached=new Promise(resolve=>entered=resolve);r.delayCommit(gate,entered);
  await r.invoke({type:'AUTO_ARM',limits:r.limits});const tick=r.tick();await reached;await mutate(r);release();await tick;
  assert.equal(r.events.filter(e=>e.event==='COMMIT').length,1);assert.equal(r.retained()[0].order.kind,'FILLED');assert.ok(r.status().progress.spentCents>0);
});
test('old worker authority and restored unconfirmed state cannot prepare a new entry',async()=>{
  const first=await startManual(manualRig()),p=await current(first),second=manualRig();
  second.state.researchEntryMutation={roundKey:second.state.observation.roundKey,pending:true,blocked:true};
  await startManual(second);
  const result=await second.invoke(entryMessage(p));assert.equal(result.order.reason,'research_entry_changed');assert.equal(second.events.some(e=>e.event==='PREPARE'),false);
});
test('worker startup publishes its own instance and preserves a restored blocking record',async()=>{
  for(const pending of [false,true]){
    const r=rig();r.state.researchEntryAuthority={instance:'previous-worker',epoch:99,blocked:false};
    if(pending)r.state.researchEntryMutation={roundKey:r.state.observation.roundKey,pending:true,blocked:true};
    await new Promise(setImmediate);const view=await r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:r.state.observation.roundKey});
    assert.notEqual(r.state.researchEntryAuthority.instance,'previous-worker');assert.equal(r.state.researchEntryAuthority.instance,view.authority.instance);
    assert.equal(r.state.researchEntryAuthority.blocked,pending);assert.equal(view.blocked,pending);
  }
});
test('an older unhold cannot persist an open barrier ahead of a newer queued Pause',async()=>{
  const r=rig();let release;const gate=new Promise(resolve=>release=resolve);r.delayPost(gate);
  const older=mutate(r,'none',false);await new Promise(setImmediate);const newer=mutate(r);await new Promise(setImmediate);
  const saved=structuredClone(r.state.researchEntryMutation);assert.deepEqual(Object.keys(saved).sort(),['blocked','pending']);assert.equal(saved.pending,true);assert.equal(saved.blocked,true);
  assert.equal((await r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:r.state.observation.roundKey})).blocked,true);
  const restarted=rig();restarted.state.researchEntryMutation=saved;
  const status=await restarted.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:restarted.state.observation.roundKey});assert.equal(status.blocked,true);
  await restarted.invoke({type:'AUTO_ARM',limits:restarted.limits});await restarted.tick();assert.equal(restarted.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
  release();await Promise.all([older,newer]);
  for(const value of r.storageWrites)if(value.researchEntryMutation){
    assert.deepEqual(Object.keys(value.researchEntryMutation).sort(),['blocked','pending']);assert.equal(value.researchEntryMutation.pending,true);assert.equal(value.researchEntryMutation.blocked,true);
  }
  const unheld=await mutate(r,'none',false);assert.equal(unheld.blocked,false,'explicit unhold may open the current worker');
  assert.deepEqual(Object.keys(r.state.researchEntryMutation).sort(),['blocked','pending']);assert.equal(r.state.researchEntryMutation.pending,true);assert.equal(r.state.researchEntryMutation.blocked,true);
});

test('legacy false/false and malformed durable records require fresh acknowledgement after restart',async()=>{
  for(const saved of [{pending:false,blocked:false,roundKey:'older-round'},{pending:false,blocked:false},null,'invalid']){
    const r=rig();r.state.researchEntryMutation=saved;
    const view=await r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:r.state.observation.roundKey});assert.equal(view.blocked,true);
    await r.invoke({type:'AUTO_ARM',limits:r.limits});await r.tick();assert.equal(r.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
    const recovered=await mutate(r,'none',false);assert.equal(recovered.confirmed,true);assert.equal(recovered.blocked,false);
  }
});
for(const [read,prepares,commits]of [[0,1,1],[2,0,0],[3,1,0]])test('late authoritative entry read fences a hold at private READ '+read,async()=>{
  const r=rig();assert.equal((await r.invoke({type:'AUTO_ARM',limits:r.limits})).state,'armed');r.changeAt(read);await r.tick();
  assert.equal(r.events.filter(e=>e.event==='PREPARE').length,prepares);assert.equal(r.events.filter(e=>e.event==='COMMIT').length,commits);
});
test('reported entry during the final private await blocks COMMIT using real Proposals',async()=>{
  const r=rig();await r.invoke({type:'AUTO_ARM',limits:r.limits});r.changeAt(3,()=>r.setEntry({roundKey:r.state.observation.roundKey,state:'filled',hold:true,origin:'user',researchRunning:true,asOf:iso(T)}));
  await r.tick();assert.equal(r.events.filter(e=>e.event==='PREPARE').length,1);assert.equal(r.events.filter(e=>e.event==='COMMIT').length,0);
});
for(const read of [2,3])test('entry acknowledgement is acquired after a delayed provider response '+read,async()=>{
  const r=rig();let calls=0,release,entered;
  const gate=new Promise(resolve=>release=resolve),reached=new Promise(resolve=>entered=resolve);
  r.readHook(async()=>{if(++calls===read){entered();await gate;}});
  await r.invoke({type:'AUTO_ARM',limits:r.limits});const tick=r.tick();await reached;await new Promise(setImmediate);
  r.setEntry({roundKey:r.state.observation.roundKey,state:'unknown',hold:true,origin:'user',researchRunning:true,asOf:iso(T)});
  release();await tick;assert.equal(r.events.filter(e=>e.event==='PREPARE').length,read===3?1:0);assert.equal(r.events.some(e=>e.event==='COMMIT'),false);
});
for(const change of ['round','session','clock'])test('late entry acquisition preserves '+change+' rejection',async()=>{
  const r=rig();await r.invoke({type:'AUTO_ARM',limits:r.limits});r.changeAt(2,()=>{
    r.setEntry({roundKey:r.state.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:iso(T)});
    if(change==='round')r.state.observation.roundKey='changed-round';
    if(change==='session')r.provider.analysisSession.anchorStart=iso(T-900000);
    if(change==='clock')r.advance(3000);
  });await r.tick();assert.equal(r.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
});
