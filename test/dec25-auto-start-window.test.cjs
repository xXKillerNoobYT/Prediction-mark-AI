
'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createProviderSession}=require('../companion/provider-session.cjs');
const start=Date.parse('2026-12-25T15:00:00.000Z'),iso=ms=>new Date(ms).toISOString();
const quarter=900000;
function providerFixture(limit=3,resumeScope){
  let time=start+quarter+1000;
  const control={action:'start',newSession:true,commandId:2,...(limit?{autoContinuation:true}:{}),
    autoStartWindow:{requestedAt:start+60000,anchorStart:iso(start),deadline:limit?iso(start+limit*quarter):null,limit}};
  const capture={status:'paired',generation:'observer',cycleId:10,capturedAt:iso(time)};
  const safety={state:'healthy',ready:true,resumeAvailable:true,incidentId:null,observerInstanceId:'worker',observerGeneration:'observer'};
  let trust=true,calls=0;
  const provider=createProviderSession({now:()=>time,getSafety:()=>safety,resumeSafety:id=>resumeScope?resumeScope(safety,id):true,getContext:()=>({current:{liveUsable:true,usable:true,observation:{
    roundKey:'synthetic',window:{start:iso(time-time%quarter),end:iso(time-time%quarter+quarter)},acquisition:capture
  }}}),ratingsPublishReady:()=>trust,appendForecast(){},fetchImpl:async()=>{calls++;throw Error('unexpected request');}});
  provider.configure({key:'synthetic-offline-only',commandId:1});
  provider.updateSettings({roundLimit:limit});
  return {provider,control,time:at=>{time=at;capture.capturedAt=iso(at);},capture,safety,calls:()=>calls,untrust:()=>{trust=false;}};
}

for(const limit of [3,0])test('ARM provider preserves original '+(limit?'finite':'unlimited')+' window across pre-admission rollover',()=>{
  const f=providerFixture(limit);
  try{
    const status=f.provider.control(f.control);
    assert.equal(status.running,true);
    assert.equal(status.analysisSession.anchorStart,iso(start));
    assert.equal(status.analysisSession.deadline,limit?iso(start+3*quarter):null);
    assert.equal(status.analysisSession.elapsedWindows,2);
    assert.equal(f.calls(),0);
    f.provider.control({action:'stop',commandId:3});
    assert.equal(f.provider.control(f.control).running,false);
  }finally{f.provider.stop();}
});

for(const fault of ['deadline','different anchor','manual','unknown generation','untrusted capture','wrong limit'])test('ARM provider refuses '+fault+' at admission',()=>{
  const f=providerFixture();
  try{
    if(fault==='deadline')f.time(start+3*quarter);
    if(fault==='different anchor')f.control.autoStartWindow.anchorStart=iso(start+quarter);
    if(fault==='manual'){delete f.control.autoContinuation;f.control.manualContinuation=true;}
    if(fault==='unknown generation')f.capture.generation='other';
    if(fault==='untrusted capture')f.untrust();
    if(fault==='wrong limit')f.control.autoStartWindow.limit=2;
    try{f.provider.control(f.control);}catch{}
    assert.equal(f.provider.status().running,false);
    assert.equal(f.calls(),0);
  }finally{f.provider.stop();}
});

