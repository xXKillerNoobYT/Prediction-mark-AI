'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const Module=require('node:module');
const {createHistory}=require('../companion/market-context.cjs');
const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {emptyState}=require('../companion/incident-store.cjs');
const Proposals=require('../extension/proposals.js');
const PublicRecords=require('../extension/public-records.js');

// Load the same offline fixture as the worker tests without registering their tests.
// The worker, workflow, safety supervisor and provider state machines run unchanged.
function loadFixture(){
  const file=require.resolve('./own-entry-background.test.cjs');
  const m=new Module(file,module);
  m.filename=file;
  m.paths=Module._nodeModulePaths(__dirname);
  const load=m.require.bind(m);
  m.require=id=>id==='node:test'?()=>{}:load(id);
  m._compile(fs.readFileSync(file,'utf8')+'\nmodule.exports={manualBuyCycle,fixture,targetStart,targetRequest};',file);
  return m.exports;
}
const {manualBuyCycle,fixture,targetStart,targetRequest:baseRequest}=loadFixture();
// Keep the warning and trigger above the EV 5 positive-net case even when
// the shared fixture uses a lower threshold for unrelated order tests.
const targetRequest={...baseRequest,limits:{...baseRequest.limits,minRating:7}};

function fakeForecast(side){
  return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:0.001,input_tokens:100},answers:{
    action:{type:'choice',choice:side,confidence:.9,probabilities:{WAIT:.05,YES:.05,NO:.05,[side]:.9}},
    settlement_yes:{type:'noul',noul:side==='YES'?.85:.1},
    strength:{type:'score',score:9,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===9?1:0]))},
  }}));
}

async function joined(side,cycles,initialFault){
  const f=await manualBuyCycle(side,cycles,initialFault);
  const currentAt=targetStart+60000;
  let now=currentAt-cycles*900000;
  const old=fixture({marketAt:now});
  const connection={connected:true,generation:'fixture',instanceId:'owned-worker',hardDisconnectSequence:0};
  let stored=emptyState();
  const supervisor=createSafetySupervisor({now:()=>now,store:{
    supported:true,load:()=>structuredClone(stored),save:value=>{stored=structuredClone(value);},
  }});
  const snapshot=state=>PublicRecords.snapshot(state.observation,state.spot,false,'recording',now);
  const original=supervisor.observe({connection,snapshot:snapshot(old.state),executionUncertain:true,
    executionIssueRound:old.state.observation.roundKey});
  now=currentAt;
  const safety=()=>supervisor.observe({connection,snapshot:snapshot(f.state),executionUncertain:null});
  assert.equal(safety().boundPriorExecution,true);
  const scopes=[],controls=[],history=createHistory();
  const scope=(proof,refused)=>{
    const ok=supervisor.scopePriorOrderStart(proof,f.state.observation,true,refused);
    scopes.push({proof,ok});
    return ok;
  };
  const cost=f.provider.runningCostEstimate;
  const provider=createProviderSession({now:()=>now,getSafety:safety,getObserverConnection:()=>connection,
    getRunningCost:()=>cost,getContext:settings=>history.packet(f.state.observation,f.state.spot,now,settings),
    scopePriorOrderStart:scope,getEligibility:()=>({state:'none',hold:false}),
    appendForecast:()=>{},fetchImpl:async()=>fakeForecast(side)});
  provider.configure({key:'synthetic-offline-key',commandId:1});
  const settings=provider.status().settings;
  provider.updateSettings({...settings,decisionCosts:{...settings.decisionCosts,settlementFeeCents:0}});
  const sync=()=>{
    const status=provider.status();
    Object.assign(f.provider,structuredClone(status));
    return status;
  };
  sync();
  const send=f.context.fetch;
  const reply=(body,status=200)=>new Response(JSON.stringify(body),{status});
  f.context.fetch=async(url,options={})=>{
    const body=options.body&&JSON.parse(options.body);
    if(url.endsWith('/provider/status'))return reply(sync());
    if(url.endsWith('/provider/settings'))return reply(provider.updateSettings(body));
    if(url.endsWith('/safety/prior-order-start')){
      const s=provider.status();
      if(s.manualRatingsPause||s.running||s.requestInFlight||s.analysisResumePending||s.forecastRefreshPending)return reply(safety(),409);
      const ok=scope(body);
      sync();
      return reply(safety(),ok?200:409);
    }
    if(url.endsWith('/provider/control')){
      controls.push(body);
      const result=provider.control(body);
      sync();
      if(body.action==='start'&&result.running&&result.purpose!=='ratings_only'){
        await f.capture();
        await provider.tick();
        return reply(sync());
      }
      return reply(result);
    }
    return send(url,options);
  };
  async function freshPair(ask=37){
    now+=1000;
    f.moveTo(fixture({feed:'target',marketAt:now}));
    f.offer(side,ask);
    sync();
    await f.capture();
  }
  return {f,provider,original,scopes,controls,freshPair,supervisor};
}

for(const [side,cycles] of [['YES',1],['NO',8]]){
  // With a 50% payout ceiling, 2¢ entry fee and 2¢ exit reserve, these
  // asks leave +40¢, +1¢ and exactly zero per contract. EV 5 alone cannot
  // distinguish a profitable Manual entry from break-even.
  for(const [ask,net,score,eligible] of [[6,40,10,true],[45,1,5,true],[46,0,5,false]])
  test('DEC25 joint Manual refreshes on a fresh ticket with no click / '+side+' / '+ask+' cents',async()=>{
    const {f,provider,original,scopes,controls,freshPair,supervisor}=await joined(side,cycles,'unverified');
    const prior=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    const start=await f.call(targetRequest);
    assert.equal(start.purpose,'ratings_only',JSON.stringify(start));
    assert.equal(scopes.length,0);
    f.broker.ticket={verified:true,stage:'ENTRY'};
    await freshPair(ask);
    await f.call({type:'WORKFLOW_STATUS'});
    const checks=controls.filter(c=>c.action==='recheck_manual_entry');
    assert.equal(checks.length,1);
    assert.equal(checks[0].mode,'manual');
    assert.equal(checks[0].deadline,start.deadline);
    assert.equal(scopes.length,1);
    assert.equal(scopes[0].proof.incidentId,original.incidentId);
    assert.equal(scopes[0].proof.currentEntryAudit.schema,'manual-current-entry-audit/v1');
    assert.equal(scopes[0].ok,true);
    assert.equal(supervisor.status().state,'healthy');
    assert.equal(provider.status().forecastRefreshPending,true);
    await freshPair(ask);
    assert.equal((await provider.tick()).status,'forecast_recorded');
    const resumed=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(resumed.state,'running',JSON.stringify(resumed));
    assert.equal(resumed.purpose,undefined);
    assert.equal(resumed.mode,'manual');
    assert.equal(resumed.remainingCycles,3);
    assert.equal(resumed.limits.minRating,7);
    assert.equal(resumed.deadline,start.deadline);
    assert.equal(resumed.automatic.state,'disarmed');
    const view=await f.call({type:'privateTicket',event:'READ'});
    assert.equal(view.executionBook.currentRound.initialBuyBlockedReason,null);
    const status=provider.status();
    const model=Proposals.build({forecast:status.lastForecast,observation:f.state.observation,spot:f.state.spot,
      running:true,jevRunning:status.running,privateContext:view.snapshot,executionBook:view.executionBook,
      collectorCommandId:1,tabId:1,orderSizing:f.state.orderSizing,entry:{state:'none',hold:false},
      entryMode:resumed.mode,threshold:resumed.limits.minRating,runningCostEstimate:status.runningCostEstimate,
      settlementFeeCents:status.settings.decisionCosts.settlementFeeCents},Date.parse(f.state.observation.observedAt));
    const buy=model.sides[side].find(p=>p.action==='BUY');
    assert.equal(buy.valuationLimitCents,ask);
    assert.equal(buy.quantity,1);
    assert.equal(buy.exitFeeReserveCents,2);
    assert.equal(buy.entryTradingNetCents,net);
    assert.equal(buy.strength,score);
    assert.equal(buy.eligible,eligible,JSON.stringify(buy.reasons));
    if(eligible)assert.equal(buy.limits.recommendedCents,ask);
    assert.equal(scopes.length,1);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,prior);
    assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
    assert.equal(f.clicks(),0);
    await f.call({type:'WORKFLOW_STOP'});
  });

  test('DEC25 joint explicit Auto start has its own prior-market proof / '+side,async()=>{
    const {f,scopes,original,supervisor}=await joined(side,cycles);
    const start=await f.call({...targetRequest,mode:'auto'});
    assert.deepEqual(scopes.map(s=>s.proof.currentEntryAudit?.schema),['auto-current-entry-audit/v1']);
    assert.equal(scopes[0].proof.incidentId,original.incidentId);
    assert.equal(scopes[0].ok,true);
    assert.equal(supervisor.status().state,'healthy');
    assert.equal(start.state,'running',JSON.stringify(start));
    assert.equal(start.mode,'auto');
    assert.equal(start.automatic.state,'armed');
    assert.equal(start.automatic.limits.minRating,7);
    assert.equal(f.clicks(),0);
    await f.call({type:'WORKFLOW_STOP'});
  });
}

test('DEC25 joint a Manual refresh cannot authorize Auto with a substituted proof',async()=>{
  const {f,provider,supervisor,original,scopes,freshPair}=await joined('YES',1,'unverified');
  const start=await f.call(targetRequest);
  assert.equal(start.purpose,'ratings_only');
  const send=f.context.fetch;
  let refusal=null;
  f.context.fetch=async(url,options={})=>{
    if(!url.endsWith('/provider/control'))return send(url,options);
    const body=JSON.parse(options.body);
    if(body.action!=='recheck_manual_entry')return send(url,options);
    body.mode='auto';
    body.priorOrderStart.currentEntryAudit.schema='auto-current-entry-audit/v1';
    const result=await send(url,{...options,body:JSON.stringify(body)});
    refusal=(await result.clone().json()).promotionRefusal;
    return result;
  };
  f.broker.ticket={verified:true,stage:'ENTRY'};
  await freshPair();
  const status=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(refusal,'promotion_proof_mismatch');
  assert.equal(scopes.length,0);
  assert.equal(supervisor.status().incidentId,original.incidentId);
  assert.equal(provider.status().purpose,'ratings_only');
  assert.equal(status.automatic.state,'disarmed');
  assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
  assert.equal(f.clicks(),0);
  await f.call({type:'WORKFLOW_STOP'});
});