const fs=require('node:fs'),vm=require('node:vm');
const event='https://robinhood.com/events/btc-synthetic',spotUrl='https://robinhood.com/crypto/BTC';
async function drainUntil(condition){
  for(let n=0;n<100&&!condition();n++)await new Promise(setImmediate);
  assert.ok(condition(),'synthetic worker did not advance');
}
function workerFixture(limit,previous='stopped'){
  let now=start+quarter-10000,listener,workflowState={state:previous,mode:'manual',stopPending:false,recoveryPending:false,automatic:{state:'disarmed'}};
  const issued=[],requestIds=[],timers=[],state={enabled:true,eventTabId:1,spotTabId:2,collectorCommandId:7,collectorReadyCommandId:7,observation:{sourceUrl:event}};
  const tabs={1:{url:event},2:{url:spotUrl}};
  let bus=null, ticket=null;
  const before=now,Clock=class extends Date{constructor(...a){super(...(a.length?a:[now]));}static now(){return now;}};
  const workflow={
    status:()=>workflowState,publicStatus:()=>workflowState,refresh:async()=>workflowState,
    stop:async()=>workflowState={...workflowState,state:'stopped',reason:'user_stopped'},
    async start(options,purpose,_recovered,_feed,proof){
      issued.push({options,purpose,window:proof.autoStartWindow});
      workflowState={...workflowState,state:'running',mode:'auto',reason:null,deadline:proof.autoStartWindow?.deadline??null};
      return workflowState;
    }
  };
  const chrome={storage:{local:{async get(keys){return Object.fromEntries([keys].flat().map(k=>[k,state[k]]));},
    async set(patch){Object.assign(state,patch);}},onChanged:{addListener(){}}},runtime:{id:'fixture',
    getURL:page=>'chrome-extension://fixture/'+page,onMessage:{addListener(fn){listener=fn;}}},
    tabs:{get:async id=>tabs[id],query:async()=>[],async sendMessage(id,request){requestIds.push(request.type);
      return {status:'ready',role:id===1?'event':'spot',sourceUrl:tabs[id].url,collectorCommandId:state.collectorCommandId,documentId:'doc-'+id};}}};
  const fixture={window:()=>now-now%quarter,
    setTransport(generation,seq,hard,at){bus={connected:true,instanceId:'fixture-worker',generation,disconnectSequence:seq,hardDisconnectSequence:hard,
      lastDisconnectReason:seq===5?null:'capture_ack_timeout',lastDisconnectedAt:at==null?null:iso(at)};},
    proof(state){if(!state.observation?.acquisition||state.observationBinding.collectorCommandId!==state.collectorCommandId)return null;
      return {observation:state.observation,binding:{...state.observationBinding,contractFingerprint:state.observation.roundKey}};},
    ticket:()=>ticket};
  fixture.setTransport('original',5,1);
  const c=vm.createContext({chrome,Date:Clock,crypto:{randomUUID:()=> 'fixture-worker'},AbortSignal,
    Market:{publicEventUrl:url=>url===event,settlementFamily:()=> 'closing_brti_at_least_target'},PublicRecords:{snapshot:o=>({liveUsable:!!o?.acquisition})},
    AutoSession:{validLimits:()=>true,create:()=>({status:()=>({state:'disarmed'}),disarm(){}})},WorkflowSession:{create:()=>workflow},WebSocket:function(){},
    setTimeout(fn,ms){if(ms===500||ms===200){timers.push(fn);return;}const timer=setTimeout(fn,ms);timer.unref();return timer;},clearTimeout,
    fetch:async url=>{if(!url.endsWith('/snapshot'))throw Error('unexpected request '+url);return Response.json({observerConnection:bus});},fixture});
  const code=fs.readFileSync(require.resolve('../extension/background.js'),'utf8');
  vm.runInContext(code+`
    observerSocket={readyState:1};
    connectionGeneration='original';
    entryMarketProof=fixture.proof;
    requestPrivate=async()=>fixture.ticket();
    manualTargetTicket=snapshot=>snapshot?.verified===true;
    stalledHub=()=>false;
    globalThis.setTransport=(generation,open=true)=>{
      connectionEpoch++;
      connectionGeneration=generation;
      observerSocket=open?{readyState:1}:null;
    };
    globalThis.waiting=()=>pendingWorkflowStart?.task;
  `,c);
  const call=message=>new Promise(resolve=>listener(message,{id:'fixture',url:'chrome-extension://fixture/sidepanel.html'},resolve));
  const request={type:'WORKFLOW_START',mode:'auto',cycleLimit:limit,requireStopped:true,limits:{roundLimit:limit}};
  const tick=async when=>{now=when;await drainUntil(()=>timers.length>0);timers.shift()();await new Promise(setImmediate);};
  const pair=generation=>{const round=fixture.window(),key='synthetic-'+round;
    state.observation={sourceUrl:event,roundKey:key,window:{start:iso(round),end:iso(round+quarter)},
      acquisition:{generation,cycleId:11,capturedAt:iso(now)}};
    state.observationBinding={roundKey:key,collectorCommandId:7,eventTabId:1,sourceUrl:event};
    state.spot={observedAt:iso(now)};
  };
  return {issued,call,request,state,now:()=>now,before,tick,pair,waitTick:()=>drainUntil(()=>timers.length>0),jump(at){now=at;},waiting:()=>c.waiting(),ticket(value){ticket=value;},
    setTransport(generation,seq,hard,at){fixture.setTransport(generation,seq,hard,at);c.setTransport(generation);}};
}

for(const [fault,limit] of [['resume',3],['unlimited',0],['Stop',3],['disarm',3],['hard reconnect',3],['changed command',3],['uncertain action',3],['zero',1],['clock backwards',3]])test('ARM worker single pending Start '+fault,async()=>{
  const w=workerFixture(limit),pending=await w.call(w.request);
  assert.equal(pending.state,'starting',JSON.stringify(pending));
  assert.equal(pending.autoStartPending,true);
  assert.equal(pending.automatic.state,'disarmed');
  assert.equal(pending.deadline,limit?iso(start+quarter*limit):null);
  assert.equal(w.issued.length,0);
  const task=w.waiting(),request2=await w.call(w.request);
  assert.equal(request2.deadline,pending.deadline);
  if(fault==='Stop')await w.call({type:'WORKFLOW_STOP'});
  if(fault==='disarm')await w.call({type:'AUTO_DISARM'});
  const lost=w.before+5000;
  const cancelled=fault==='Stop'||fault==='disarm';
  if(!cancelled&&fault!=='clock backwards'){
    await w.tick(lost);
    w.setTransport('new',6,fault==='hard reconnect'?2:1,lost);
  }
  if(fault==='changed command')w.state.collectorCommandId=8;
  const later=start+quarter+1000;
  if(fault==='resume'||fault==='unlimited'){
    await w.tick(later);
    w.pair('original');
    await w.tick(later+1000);
    assert.equal(w.issued.length,0);
    w.pair('new');
    await w.tick(later+2000);
    assert.equal(w.issued.length,0,'missing ticket does not start Jev or Auto');
    w.ticket({snapshot:{verified:true,ticket:{verified:true},binding:{tabId:1,documentId:'doc-1',collectorCommandId:7,
      roundKey:w.state.observation.roundKey,sourceUrl:event,contractFingerprint:w.state.observation.roundKey}}});
    w.pair('new');
    await w.tick(later+3000);
    const result=await task;
    assert.equal(w.issued.length,1);
    assert.deepEqual({...w.issued[0].window},{requestedAt:w.before,anchorStart:iso(start),deadline:pending.deadline,limit});
    assert.equal(result.state,'running');
  }else{
    if(fault==='uncertain action'){
      await w.tick(later);
      w.pair('new');
      w.ticket({order:{kind:'UNKNOWN'}});
      await w.tick(later+1000);
    }else await w.tick(fault==='clock backwards'?w.before-1:later);
    await task;
    assert.equal(w.issued.length,0);
    const status=await w.call({type:'WORKFLOW_STATUS'});
    assert.equal(status.autoStartPending,undefined);
    if(fault==='zero'){
      assert.equal(status.state,'completed');
      assert.equal(status.remainingCycles,0);
    }
  }
});

const Workflow=require('../extension/workflow-session.js');
for(const fault of ['none','expiry before dispatch','different returned anchor'])test('ARM handoff binds actual workflow and provider '+fault,async()=>{
  const f=providerFixture(),controls=[],window=f.control.autoStartWindow,at=start+quarter+1000;
  let now=at,armed=0,automatic={state:'disarmed'};
  const flow=Workflow.create({now:()=>now,readProvider:()=>f.provider.status(),configureProvider:settings=>f.provider.updateSettings(settings),
    pauseActions:async()=>{
      if(fault==='expiry before dispatch'&&controls.length===0){now=Date.parse(window.deadline);f.time(now);}
      return true;
    },
    controlProvider:body=>{
      controls.push(body);
      const status=f.provider.control({...body,commandId:controls.length+1});
      if(body.action!=='start')return status;
      return {...status,estimateValidity:{forecastCurrent:true},
        ...(fault==='different returned anchor'?{analysisSession:{...status.analysisSession,anchorStart:iso(start+quarter)}}:{})};
    },
    automatic:{status:()=>automatic,disarm:reason=>{automatic={state:'disarmed',reason};},arm:()=>{armed++;return automatic={state:'armed'};}}});
  try{
    const result=await flow.start({mode:'auto',cycleLimit:3,requireStopped:true,limits:{...Workflow.defaults,roundLimit:3}},null,null,null,{
      autoStartWindow:window,current:()=>true,verify:async()=>true,accepts:()=>true
    });
    assert.equal(result.deadline,window.deadline);
    assert.equal(armed,fault==='none'?1:0);
    if(fault==='expiry before dispatch'){
      assert.equal(controls.some(v=>v.action==='start'),false);
      assert.equal(result.remainingCycles,0);
    }else{
      assert.equal(controls.filter(v=>v.action==='start').length,1);
      assert.deepEqual(controls[0].autoStartWindow,window);
    }
    assert.equal((await f.provider.status()).running,fault==='none');
  }finally{f.provider.stop();}
});

test('ARM advisory fallback preserves the confirmed window without continuation authority',()=>{
  const f=providerFixture();
  try{
    Object.assign(f.safety,{state:'paused',ready:false,resumeAvailable:false,incidentId:'prior',ratingsOnlyReady:true,persistence:'durable',
      reasons:['execution_uncertain'],ratingsOnlyMarket:{roundKey:'synthetic',start:iso(start+quarter),end:iso(start+2*quarter),
        capturedAt:f.capture.capturedAt,boundary:false}});
    const {autoContinuation,...base}=f.control;
    const result=f.provider.control({...base,purpose:'ratings_only',ratingsIncidentId:'prior',observerGeneration:'observer'});
    assert.equal(result.running,true);
    assert.equal(result.purpose,'ratings_only');
    assert.equal(result.analysisSession.deadline,base.autoStartWindow.deadline);
    assert.equal(result.analysisSession.elapsedWindows,2);
    assert.equal(result.recommendation,null);
    assert.equal(f.calls(),0);
  }finally{f.provider.stop();}
});

test('ARM rejects an untrusted pair before mutating a resumable incident',()=>{
  let acknowledgements=0;
  const f=providerFixture(3,(safety,id)=>{
    assert.equal(id,'held-original');
    acknowledgements++;
    Object.assign(safety,{state:'healthy',ready:true,incidentId:null});
    return true;
  });
  try{
    Object.assign(f.safety,{state:'paused',ready:false,incidentId:'held-original',resumeAvailable:true});
    f.untrust();
    const status=f.provider.control({...f.control,acknowledgedIncidentId:'held-original'});
    assert.equal(status.running,false);
    assert.equal(status.safety.incidentId,'held-original');
    assert.equal(acknowledgements,0);
    assert.equal(f.calls(),0);
  }finally{f.provider.stop();}
});

for(const fault of ['split_action','wrong document','wrong round','split_book'])test('ARM deferred current ticket '+fault,async()=>{
  const w=workerFixture(3),pending=await w.call(w.request),task=w.waiting();
  assert.equal(pending.autoStartPending,true);
  w.pair('original');
  const key=w.state.observation.roundKey;
  const binding={tabId:1,documentId:fault==='wrong document'?'other-document':'doc-1',
    collectorCommandId:7,roundKey:fault==='wrong round'?'other-round':key,sourceUrl:event,contractFingerprint:key};
  const verified=fault.startsWith('wrong');
  w.ticket({snapshot:{verified,ticket:{verified,...(!verified?{identityReason:fault}:{})},binding}});
  await w.tick(w.before+2000);
  assert.equal(w.issued.length,0,'deferred Start must await a verified current ticket');
  if(fault==='split_book'){
    const wait=await w.call({type:'WORKFLOW_STATUS'});
    assert.equal(wait.autoStartPending,true);
    w.ticket({snapshot:{verified:true,ticket:{verified:true},binding}});
    await w.tick(w.before+3000);
    assert.equal((await task).state,'running');
    assert.equal(w.issued.length,1);
  }else{
    const result=await task;
    assert.equal(result.status,'app_entry_blocked');
    assert.equal(result.reason,'private_identity_unverified');
  }
});

for(const stop of [false,true])test('ARM deferred expiry replaces a completed Manual '+(stop?'until explicit Stop':'with Auto zero'),async()=>{
  const w=workerFixture(1,'completed'),pending=await w.call(w.request),task=w.waiting();
  assert.equal(pending.autoStartPending,true);
  assert.equal(pending.mode,'auto');
  const end=start+quarter+1000;
  await w.waitTick();
  w.jump(end);
  const terminal=await w.call({type:'WORKFLOW_STATUS'});
  assert.equal(terminal.state,'completed');
  assert.equal(terminal.mode,'auto');
  assert.equal(terminal.remainingCycles,0);
  if(stop)await w.call({type:'WORKFLOW_STOP'});
  await w.tick(end);
  await task;
  const final=await w.call({type:'WORKFLOW_STATUS'});
  assert.equal(final.state,stop?'stopped':'completed');
  assert.equal(final.reason,stop?'user_stopped':'countdown_complete');
  assert.equal(final.mode,stop?'manual':'auto');
  if(!stop)assert.equal(final.remainingCycles,0);
  assert.equal(w.issued.length,0);
});
