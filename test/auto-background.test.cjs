const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const AutoPolicy=require('../extension/auto-policy.js');
const AutoSession=require('../extension/auto-session.js');
const WorkflowSession=require('../extension/workflow-session.js');
const Public=require('../extension/public-records.js'),Market=require('../extension/market.js'),Proof=require('../extension/public-settlement-proof.js');
const Proposals=require('../extension/proposals.js'),OwnOrders=require('../extension/own-orders.js'),OwnExecution=require('../extension/own-execution.js');
const OwnOrderReceipt=require('../extension/own-order-receipt.js');
const {sanitizeIdentity}=require('../companion/public-settlement.cjs');
const T=Date.parse('2026-11-16T01:01:00Z'),iso=n=>new Date(n).toISOString();
function rig({workflowWrites=false,settlement=false,manualBuy=false,respond=null,heartbeat=false,coldStart=false,pairOnStart=true,observerSession=null,collectorGate=null,timers=null,startupTransport=false,workflowFetch=null,buildProposals=null,onProposalBuild=null,lossProof=proof=>proof}={}){
  let listener,providerReads=0,entryReads=0,events=[],changes,order={kind:'IDLE'},now=T,liveUsable=true,pauseReply=null;const writes=[];
  let tabReadHook=null,nativeReplyHook=null,storageReadHook=null,updateTab;
  let executionBook=null;
  const binding={tabId:1,documentId:'synthetic',collectorCommandId:1,roundKey:'round',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'};
  const quotes={YES:{status:'fresh',bidStatus:'fresh',askStatus:'fresh',bid:40,ask:42},NO:{status:'fresh',bidStatus:'fresh',askStatus:'fresh',bid:57,ask:59}};
  const state={enabled:true,jevRunning:true,safetyState:'healthy',eventTabId:1,spotTabId:2,collectorCommandId:1,collectorReadyCommandId:1,observationBinding:{...binding,eventTabId:1},
    observation:{roundKey:'round',sourceUrl:binding.sourceUrl,window:{start:iso(T-60000),end:iso(T+840000)}},spot:{},orderSizing:{}};
  if(coldStart)Object.assign(state,{enabled:false,eventTabId:null,spotTabId:null,collectorReadyCommandId:null,observationBinding:null});
  const account={binding,observedAt:iso(T),position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,
    pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}};
  const p={...binding,id:'decision',action:'BUY',side:'YES',eligibilityScope:'verified-private-context',validFrom:T,eligible:true,publicInputsReady:true,entryTradingNetCents:36,entryPlanningNetCents:34,quantity:1,limits:{recommendedCents:40},probability:.8,
    strength:8,scenarioEdgeCents:38,inputFingerprint:'input',inputAsOf:iso(T),expiresAt:iso(T+15000)};
  const provider={configured:true,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,estimateValidity:{forecastCurrent:true},settings:{intervalSeconds:5,screenshotEnabled:false,missingScanThreshold:2,roundLimit:4},runningCostEstimate:{status:'assumed',value:2,roundStart:iso(T-60000),asOf:iso(T-60000)},running:true,safety:{ready:true,state:'healthy',observerInstanceId:'worker-1'},lastForecast:{},analysisSession:{phase:'active',anchorStart:iso(T-60000),
    deadline:iso(T+3540000),limit:4,elapsedWindows:1}};
  let proofReply=()=>({status:'unknown',reason:'settlement_pending'});const proofRequests=[];
  if(settlement||manualBuy){
    if(settlement)binding.sourceUrl='https://robinhood.com/events/btc-synthetic';
    const sourceUrl=binding.sourceUrl,title='BTC 15 min · 8:00–8:15 PM EST';
    const condition="If the simple average of the sixty seconds of CF Benchmarks' BRTI before 8:15 PM EST on Nov 15, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 8:00 PM EST on November 15, 2026, then the market resolves to Yes.";
    const terms=Market.parseAbout('Will the price of Bitcoin be at or above the $100.00 target price? '+condition,title,null);
    const roundKey=Market.roundKey(terms.window,terms.threshold,sourceUrl);
    const evidence={kind:'companion-public-book',sourceUrl,roundKey,eventId:'11111111-1111-4111-8111-111111111111',instrumentId:'22222222-2222-4222-8222-222222222222',symbol:'KXBTC15M-26NOV152015-15',
      sourceUpdatedAt:iso(T-100),receivedAt:iso(T-50),validatedAt:iso(T),identityVerifiedAt:iso(T),metadataReceivedAt:iso(T-10),quoteState:'active'};
    state.observation=Public.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:iso(T),
      sourceHealth:{sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T-100)},pairs:['YES','NO'].map(side=>({side,threshold:'100.00',condition:'or above',bid:manualBuy?(side==='YES'?14:83):40,ask:manualBuy?(side==='YES'?16:85):42,
        observedAt:iso(T-100),thresholdProvenance:'About',provenance:'companion-public-book',quoteEvidence:evidence}))});
    Object.assign(binding,{roundKey,contractFingerprint:Public.contractFingerprint(state.observation)});
    state.observationBinding={...binding,eventTabId:1};Object.assign(p,binding);
    if(manualBuy){
      state.orderSizing=require('../extension/order-sizing.js').normalize();
      state.spot={price:'$101.00',observedAt:iso(T),lastReadAt:iso(T),lastSourceUpdateAt:iso(T-100),sourceStatus:'fresh'};
      state.observation.acquisition={generation:'fixture',cycleId:1,capturedAt:iso(T),eventReadAt:iso(T),spotReadAt:iso(T),pairSkewMs:0,status:'paired'};
      provider.lastForecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',probabilityYes:.85,strength:9,
        inputObservation:{...state.observation,spotContext:state.spot},inputAsOf:iso(T),expiresAt:iso(T+5000),
        roundKey,contractFingerprint:binding.contractFingerprint,inputFingerprint:Public.marketFingerprint(state.observation,state.spot)};
    }
    assert.ok(Proof.captureIdentity(state.observation,binding,T),'the fixture must supply real public original identity');
  }
  function manualProposal(){
    const {observation,spot,orderSizing}=state;
    const [scenario]=AutoPolicy.buildScenarios({forecast:provider.lastForecast,observation,spot,orderSizing,running:true,
      position:{state:'none'},entryMode:'manual',executionBook:{scope:'app-owned-entry'}},now).sides.YES;
    assert.equal(scenario.publicInputsReady,true);
    assert.ok(scenario.strength>=limits.minRating,JSON.stringify({strength:scenario.strength,reasons:scenario.reasons}));
    Object.assign(p,scenario,binding,{validFrom:Date.parse(scenario.inputAsOf),validUntil:Date.parse(scenario.expiresAt)});
    return {...p};
  }
  const reply=()=>({snapshot:structuredClone(account),order:structuredClone(order),status:{kind:'OFF'},
    ...(executionBook?{executionBook:structuredClone(executionBook)}:{})});
  const chrome={storage:{...(observerSession?{session:observerSession}:{}),local:{async get(keys){if(storageReadHook)await storageReadHook(keys);return structuredClone(state);},async set(v){Object.assign(state,v);}},onChanged:{addListener(fn){changes=fn;}}},
    tabs:{async get(id){return {url:id===2?'https://robinhood.com/crypto/BTC':binding.sourceUrl,...(await tabReadHook?.(id)||{})};},
      async query(){return [{id:1,url:binding.sourceUrl},{id:2,url:'https://robinhood.com/crypto/BTC'}];},async sendMessage(id,m){events.push(m);
      if(nativeReplyHook){const value=await nativeReplyHook(m);if(value!==undefined)return value;}
      if(respond?.(m,{account,setOrder:value=>order=value,now:()=>now}))return reply();
      if(m.event==='PREPARE')order={kind:'REVIEW_READY',review:{id:'review',verified:true,binding,action:p.action,side:p.side,quantity:1,
        limitCents:manualBuy?m.proposal.limits.recommendedCents:40,...(manualBuy?{proposalId:m.proposal.id}:{}),feesCents:2,timeInForce:'Good till date',expiration:'Synthetic cutoff',preparedAt:iso(now)}};
      if(m.event==='COMMIT'){
        order={kind:'FILLED',result:{id:'synthetic-receipt-'+p.action,action:p.action==='CLOSE'?'CLOSE':'BUY',side:'YES',quantity:1,limitCents:40,status:'FILLED'}};
        account.position=p.action==='CLOSE'?{state:'none'}:{state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
      }
      if(m.event==='PAUSE'){
        if(pauseReply)return structuredClone(pauseReply);
        order={kind:'PAUSED',reason:'user_pause'};
        return {...reply(),status:{kind:'OFF',reason:'user_pause',generation:1}};
      }
      return reply();}},runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}}};
  class Clock extends Date{constructor(...a){super(...(a.length?a:[now]));}static now(){return now;}}
  chrome.tabs.onUpdated={addListener(fn){updateTab=fn;}};
  // Mock public collection after activation separately from the provider.
  const save=chrome.storage.local.set;
  chrome.storage.local.set=async v=>{
    await save(v);
    if(v.enabled===true&&pairOnStart){
      state.collectorReadyCommandId=state.collectorCommandId;
      state.observationBinding={...binding,eventTabId:state.eventTabId,collectorCommandId:state.collectorCommandId};
    }
  };
  const sendTabMessage=chrome.tabs.sendMessage;
  chrome.tabs.sendMessage=async(id,message,...args)=>message.type==='observerStartupStatus'
    ?{status:'ready',role:id===2?'spot':'event',documentId:'doc-'+id,sourceUrl:id===2?'https://robinhood.com/crypto/BTC':binding.sourceUrl,collectorCommandId:state.collectorCommandId}
    :sendTabMessage(id,message,...args);
  let providerReadHook=null;const sockets=[];let transport=null;
  class Socket{constructor(_url,protocols){this.readyState=1;this.sent=[];this.instanceId=protocols?.[1]?.slice(9);sockets.push(this);}send(value){this.sent.push(JSON.parse(value));}}
  const fixtureAuto={...AutoSession,create(options){
    const runId='synthetic-legacy-auto',ledgerId='synthetic-legacy-ledger';
    let revision=0,orderExposure=0;
    return AutoSession.create({...options,async read(...args){
      const context=await options.read(...args),reply=context?.privateReply,b=reply?.snapshot?.binding;
      if(!b)return context;
      // A native-only resting receipt can still be contained while the optional owned projection is unavailable.
      if(!reply.executionBook&&['PENDING','PARTIALLY_FILLED'].includes(reply.order?.kind))return context;
      // The legacy broker fixture has no companion ledger. Model the owned
      // context and its loss proof at the AutoSession input boundary.
      const book=reply.executionBook||{schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',
        state:'ready',reason:null,ledgerId,revision,validatedAt:now,
        activeRun:{runId,mode:'auto',closedAt:null},
        currentRound:{roundKey:b.roundKey,contractFingerprint:b.contractFingerprint,ownPosition:reply.snapshot.position,ownOrders:reply.snapshot.orders}};
      const active=book.activeRun;
      const lossBudget=active?.mode==='auto'&&active.closedAt===null&&typeof book.ledgerId==='string'&&Number.isSafeInteger(book.revision)
        ?{runId:active.runId,ledgerId:book.ledgerId,revision:book.revision,checkedAt:now,exposureCents:orderExposure}:null;
      return {...context,lossBudget:lossProof(lossBudget),privateReply:{...reply,executionBook:book}};
    },async request(event,proposal,...rest){
      const result=await options.request(event,proposal,...rest);
      if(event==='COMMIT'&&result?.order?.noClickConfirmed!==true&&proposal?.action==='BUY'){
        orderExposure+=proposal.quantity*proposal.limits.recommendedCents+2;
        revision++;
      }
      return result;
    }});
  }};
  const context=vm.createContext({chrome,Date:Clock,Market,AutoSession:fixtureAuto,WorkflowSession,...(manualBuy?{AutoPolicy}:{}),...(heartbeat?{WebSocket:Socket,crypto:require('node:crypto').webcrypto}:{}),PublicSettlementProof:{captureIdentity:Proof.captureIdentity,
    verifyTerminalProof:(identity,response,at)=>Proof.verifyTerminalProof(structuredClone(identity),structuredClone(response),at)},AbortSignal,AbortController,
    setTimeout:timers?.setTimeout||setTimeout,clearTimeout:timers?.clearTimeout||clearTimeout,console,
    OrderSizing:{...require('../extension/order-sizing.js'),fingerprint:()=> 'sizing'},PublicRecords:{snapshot:()=>({liveUsable}),...(startupTransport?{sanitizeObservation:Public.sanitizeObservation}:{}),quoteStatuses:()=>structuredClone(quotes),contractFingerprint:Public.contractFingerprint},
    Proposals:{appContext:Proposals.appContext,reviewedEntryProblem:Proposals.reviewedEntryProblem,build(input){
      onProposalBuild?.(input);
      if(buildProposals)return buildProposals(input,now);
      return {current:!!input.forecast,orders:account.orders,position:account.position,sides:{YES:[{...p,validUntil:p.validUntil??Date.parse(p.expiresAt),eligible:input.entry?.hold===false}],NO:[]}};
    }},
    fetch:async(url,options)=>{
      if(workflowFetch){const intercepted=await workflowFetch(url,options);if(intercepted!==undefined)return intercepted;}
      if(url.endsWith('/public-settlement')){const body=JSON.parse(options.body);proofRequests.push(body);return new Response(JSON.stringify(await proofReply(body)));}
      if(options.method){
        assert.equal(workflowWrites,true,'automatic inspection never writes to companion');
        const body=JSON.parse(options.body);writes.push({url,body});
        if(url.endsWith('/collector')){if(collectorGate)await collectorGate;return new Response(JSON.stringify({status:'waiting'}));}
        if(url.endsWith('/provider/settings')){provider.settings=body;provider.analysisSession.limit=body.roundLimit;}
        else if(url.endsWith('/provider/control')){
          provider.running=body.action!=='stop';if(body.action==='stop'){provider.analysisResumePending=false;provider.forecastRefreshPending=false;}
          if(body.action==='start'&&body.autoStartWindow){
            const {requestedAt,anchorStart,deadline,limit}=body.autoStartWindow;
            assert.equal(anchorStart,iso(Math.floor(requestedAt/900000)*900000));
            assert.equal(deadline,limit===0?null:iso(Date.parse(anchorStart)+limit*900000));
            provider.analysisSession={phase:'active',anchorStart,deadline,limit,elapsedWindows:1+Math.floor((now-Date.parse(anchorStart))/900000)};
          }
          if(body.action==='wait_next_cycle'){provider.state='waiting_for_next_cycle';provider.lastForecast=null;}
        }
        else throw Error('unexpected write route');
        return new Response(JSON.stringify(provider));
      }
      if(startupTransport&&url.endsWith('/snapshot'))return Response.json({observerConnection:transport});
      if(url.endsWith('/provider/status')){providerReads++;if(providerReadHook)await providerReadHook();return new Response(JSON.stringify(provider));}
      if(url.endsWith('/entry')){entryReads++;return new Response(JSON.stringify({roundKey:state.observation.roundKey,state:'none',hold:false}));}
      throw Error('unexpected route');
    }});
  vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),context);
  if(heartbeat)vm.runInContext('collectPaired=async()=>({status:"received",diagnostics:{pairStatus:"paired"}})',context);
  const limits={maxSpendCents:200,maxContracts:2,maxOrders:2,minRating:7,roundLimit:4,runningCostCentsPerOrder:1};
  const invoke=(message,sender={id:'owned',url:'chrome-extension://owned/sidepanel.html'})=>new Promise(resolve=>{
    if(!listener(message,sender,resolve))resolve(null);
  });
  return {invoke,limits,events,writes,provider,account,state,quotes,manualProposal,tabs:chrome.tabs,order:value=>order=value,pauseReply:value=>pauseReply=value,readHook:fn=>providerReadHook=fn,
    privateLookupPending:()=>vm.runInContext('privateRequests.size>0',context),
    health:()=>vm.runInContext('workflow.publicStatus()',context),epochs:()=>vm.runInContext('[ownEpoch,settlementAuthority].join(":")',context),sockets,transport:value=>{transport=value;},
    captureDiagnostics:value=>{context.fixtureCapture=value;vm.runInContext('collectPaired=async()=>({status:"context_invalidated",diagnostics:fixtureCapture})',context);},
    automaticContext:()=>vm.runInContext('automaticContext(false)',context),proposal:p,proofRequests,proofReply:fn=>proofReply=fn,executionBook:value=>{executionBook=value;},
    terminalReply:body=>{const identity=sanitizeIdentity(body.identity);return {status:'settled',identity,proof:{status:'settled',identityFingerprint:identity.fingerprint,
      observedAt:iso(now),resolutionTime:identity.window.end,settlementTime:identity.window.end,value:'100.00',winner:'YES',source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'}};},
    nextCycle:()=>{now=T+840000;Object.assign(binding,{roundKey:'next-round'});account.observedAt=iso(now);account.position={state:'none'};
      Object.assign(state.observation,{roundKey:'next-round',window:{start:iso(now),end:iso(now+900000)}});state.observationBinding.roundKey='next-round';
      provider.analysisSession.elapsedWindows=2;provider.runningCostEstimate={status:'assumed',value:2,roundStart:iso(now),asOf:iso(now)};
      Object.assign(p,{id:'next-entry',roundKey:'next-round',action:'BUY',probability:.8,inputAsOf:iso(now),expiresAt:iso(now+15000)});},
    retained:()=>vm.runInContext('[...privateRounds.values()]',context),changes:()=>changes,reads:()=>({providerReads,entryReads}),advance:ms=>now+=ms,stale:()=>liveUsable=false,fresh:()=>liveUsable=true,
    tick:()=>vm.runInContext('autoSession.tick()',context),status:()=>vm.runInContext('autoSession.status()',context),tabRead:fn=>tabReadHook=fn,nativeReply:fn=>nativeReplyHook=fn,
    updateTab:(id,change)=>updateTab(id,change),invalidateRole:()=>vm.runInContext('invalidatePrivateRole()',context),privateRequest:message=>context.requestPrivate(message),storageRead:fn=>storageReadHook=fn};
}

const pauseAck=()=>({status:{kind:'OFF',reason:'user_pause',generation:2},order:{kind:'PAUSED',reason:'user_pause'}});
const cancelAck=()=>({status:{kind:'OFF',reason:'request_timeout',generation:3},order:{kind:'PAUSED',reason:'request_timeout'}});
const runOptions=r=>({type:'WORKFLOW_START',mode:'auto',cycleLimit:3,limits:{...r.limits,roundLimit:3},requireStopped:true});

test('only the currently prepared native review reaches a fresh proposal evaluation',async()=>{
  const reviews=[];
  const r=rig({onProposalBuild:input=>reviews.push(input.preparedReview)});
  const review={id:'synthetic-review',verified:true,action:'BUY'};
  for(const kind of ['IDLE','REVIEW_READY','UNKNOWN']){
    r.order({kind,review});
    await r.automaticContext();
  }
  assert.deepEqual(reviews,[null,review,null]);
  assert.equal(r.events.some(event=>['PREPARE','COMMIT'].includes(event.event)),false);
});

test('workflow diagnostics classify actual native adapter acknowledgements without public private payloads',async()=>{
  const cases=[
    [{status:{kind:'OFF',reason:'owned_event_tab_unavailable'}},'owned_event_tab_unavailable'],
    [{status:{kind:'PAUSED',reason:'owned_event_tab_changed'}},'owned_event_tab_changed'],
    [{status:{kind:'OFF',reason:'request_timeout',generation:1}},'request_timeout'],
    [{status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}},'ticket_timeout_stop_unconfirmed'],
    [{status:{kind:'OFF',reason:'PRIVATE_CANARY',generation:1},snapshot:{position:'PRIVATE_CANARY'}},'invalid_pause_ack'],
    [{status:{kind:'OFF',reason:'user_pause',generation:1},order:{kind:'UNKNOWN',id:'PRIVATE_CANARY'}},'order_pause_unconfirmed']];
  for(const [reply,code] of cases){
    const r=rig({workflowWrites:true});r.pauseReply(reply);
    const result=await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
    assert.equal(result.reason,'stop_unconfirmed');assert.equal(result.diagnostic.stage,'native_pause');assert.equal(result.diagnostic.code,code);
    assert.equal(result.diagnostic.providerStop,'off');assert.equal(result.diagnostic.nativePause,code);
    assert.doesNotMatch(JSON.stringify(r.health()),/PRIVATE_CANARY|snapshot|orderId|budget|position/);
    assert.deepEqual(r.writes.filter(v=>v.url.endsWith('/provider/control')).map(v=>v.body.action),['stop']);
  }
  const good=rig({workflowWrites:true});assert.equal((await good.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:good.limits})).state,'running');
  assert.equal(good.health().diagnostic,undefined);
});

test('workflow diagnostics distinguish provider HTTP, abort, malformed JSON and unknown errors',async()=>{
  for(const [kind,code] of [['http','http_error'],['abort','timeout'],['json','malformed_reply'],['private','unavailable']]){
    const r=rig({workflowWrites:true,workflowFetch:async url=>{
      if(!url.endsWith('/provider/settings'))return;
      if(kind==='http')return new Response('PRIVATE_CANARY',{status:503});
      if(kind==='abort')throw Object.assign(Error('PRIVATE_CANARY'),{name:'TimeoutError'});
      if(kind==='json')return new Response('{');
      throw Object.assign(Error('PRIVATE_CANARY'),{workflowCode:'PRIVATE_CANARY'});
    }});
    const result=await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
    assert.equal(result.reason,'workflow_start_failed');assert.equal(result.stopPending,false);
    assert.equal(result.diagnostic.stage,'provider_configure');assert.equal(result.diagnostic.code,code);
    assert.equal(result.diagnostic.providerStop,'off');assert.equal(result.diagnostic.nativePause,'acknowledged');
    assert.doesNotMatch(JSON.stringify(r.health()),/PRIVATE_CANARY/);assert.equal(r.writes.some(v=>v.body.action==='start'),false);
  }
});

test('workflow diagnostics actual heartbeat sender stays within the unchanged payload limit',async()=>{
  const r=rig({workflowWrites:true,heartbeat:true});r.pauseReply({status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}});
  await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:20,limits:{...r.limits,roundLimit:20}});
  r.captureDiagnostics({eventResult:'document_changed',spotResult:'context_invalidated',eventSource:'unknown',spotSource:'unknown',pairStatus:'unavailable',
    networkMs:60000,refreshMs:60000,eventCaptureMs:60000,spotCaptureMs:60000,eventAttempts:3,spotAttempts:3,retryRole:'event',rereadRole:'event'});
  const socket=r.sockets[0];socket.onmessage({data:JSON.stringify({type:'collect',generation:'ffffffff-ffff-4fff-8fff-ffffffffffff',cycleId:Number.MAX_SAFE_INTEGER,at:iso(T),jevRunning:false,safety:r.provider.safety})});
  for(let n=0;n<20&&!socket.sent.length;n++)await new Promise(setImmediate);
  assert.equal(socket.sent.length,1);const frame=socket.sent[0];assert.equal(frame.diagnostics.workflow.diagnostic.code,'ticket_timeout_stop_unconfirmed');
  const {workflowHealth}=require('../companion/observer-transport.cjs');assert.deepEqual(workflowHealth(frame.diagnostics.workflow).diagnostic,frame.diagnostics.workflow.diagnostic);
  const worst=structuredClone(frame);Object.assign(worst.diagnostics.workflow.diagnostic,{sequence:Number.MAX_SAFE_INTEGER,elapsedMs:60000,pauseElapsedMs:60000,
    stage:'session_validation',providerStop:'malformed_reply',clock:'reversed'});
  Object.assign(worst.diagnostics.workflow,{state:'completed',reason:'startup_forecast_unavailable',deadline:'2026-11-30T00:15:00.000Z'});
  Object.assign(worst.diagnostics,{eventResult:'context_invalidated',automaticState:'submitting'});worst.status='x'.repeat(40);
  assert.ok(Buffer.byteLength(JSON.stringify(worst))<=1024);assert.ok(Buffer.byteLength(JSON.stringify(frame))<=1024);
  assert.doesNotMatch(JSON.stringify(frame),/snapshot|broker|orderId|accountScope|declaredCap/);
  assert.ok(r.writes.every(v=>!Object.hasOwn(v.body,'diagnostic')&&!Object.hasOwn(v.body,'workflow')));
});

const relayFlush=async()=>{for(let i=0;i<8;i++)await new Promise(setImmediate);};
const relayGate=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
async function pendingWorkflowStart(cycleLimit=4,workflowFetch=null,mode='manual'){
  const r=rig({workflowWrites:true,workflowFetch});
  if(!cycleLimit)r.provider.analysisSession.deadline=null;
  const options={type:'WORKFLOW_START',mode,cycleLimit,requireStopped:true,limits:{...r.limits,roundLimit:cycleLimit}};
  r.pauseReply({status:{kind:'UNKNOWN',reason:'request_timeout'}});
  assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).stopPending,true);
  r.pauseReply(pauseAck());
  return {r,options,starts:()=>r.writes.filter(w=>w.body.action==='start').length};
}

test('explicit Manual and Auto Start confirm one pending Stop and start the selected countdown or Unlimited once',async()=>{
  for(const mode of ['manual','auto'])for(const cycleLimit of [4,0]){
    const {r,options,starts}=await pendingWorkflowStart(cycleLimit,null,mode);
    const [one,two]=await Promise.all([r.invoke(options),r.invoke(options)]);
    assert.equal(one.state,'running');assert.equal(two.state,'running');assert.equal(one.cycleLimit,cycleLimit);
    assert.equal(one.deadline,cycleLimit?r.provider.analysisSession.deadline:null);assert.equal(starts(),1);
    assert.equal(r.events.filter(e=>e.event==='PAUSE').length,3,'original Stop, explicit confirmation, independent Start admission');
    assert.equal(r.writes.filter(w=>w.body.action==='stop').length,1);assert.equal(r.status().state,mode==='auto'?'armed':'disarmed');
    assert.ok(!r.events.some(e=>['PREPARE','COMMIT','ARM','PREPARE_CANCEL'].includes(e.event)));
  }
});

test('explicit Manual Start requires the original current documents, timely native acknowledgment and four fresh OFF flags',async()=>{
  for(const failure of ['unknown','late_pause','late_status','running','requestInFlight','analysisResumePending','forecastRefreshPending','event_document','spot_document']){
    const {r,options,starts}=await pendingWorkflowStart();
    const send=r.tabs.sendMessage;let sampled=false;
    r.tabs.sendMessage=async(id,msg,...rest)=>{
      const value=await send(id,msg,...rest);
      if(msg.event==='PAUSE'){
        sampled=true;
        if(failure==='unknown')return {...pauseAck(),order:{kind:'UNKNOWN',reason:'user_pause',paused:true}};
        if(failure==='late_pause')r.advance(2000);
      }
      if(sampled&&msg.type==='observerStartupStatus'&&failure===(id===2?'spot_document':'event_document'))
        return {...value,documentId:'replacement'};
      return value;
    };
    r.readHook(()=>{
      if(!sampled)return;
      if(failure==='late_status')r.advance(3000);
      if(Object.hasOwn(r.provider,failure))r.provider[failure]=true;
    });
    const result=await r.invoke(options);assert.equal(sampled,true,failure);
    assert.equal(result.stopPending,true,failure);assert.equal(starts(),0,failure);assert.equal(r.status().state,'disarmed');
  }
});

for(const mode of ['manual','auto'])test(mode+' requires explicit Stop retry and a newer Stop wins without later Start',async()=>{
  const {r,options,starts}=await pendingWorkflowStart(4,null,mode);
  assert.equal((await r.invoke({...options,requireStopped:false})).stopPending,true);
  assert.equal(r.events.filter(e=>e.event==='PAUSE').length,1);
  const gate=relayGate();let held=false;
  r.nativeReply(async msg=>{if(msg.event==='PAUSE'&&!held){held=true;await gate.promise;return pauseAck();}});
  const starting=r.invoke(options);await relayUntil(()=>held);
  assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  gate.resolve();await starting;assert.equal(starts(),0);
  for(let i=0;i<3;i++)assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).reason,'user_stopped');
  assert.equal(starts(),0);
});

test('a changed selection during Manual Stop confirmation supersedes the click',async()=>{
  const {r,options,starts}=await pendingWorkflowStart();
  const gate=relayGate();let held=false;
  r.nativeReply(async msg=>{if(msg.event==='PAUSE'&&!held){held=true;await gate.promise;return pauseAck();}});
  const starting=r.invoke(options);await relayUntil(()=>held);
  assert.equal((await r.invoke({...options,cycleLimit:0,limits:{...options.limits,roundLimit:0}})).reason,'run_already_active');
  gate.resolve();assert.equal((await starting).stopPending,true);assert.equal(starts(),0);
});

test('recovered Manual Start keeps the same authorized documents and user selection through provider dispatch and acceptance',async()=>{
  for(const stage of ['next_pause','before_configuration','configure','in_flight','unconfirmed_stop','changed_selection']){
    const afterDispatch=['in_flight','unconfirmed_stop','changed_selection'].includes(stage);
    const gate=relayGate();let reached=false,documentChanged=false,pauses=0,dispatches=0,reads=0;
    const {r,options,starts}=await pendingWorkflowStart(4,async(url,options)=>{
      const starting=url.endsWith('/provider/control')&&JSON.parse(options.body).action==='start';
      if(starting)dispatches++;
      const startupRead=url.endsWith('/provider/status')&&++reads===3;
      if((stage==='before_configuration'&&startupRead||stage==='configure'&&url.endsWith('/provider/settings')||afterDispatch&&starting)&&!reached){
        reached=true;await gate.promise;
      }
    });
    const send=r.tabs.sendMessage;
    r.tabs.sendMessage=async(id,msg,...rest)=>{
      const value=await send(id,msg,...rest);
      if(msg.event==='PAUSE'&&++pauses===2&&stage==='next_pause'){reached=true;await gate.promise;}
      if(msg.event==='PAUSE'&&documentChanged&&stage==='unconfirmed_stop')return {status:{kind:'UNKNOWN',reason:'request_timeout'}};
      if(msg.type==='observerStartupStatus'&&id===1&&documentChanged)return {...value,documentId:'replacement'};
      return value;
    };
    const starting=r.invoke(options);await relayUntil(()=>reached);
    if(stage==='changed_selection')await r.invoke({...options,cycleLimit:0,limits:{...options.limits,roundLimit:0}});
    else documentChanged=true;
    gate.resolve();const value=await starting;
    assert.notEqual(value.state,'running',stage);assert.equal(r.health().state,'paused',stage);
    assert.equal(r.health().stopPending,stage==='unconfirmed_stop',stage);
    assert.equal(r.provider.running,false,stage);assert.equal(r.status().state,'disarmed');
    const alreadyDispatched=afterDispatch?1:0;
    assert.equal(dispatches,alreadyDispatched,stage);assert.equal(starts(),alreadyDispatched,stage);
    if(stage==='before_configuration')assert.equal(r.writes.some(w=>w.url.endsWith('/provider/settings')),false);
    assert.equal(r.writes.at(-1).body.action,'stop',stage);
    assert.ok(!r.events.some(e=>['ARM','PREPARE','PREPARE_CANCEL','COMMIT'].includes(e.event)));
  }
});

test('same original Stop confirmed passively during tab setup still needs a fresh Manual check; a newer Stop wins',async()=>{
  for(const newer of [false,true]){
    const {r,options,starts}=await pendingWorkflowStart();
    const send=r.tabs.sendMessage,gate=relayGate();let held=false;
    r.tabs.sendMessage=async(id,msg,...rest)=>{
      if(msg.type==='observerStartupStatus'&&!held){held=true;await gate.promise;}
      return send(id,msg,...rest);
    };
    const starting=r.invoke(options);await relayUntil(()=>held);
    const stopped=await r.invoke({type:newer?'WORKFLOW_STOP':'WORKFLOW_STATUS'});
    assert.equal(stopped.reason,'user_stopped');assert.equal(stopped.stopPending,false);
    const pauses=r.events.filter(e=>e.event==='PAUSE').length;gate.resolve();
    const result=await starting;
    assert.equal(result.state,newer?'stopped':'running');assert.equal(starts(),newer?0:1);
    assert.equal(r.events.filter(e=>e.event==='PAUSE').length-pauses,newer?0:2);
  }
});
async function relayUntil(check){for(let i=0;i<20&&!check();i++)await relayFlush();assert.ok(check(),'relay reached the controlled boundary');}
async function pauseReadRig(options={}){
  let elapsed=0,serial=0,listener,holdReads=false,blockedLookups=0,blockedStorage=0,cancelReply=null;const timers=new Map(),lookupGates=[],storageGates=[],ackGates=[],readGates=[],trace=[];
  const clock={setTimeout(fn,ms){const id=++serial;timers.set(id,{fn,at:elapsed+Math.max(0,ms)});return id;},clearTimeout:id=>timers.delete(id)};
  const r=autoThree({timers:clock,...options}),env={enabled:true,eventTabId:1,spotTabId:2,observation:r.state.observation,spot:{},collectorCommandId:1,liveSyncEnabled:false,
    strengthThreshold:7,jevRunning:false,orderSizing:{},safetyState:'healthy'};
  const snapshot={...r.account,ticket:{verified:false,stage:'ENTRY',quantity:null,limitCents:null}};
  class Clock extends Date{constructor(...args){super(...(args.length?args:[T+elapsed]));}static now(){return T+elapsed;}}
  const adapter={read:()=>structuredClone(snapshot),readAccount:()=>structuredClone(snapshot),write(){throw Error('unexpected native write');},isWriting:()=>false,owns:()=>false};
  const chrome={storage:{local:{get(keys){if(keys.length===2)return Promise.resolve({enabled:false,intervalSeconds:1});
    return holdReads?new Promise(resolve=>readGates.push(resolve)):Promise.resolve(structuredClone(env));}},onChanged:{addListener(){}}},
    runtime:{id:'owned',onMessage:{addListener(fn){listener=fn;}},sendMessage(){throw Error('unexpected content request');}}};
  const location=new URL('https://robinhood.com/events/synthetic');
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/content.js'),'utf8'),{chrome,Ticket:{create:()=>adapter},
    LiveSync:{create:options=>require('../extension/live-sync.js').create({...options,now:Clock.now})},
    OrderController:{create:options=>require('../extension/order-controller.js').create({...options,now:Clock.now})},Market,PublicRecords:Public,Date:Clock,URL,
    document:{addEventListener(){},documentElement:{}},location,
    setTimeout:clock.setTimeout,clearTimeout:clock.clearTimeout,fetch(){throw Error('network forbidden');}});
  r.tabRead(async()=>{const gate=r.privateLookupPending()&&lookupGates.shift();if(gate){blockedLookups++;await gate.promise;}});
  r.storageRead(async keys=>{if(Array.isArray(keys)&&['eventTabId','enabled','observation'].every(key=>keys.includes(key))){const gate=storageGates.shift();if(gate){blockedStorage++;await gate.promise;}}});
  r.nativeReply(async message=>{
    if(message.event==='CANCEL'&&cancelReply)return cancelReply(message);
    const value=await new Promise(resolve=>listener(message,{id:'owned'},reply=>{trace.push({event:message.event,sequence:message.commandId,at:elapsed,status:structuredClone(reply.status)});resolve(reply);}));
    if(['PAUSE','OFF'].includes(message.event)){const gate=ackGates.shift();if(gate)await gate.promise;}
    return value;
  });
  await relayFlush();
  return {r,trace,get blockedLookups(){return blockedLookups;},get blockedStorage(){return blockedStorage;},holdLookup:gate=>lookupGates.push(gate),holdStorage:gate=>storageGates.push(gate),
    receiverOrder:(event,commandId,extra={})=>new Promise(resolve=>listener({type:'privateTicket',event,commandId,tabId:1,expiresAt:T+2000,...extra},{id:'owned'},resolve)),
    receiverReady:message=>new Promise(resolve=>listener({type:'observerStartupStatus',...message},{id:'owned'},resolve)),
    location,
    holdAck:gate=>ackGates.push(gate),holdReads:value=>holdReads=value,cancelReply:value=>cancelReply=value,
    releaseReads(){holdReads=false;for(const resolve of readGates.splice(0))resolve(structuredClone(env));},
    async advance(ms){elapsed+=ms;r.advance(ms);for(const [id,timer]of [...timers])if(timer.at<=elapsed){timers.delete(id);timer.fn();}await relayFlush();},
    request:event=>r.privateRequest({event,expiresAt:T+elapsed+2000}),start:mode=>r.invoke({...runOptions(r),mode})};
}

test('Stop reports the first failed route while a fresh receiver can acknowledge a separate retry',async()=>{
  for(const stage of ['state_lookup','tab_lookup','delivery']){
    const x=await pauseReadRig(),send=x.r.tabs.sendMessage;
    let disconnected=true;
    const reject=()=>{throw Error('PRIVATE_CANARY');};
    if(stage==='state_lookup')x.r.storageRead(async keys=>{
      if(disconnected&&x.r.privateLookupPending()&&Array.isArray(keys)&&['eventTabId','enabled','observation'].every(key=>keys.includes(key)))reject();
    });
    if(stage==='tab_lookup')x.r.tabRead(async()=>{if(disconnected&&x.r.privateLookupPending())reject();});
    x.r.tabs.sendMessage=async(id,message)=>{
      if(disconnected&&message.type==='privateTicket')reject();
      return send(id,message);
    };
    const failed=await x.start('manual');
    assert.equal(failed.reason,'stop_unconfirmed');
    assert.equal(failed.diagnostic.code,'ticket_timeout_stop_unconfirmed');
    const route={stage,failure:'rejected',cancel:stage==='state_lookup'?'no_target':'rejected'};
    assert.deepEqual(structuredClone(failed.diagnostic.pauseRoute),route);
    const health=require('../companion/observer-transport.cjs').workflowHealth(x.r.health());
    assert.deepEqual(health.diagnostic.pauseRoute,route);
    assert.doesNotMatch(JSON.stringify(health),/PRIVATE_CANARY/);
    disconnected=false;
    assert.equal((await x.receiverReady({tabId:1,collectorCommandId:1})).status,'ready');
    assert.equal(x.r.health().stopPending,true);
    const stopped=await x.r.invoke({type:'WORKFLOW_STOP'});
    assert.equal(stopped.reason,'user_stopped');
    assert.equal(stopped.diagnostic.pauseRoute,undefined);
    assert.equal((await x.start('manual')).state,'running');
    assert.equal(x.r.status().state,'disarmed');
    assert.ok(!x.r.events.some(m=>['PREPARE','COMMIT','ARM'].includes(m.event)));
  }
});

test('Stop distinguishes a real route deadline and keeps the first failure across a cleanup reply',async()=>{
  const x=await pauseReadRig(),gate=relayGate();
  assert.equal((await x.r.invoke({type:'WORKFLOW_STOP'})).diagnostic.pauseRoute,undefined);
  x.holdAck(gate);
  const started=x.start('manual');
  await relayUntil(()=>x.trace.filter(m=>m.event==='PAUSE').length===2);
  await x.advance(1999);
  assert.ok(!x.r.events.some(m=>m.event==='CANCEL'));
  await x.advance(1);
  const failed=await started;
  assert.deepEqual(structuredClone(failed.diagnostic.pauseRoute),{stage:'delivery',failure:'deadline',cancel:'replied'});
  assert.equal(failed.diagnostic.nativePause,'acknowledged','cleanup got its own genuine user_pause');
  const stopped=await x.r.invoke({type:'WORKFLOW_STOP'});
  gate.resolve();await relayFlush();
  assert.equal(stopped.reason,'user_stopped');
  assert.equal(x.r.health().diagnostic.sequence,stopped.diagnostic.sequence);
  assert.equal(x.r.health().diagnostic.pauseRoute,undefined);
});

test('Stop keeps an unreachable receiver separate from an unverified or expired cancellation reply',async()=>{
  for(const cancel of ['unverified','deadline']){
    const x=await pauseReadRig(),send=x.r.tabs.sendMessage,gate=relayGate();
    let first=true,cancelStarted=false;
    x.r.tabs.sendMessage=async(id,message)=>{
      if(first&&message.event==='PAUSE')throw Error('content_timeout');
      if(first&&message.event==='CANCEL'){
        first=false;cancelStarted=true;
        return cancel==='unverified'?{status:'PRIVATE_CANARY'}:gate.promise;
      }
      return send(id,message);
    };
    const started=x.start('manual');
    await relayUntil(()=>cancelStarted);
    if(cancel==='deadline'){await x.advance(499);assert.equal(x.r.health().state,'starting');await x.advance(1);}
    const result=await started;
    assert.deepEqual(structuredClone(result.diagnostic.pauseRoute),{stage:'delivery',failure:'rejected',cancel});
    assert.equal(result.diagnostic.nativePause,'acknowledged');
    gate.resolve({status:'PRIVATE_CANARY'});await relayFlush();
    assert.doesNotMatch(JSON.stringify(x.r.health()),/PRIVATE_CANARY/);
  }
});

test('R1 actual document receiver verifies stored role and collector generation',async()=>{
  const x=await pauseReadRig();
  const ready=await x.receiverReady({tabId:1,collectorCommandId:1});
  assert.ok(ready.documentId);assert.equal((await x.receiverReady({tabId:1,collectorCommandId:1})).documentId,ready.documentId);
  assert.equal(ready.status,'ready');assert.equal(ready.role,'event');assert.equal(ready.sourceUrl,'https://robinhood.com/events/synthetic');assert.equal(ready.collectorCommandId,1);
  for(const request of [{tabId:2,collectorCommandId:1},{tabId:1,collectorCommandId:2}])assert.equal((await x.receiverReady(request)).status,'inactive');
  assert.equal(x.trace.length,0);
});

test('one new Manual click recovers after a missing native receiver comes back in the same event tab',async()=>{
  const x=await pauseReadRig(),send=x.r.tabs.sendMessage;let missing=true;
  x.r.tabs.sendMessage=async(id,msg,...rest)=>{
    if(msg.type==='observerStartupStatus'&&id===1)return x.receiverReady(msg);
    if(msg.type==='privateTicket'&&missing)throw Error('synthetic missing receiver');
    return send(id,msg,...rest);
  };
  assert.equal((await x.start('manual')).stopPending,true);
  missing=false;const result=await x.start('manual');
  assert.equal(result.state,'running');assert.equal(result.cycleLimit,3);assert.equal(x.r.status().state,'disarmed');
  assert.equal(x.r.writes.filter(w=>w.body.action==='start').length,1);
  assert.ok(x.trace.filter(e=>e.event==='PAUSE').every(e=>e.status.reason==='user_pause'));
});
test('Start receiver refuses a position source and a query-only change during storage verification',async()=>{
  const x=await pauseReadRig(),request={tabId:1,collectorCommandId:1};
  x.location.search='?source=event_contract_position';assert.equal((await x.receiverReady(request)).status,'inactive');
  x.location.search='?ref=markets';assert.equal((await x.receiverReady(request)).status,'ready');
  x.holdReads(true);const pending=x.receiverReady(request);x.location.search='?source=event_contract_position';x.releaseReads();
  assert.equal((await pending).status,'inactive');assert.equal(x.trace.length,0);
});

test('S3 relay later passive READ cannot overtake startup PAUSE at the actual tab lookup',async()=>{
  for(const mode of ['manual','auto']){
    const x=await pauseReadRig(),gate=relayGate();x.holdLookup(gate);const start=x.start(mode);await relayUntil(()=>x.blockedLookups===1);
    x.holdReads(true);const before=x.r.events.length,retained=x.r.retained().length;let reply;const read=x.request('READ').then(value=>reply=value);await relayFlush();
    assert.equal(reply?.status?.reason,'native_pause_pending');assert.equal(reply.status.kind,'PAUSED');assert.deepEqual(Object.keys(reply),['status']);
    assert.equal(x.r.events.length,before);assert.equal(x.r.retained().length,retained);assert.equal(x.r.writes.length,0);
    await x.advance(1500);assert.equal(x.r.events.some(value=>value.event==='CANCEL'),false);x.releaseReads();gate.resolve();await read;
    const started=await start;assert.equal(started.state,'running');assert.equal(started.mode,mode);assert.equal(started.cycleLimit,3);assert.equal(started.remainingCycles,3);
    assert.equal(x.r.writes.filter(value=>value.body.action==='start').length,1);assert.equal(x.r.events.some(value=>['PREPARE','COMMIT'].includes(value.event)),false);
  }
});

test('S3 relay releases PAUSE and OFF before an immediate follow-up READ is published',async()=>{
  for(const event of ['PAUSE','OFF']){
    const x=await pauseReadRig(),paused=await x.request(event),read=await x.request('READ');
    assert.ok(['OFF','PAUSED'].includes(paused.status.kind));assert.equal(read.snapshot.position.state,'none');assert.equal(read.snapshot.orders.state,'known');
    assert.deepEqual(x.r.events.map(value=>value.event),[event,'READ']);assert.equal(x.r.events[1].commandId,x.r.events[0].commandId+1);
  }
});

test('an expired passive native READ does not send a cancellation command',async()=>{
  const x=await pauseReadRig(),gate=relayGate();
  x.holdLookup(gate);
  const read=x.request('READ');
  await relayUntil(()=>x.blockedLookups===1);
  await x.advance(1000);
  gate.resolve();
  const unavailable=await read;
  assert.equal(x.r.events.some(value=>value.event==='CANCEL'),false);
  assert.equal(unavailable.status.kind,'UNKNOWN');
  assert.equal(unavailable.status.reason,'private_read_unavailable');
  assert.equal(unavailable.snapshot,undefined);
  const recovered=await x.request('READ');
  assert.equal(recovered.snapshot.orders.state,'known');
});

test('the native receiver resumes passive reads after an overlapping COMMIT finishes',async()=>{
  const x=await pauseReadRig();
  x.holdReads(true);
  const earlier=x.receiverOrder('READ',T);
  await relayFlush();
  const commit=x.receiverOrder('COMMIT',T+1,{reviewId:'no-review'});
  const later=await x.receiverOrder('READ',T+2);
  assert.equal(later.status.reason,'private_read_unavailable');
  assert.equal(later.snapshot,undefined);
  x.releaseReads();
  const obsolete=await earlier;
  assert.equal(obsolete.status.reason,'private_read_unavailable');
  assert.equal(obsolete.snapshot,undefined);
  assert.ok((await commit).order);
  const deliveredLate=await x.receiverOrder('READ',T);
  assert.equal(deliveredLate.status.reason,'private_read_unavailable');
  const recovered=await x.receiverOrder('READ',T+3);
  assert.equal(recovered.snapshot.orders.state,'known');
});

test('an unsent PREPARE expires at its own deadline without starving reads after Stop',async()=>{
  const x=await pauseReadRig(),gate=relayGate();
  assert.equal((await x.start('manual')).state,'running');
  x.holdLookup(gate);
  const preparing=x.r.privateRequest({event:'PREPARE',proposal:x.r.proposal});
  await relayUntil(()=>x.blockedLookups===1);
  await x.advance(7999);
  assert.equal((await x.request('READ')).status.reason,'native_order_pending');
  await x.advance(1);
  assert.equal((await preparing).status.reason,'request_timeout');
  assert.equal((await x.request('PAUSE')).status.reason,'user_pause');
  assert.equal((await x.request('READ')).snapshot.orders.state,'known');
  gate.resolve();
  await relayFlush();
  assert.equal(x.r.events.some(value=>value.event==='PREPARE'||value.event==='CANCEL'),false);
});

test('S3 relay all overlapping PAUSE and OFF records retain the read barrier independently',async()=>{
  const x=await pauseReadRig(),first=relayGate(),second=relayGate();x.holdAck(first);const pause=x.request('PAUSE');await relayUntil(()=>x.trace.some(v=>v.event==='PAUSE'));
  x.holdAck(second);const off=x.request('OFF');await relayUntil(()=>x.trace.some(v=>v.event==='OFF'));
  let blocked;const read=x.request('READ').then(value=>blocked=value);await relayFlush();assert.equal(blocked?.status?.reason,'native_pause_pending');
  first.resolve();await pause;assert.equal((await x.request('READ')).status.reason,'native_pause_pending');assert.equal(x.r.events.some(v=>v.event==='READ'),false);
  second.resolve();await off;await read;const fresh=await x.request('READ');assert.equal(fresh.snapshot.orders.state,'known');assert.equal(x.r.events.filter(v=>v.event==='READ').length,1);
});

test('S3 relay older READ timeout stays passive after an accepted PAUSE',async()=>{
  const x=await pauseReadRig();x.holdReads(true);const read=x.request('READ');await relayUntil(()=>x.r.events.some(v=>v.event==='READ'));
  const paused=await x.request('PAUSE');assert.equal(paused.status.reason,'user_pause');await x.advance(1500);const timedOut=await read;
  assert.equal(timedOut.status.reason,'private_read_unavailable');assert.equal(timedOut.snapshot,undefined);
  assert.equal(x.r.events.some(v=>v.event==='CANCEL'),false);
  x.releaseReads();await relayFlush();const current=await x.request('READ');assert.equal(current.snapshot.position.state,'none');
});

test('S3 relay role invalidation releases the barrier before its terminal response',async()=>{
  const x=await pauseReadRig(),gate=relayGate();x.holdAck(gate);const pause=x.request('PAUSE');await relayUntil(()=>x.trace.some(v=>v.event==='PAUSE'));
  x.r.invalidateRole();gate.resolve();const invalidated=await pause;assert.equal(invalidated.status.reason,'observer_tab_changed');
  const fresh=await x.request('READ');assert.equal(fresh.snapshot.orders.state,'known');assert.equal(x.r.events.filter(v=>v.event==='READ').length,1);
});

test('S3 relay failed and expired PAUSE records do not leave passive READs blocked',async()=>{
  for(const failure of ['lookup','expired','unknown']){
    const x=await pauseReadRig();let first=true;x.r.tabRead(async()=>{if(first){first=false;if(failure==='lookup')throw Error('synthetic lookup failure');if(failure==='expired')await x.advance(2000);}});
    if(failure==='unknown')x.r.nativeReply(m=>m.event==='PAUSE'?{status:{kind:'UNKNOWN',reason:'synthetic_unconfirmed'}}:undefined);
    const paused=await x.request('PAUSE');assert.notEqual(paused.status.reason,'user_pause');const fresh=await x.request('READ');
    assert.notEqual(fresh.status.reason,'native_pause_pending');assert.equal(fresh.snapshot.orders.state,'known');
  }
});

test('S3 relay explicit Stop supersedes a pending startup without a late restart',async()=>{
  const x=await pauseReadRig(),gate=relayGate();x.holdLookup(gate);const start=x.start('manual');await relayUntil(()=>x.blockedLookups===1);
  const stopped=await x.r.invoke({type:'WORKFLOW_STOP'});assert.equal(stopped.state,'stopped');assert.equal(stopped.reason,'user_stopped');gate.resolve();
  assert.equal((await start).state,'stopped');assert.equal(x.r.writes.some(v=>v.body.action==='start'),false);assert.equal(x.r.status().state,'disarmed');
  assert.equal((await x.request('READ')).snapshot.orders.state,'known');
});

test('S3 relay temporary read blocking never confirms UNKNOWN or SUBMITTING native state',async()=>{
  for(const kind of ['UNKNOWN','SUBMITTING']){
    const r=autoThree(),gate=relayGate();r.pauseReply({status:{kind:'OFF',reason:'user_pause',generation:1},order:{kind,reason:'user_pause',paused:true}});
    let first=true;r.tabRead(async()=>{if(first&&r.privateLookupPending()){first=false;await gate.promise;}});const start=r.invoke({...runOptions(r),mode:'manual'});await relayFlush();
    let blocked;const read=r.privateRequest({event:'READ',expiresAt:T+2000}).then(v=>blocked=v);await relayFlush();assert.equal(blocked?.status?.reason,'native_pause_pending');gate.resolve();await read;
    const failed=await start;assert.equal(failed.reason,'stop_unconfirmed');assert.equal(failed.stopPending,true);assert.equal(r.writes.some(v=>v.body.action==='start'),false);
    assert.equal(r.status().state,'disarmed');
  }
});

test('S3 relay late uncertain PAUSE cannot be hidden by a pending read barrier or rearm on clean reads',async()=>{
  for(const kind of ['UNKNOWN','SUBMITTING']){
    const r=autoThree();assert.equal((await r.invoke(runOptions(r))).state,'running');const gate=relayGate();let held=false;
    r.nativeReply(async message=>{if(message.event==='PAUSE'){held=true;await gate.promise;return {status:{kind:'OFF',reason:'user_pause',generation:2},order:{kind,reason:'synthetic_uncertainty'}};}});
    r.readHook(()=>{throw Error('synthetic provider read');});assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).recoveryPending,true);r.readHook(null);await relayUntil(()=>held);
    await r.tick();assert.equal(r.events.filter(v=>v.event==='COMMIT').length,0);gate.resolve();await relayFlush();
    assert.equal(r.status().state,'paused');assert.equal(r.status().reason,'execution_uncertain');r.nativeReply(null);await r.tick();await r.invoke({type:'WORKFLOW_STATUS'});await r.tick();
    assert.equal(r.status().state,'disarmed');assert.equal(r.events.filter(v=>v.event==='COMMIT').length,0);assert.equal(r.writes.filter(v=>v.body.action==='start').length,1);
  }
});

test('S3 R1 expired PAUSE and OFF settle despite hung lookup or storage and cannot retain the read barrier',async()=>{
  for(const event of ['PAUSE','OFF'])for(const boundary of ['lookup','storage']){
    const x=await pauseReadRig(),gate=relayGate();let done=false;x[boundary==='lookup'?'holdLookup':'holdStorage'](gate);
    const old=x.request(event).then(value=>{done=true;return value;});await relayUntil(()=>x[boundary==='lookup'?'blockedLookups':'blockedStorage']===1);
    await x.advance(3000);assert.equal(done,true,event+' '+boundary+' must settle independently of lookup completion');await old;
    const newer=await x.request('PAUSE');assert.equal(newer.status.reason,'user_pause');assert.equal((await x.request('READ')).snapshot.orders.state,'known');
    await x.advance(30000);assert.equal((await x.request('READ')).snapshot.orders.state,'known');
    const stopped=await x.r.invoke({type:'WORKFLOW_STOP'});assert.equal(stopped.state,'stopped');assert.equal(stopped.reason,'user_stopped');
    const events=JSON.stringify(x.r.events),retained=JSON.stringify(x.r.retained());gate.resolve();await relayFlush();assert.equal(JSON.stringify(x.r.events),events);assert.equal(JSON.stringify(x.r.retained()),retained);
    assert.equal(x.r.events.filter(v=>v.event===event).length,event==='PAUSE'?2:0);assert.equal(x.r.writes.some(v=>v.body.action==='start'),false);
  }
});

test('S3 R1 complete PAUSE lifetime expires at its original exact deadline before dispatch',async()=>{
  const x=await pauseReadRig(),gate=relayGate();let done=false;x.holdLookup(gate);const old=x.request('PAUSE').then(value=>{done=true;return value;});await relayUntil(()=>x.blockedLookups===1);
  await x.advance(1999);assert.equal(done,false);await x.advance(1);assert.equal(done,true);assert.equal((await old).status.reason,'request_timeout');
  assert.equal(x.r.events.some(v=>v.event==='PAUSE'),false);assert.equal(x.r.events.filter(v=>v.event==='CANCEL').length,1);
  const fresh=await x.request('READ');assert.equal(fresh.snapshot.position.state,'none');const count=x.r.events.length;gate.resolve();await relayFlush();assert.equal(x.r.events.length,count);
});

test('S3 R1 unconfirmed timeout cancellation stays bounded and cannot become affirmative Pause',async()=>{
  const x=await pauseReadRig(),gate=relayGate();let done=false;x.holdLookup(gate);x.cancelReply(()=>new Promise(()=>{}));
  const old=x.request('PAUSE').then(value=>{done=true;return value;});await relayUntil(()=>x.blockedLookups===1);await x.advance(2000);
  assert.equal(done,false);assert.equal((await x.request('READ')).status.reason,'native_pause_pending');await x.advance(499);assert.equal(done,false);await x.advance(1);assert.equal(done,true);
  assert.equal((await old).status.kind,'UNKNOWN');assert.equal((await x.request('READ')).snapshot.orders.state,'known');const count=x.r.events.length;gate.resolve();await relayFlush();assert.equal(x.r.events.length,count);
  assert.equal(x.r.events.some(v=>v.event==='PAUSE'),false);assert.equal(x.r.events.filter(v=>v.event==='CANCEL').length,1);
});

test('S3 R1 a late native acknowledgement cannot republish or restore expired Pause authority',async()=>{
  const x=await pauseReadRig(),gate=relayGate();let done=false;x.holdAck(gate);const old=x.request('PAUSE').then(value=>{done=true;return value;});await relayUntil(()=>x.trace.some(v=>v.event==='PAUSE'));
  await x.advance(2000);assert.equal(done,true);assert.equal((await old).status.reason,'request_timeout');assert.equal((await x.request('PAUSE')).status.reason,'user_pause');
  assert.equal((await x.request('READ')).snapshot.orders.state,'known');const events=JSON.stringify(x.r.events),retained=JSON.stringify(x.r.retained());gate.resolve();await relayFlush();
  assert.equal(JSON.stringify(x.r.events),events);assert.equal(JSON.stringify(x.r.retained()),retained);assert.equal(x.r.writes.some(v=>v.body.action==='start'),false);
});

test('S3 R1 obsolete lookup cannot cancel or replace a newer prepared review',async()=>{
  const x=await pauseReadRig({manualBuy:true}),gate=relayGate();
  assert.equal((await x.start('manual')).state,'running');
  x.holdLookup(gate);const old=x.request('PAUSE');await relayUntil(()=>x.blockedLookups===1);await x.advance(2000);assert.equal((await old).status.reason,'request_timeout');
  x.r.nativeReply(null);const proposal=x.r.manualProposal();
  const authority=(await x.r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:proposal.roundKey})).authority;
  const prepared=await x.r.invoke({type:'privateTicket',event:'PREPARE',proposal:{...proposal,entryAuthority:authority},expiresAt:T+10000});
  assert.equal(prepared.order.kind,'REVIEW_READY',prepared.order.reason);const retained=JSON.stringify(x.r.retained()),events=JSON.stringify(x.r.events);gate.resolve();await relayFlush();
  assert.equal(JSON.stringify(x.r.retained()),retained);assert.equal(JSON.stringify(x.r.events),events);assert.equal(x.r.events.filter(v=>v.event==='PREPARE').length,1);assert.equal(x.r.events.some(v=>v.event==='COMMIT'),false);
});

test('M4 production Auto holds to settlement despite saved or request managed-policy injection',async()=>{
  for(const side of ['YES','NO']){
    const r=autoThree();r.state.executionPolicy='managed';r.state.autoExecutionPolicy='managed';
    const start=await r.invoke({...runOptions(r),executionPolicy:'managed'});assert.equal(start.state,'running');assert.equal(start.cycleLimit,3);
    await r.tick();assert.equal(r.events.filter(m=>m.event==='COMMIT').length,1);
    r.account.position={state:'held',side,quantity:1,availableCloseQuantity:1};
    Object.assign(r.proposal,{id:'close-after-fill',action:'CLOSE',side,probability:.1});
    await r.tick();await r.tick();assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'holding_to_settlement');
    assert.equal(r.events.filter(m=>m.event==='PREPARE').length,1);assert.equal(r.events.filter(m=>m.event==='COMMIT').length,1);
    assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).remainingCycles,3);assert.equal(r.provider.running,true);
  }
});

test('M4 production Auto refuses an externally held position but Manual CLOSE remains user controlled',async()=>{
  const auto=rig();auto.account.position={state:'held',side:'NO',quantity:1,availableCloseQuantity:1};Object.assign(auto.proposal,{action:'CLOSE',side:'NO',probability:.1});
  assert.equal((await auto.invoke({type:'AUTO_ARM',limits:auto.limits,executionPolicy:'managed'})).state,'armed');await auto.tick();
  assert.equal(auto.status().reason,'holding_to_settlement');assert.equal(auto.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  const manual=rig({workflowWrites:true});manual.account.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(manual.proposal,{action:'CLOSE',probability:.1});assert.equal((await manual.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:manual.limits})).state,'running');
  const prepared=await manual.invoke({type:'privateTicket',event:'PREPARE',proposal:manual.proposal});assert.equal(prepared.order.kind,'REVIEW_READY');assert.equal(prepared.order.review.action,'CLOSE');
  const submitted=await manual.invoke({type:'privateTicket',event:'COMMIT',reviewId:prepared.order.review.id});assert.equal(submitted.order.kind,'FILLED');assert.equal(manual.account.position.state,'none');
  assert.equal(manual.status().state,'disarmed');
});
function autoThree(options={}){const r=rig({workflowWrites:true,...options});r.provider.running=false;r.provider.state='configured_stopped';r.provider.settings.intervalSeconds=30;
  r.provider.analysisSession.limit=3;r.provider.analysisSession.deadline=iso(Date.parse(r.provider.analysisSession.anchorStart)+3*900000);return r;}

test('owned prediction hub relays only nonfinancial PAUSE and OFF while every other private command stays event-only',async()=>{
  for(const event of ['PAUSE','OFF','READ','ARM','UPDATE','PREPARE','PREPARE_CANCEL','COMMIT','CANCEL']){
    const r=rig();r.tabRead(()=>({url:'https://robinhood.com/prediction-markets?source=fixture'}));
    r.nativeReply(m=>m.event==='OFF'?{status:{kind:'OFF',reason:'disabled',generation:2},order:{kind:'PAUSED',reason:'user_pause'}}:undefined);
    const reply=await r.invoke({type:'privateTicket',event,expiresAt:T+2000});
    if(['PAUSE','OFF'].includes(event)){assert.equal(r.events.filter(m=>m.event===event).length,1);assert.equal(reply.status.kind,'OFF');}
    else{assert.equal(reply.status.reason,'owned_event_tab_changed');assert.equal(r.events.length,0,event);}
  }
  for(const url of ['https://robinhood.com/crypto/BTC','https://robinhood.com/prediction-markets-other','https://example.com/prediction-markets']){
    const r=rig();r.tabRead(()=>({url}));const reply=await r.invoke({type:'privateTicket',event:'PAUSE',expiresAt:T+2000});
    assert.equal(reply.status.reason,'owned_event_tab_changed');assert.equal(r.events.length,0);
  }
});

test('PAUSE uses the existing two-second caller budget at exact dispatch boundaries without widening READ',async()=>{
  for(const delay of [0,999,1000,1999,2000]){
    const r=rig();r.tabRead(()=>{r.advance(delay);});r.nativeReply(m=>m.event==='CANCEL'?cancelAck():undefined);
    const result=await r.invoke({type:'privateTicket',event:'PAUSE',expiresAt:T+2000});
    assert.equal(r.events.some(m=>m.event==='PAUSE'),delay<2000,String(delay));
    assert.equal(result.status.reason,delay<2000?'user_pause':'request_timeout',String(delay));
  }
  for(const [event,delay,lifetime] of [['READ',1000,2000],['PAUSE',500,500]]){
    const r=rig();r.tabRead(()=>{r.advance(delay);});r.nativeReply(m=>m.event==='CANCEL'?cancelAck():undefined);
    const result=await r.invoke({type:'privateTicket',event,expiresAt:T+lifetime});
    assert.equal(result.status.reason,event==='READ'?'private_read_unavailable':'request_timeout');
    assert.equal(r.events.some(m=>m.event===event),false);
    assert.equal(r.events.some(m=>m.event==='CANCEL'),event==='PAUSE');
  }
});

test('PAUSE receipt uses only the remaining caller budget and a late acknowledgment cannot replace timeout',async()=>{
  const r=rig();let release;const gate=new Promise(resolve=>release=resolve);r.tabRead(()=>{r.advance(1999);});
  r.nativeReply(async m=>{if(m.event==='PAUSE'){await gate;return pauseAck();}if(m.event==='CANCEL')return cancelAck();});
  const result=await r.invoke({type:'privateTicket',event:'PAUSE',expiresAt:T+2000});
  assert.equal(r.events.some(m=>m.event==='PAUSE'),true);assert.equal(result.status.reason,'request_timeout');
  release();await new Promise(setImmediate);assert.equal(result.status.reason,'request_timeout');
  assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
});

test('Stop and role changes revoke a pending native pause without starting Auto on its late acknowledgment',async()=>{
  const r=autoThree();let release,reached;const gate=new Promise(resolve=>release=resolve),entered=new Promise(resolve=>reached=resolve);let pauses=0;
  r.nativeReply(async m=>{if(m.event==='PAUSE'&&++pauses===1){reached();await gate;return pauseAck();}if(m.event==='CANCEL')return cancelAck();});
  const starting=r.invoke(runOptions(r));await entered;const stopped=await r.invoke({type:'WORKFLOW_STOP'});assert.equal(stopped.state,'stopped');
  release();assert.equal((await starting).state,'stopped');assert.equal(r.status().state,'disarmed');assert.equal(r.writes.some(v=>v.body.action==='start'),false);
  const role=rig();let finish,ready;const held=new Promise(resolve=>finish=resolve),seen=new Promise(resolve=>ready=resolve);
  role.nativeReply(async m=>{if(m.event==='PAUSE'){ready();await held;return pauseAck();}});
  const pending=role.invoke({type:'privateTicket',event:'PAUSE',expiresAt:T+2000});await seen;
  role.invalidateRole();finish();
  assert.equal((await pending).status.reason,'observer_tab_changed');
});

test('ordinary Auto three starts after a slower affirmative pause but explicit uncertain orders still block',async()=>{
  const r=autoThree();let first=true;r.tabRead(()=>{if(first){first=false;r.advance(1000);}});
  const started=await r.invoke(runOptions(r));assert.equal(started.state,'running');assert.equal(started.cycleLimit,3);
  assert.equal(r.writes.filter(v=>v.body.action==='start').length,1);assert.equal(r.status().state,'armed');
  assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  for(const kind of ['UNKNOWN','SUBMITTING']){
    const blocked=autoThree();blocked.pauseReply({status:{kind:'OFF',reason:'user_pause',generation:2},order:{kind,reason:'user_pause',paused:true}});
    const value=await blocked.invoke(runOptions(blocked));assert.equal(value.reason,'stop_unconfirmed');assert.equal(value.stopPending,true);
    assert.equal(blocked.writes.some(v=>v.body.action==='start'),false);assert.equal(blocked.status().state,'disarmed');
  }
});
test('trusted explicit arm reads separate current entry gate and background ticks use one verified commit',async()=>{
  const r=rig();const ready=await r.invoke({type:'AUTO_STATUS'});assert.equal(ready.canArm,true);
  assert.equal(r.events.filter(x=>x.event!=='READ').length,0);
  assert.equal((await r.invoke({type:'AUTO_ARM',limits:r.limits})).state,'armed');
  await Promise.all([r.tick(),r.tick()]);assert.equal(r.events.filter(x=>x.event==='COMMIT').length,1);
  assert.ok(r.reads().entryReads>=3);assert.equal(r.status().progress.spentCents,46);
  assert.ok(r.events.every((e,i,a)=>i===0||e.commandId>a[i-1].commandId));
});

test('holding through official settlement waits without stopping and enters the next cycle only after fresh proof and forecast',async()=>{
  const r=rig({workflowWrites:true,settlement:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits})).state,'running');
  await r.tick();assert.equal(r.account.position.state,'held');assert.equal(r.status().progress.spentCents,46);
  const originalKey=r.account.binding.roundKey;
  r.nextCycle();r.provider.lastForecast=null;
  await r.tick();await new Promise(setImmediate);
  assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'settlement_pending');
  assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).state,'running');
  assert.equal(r.proofRequests.length,1);assert.deepEqual(Object.keys(r.proofRequests[0]),['identity']);
  assert.doesNotMatch(JSON.stringify(r.proofRequests),/quantity|position|balance|documentId|collectorCommandId|contractFingerprint/);
  r.proofReply(body=>r.terminalReply(body));r.advance(5000);r.account.observedAt=iso(T+845000);
  await r.tick();await new Promise(setImmediate);
  await r.tick();assert.equal(r.status().reason,'settlement_forecast_wait');assert.equal(r.status().progress.spentCents,46);
  const old=r.retained().find(item=>item.roundKey===originalKey);
  assert.equal(old.position.state,'held');assert.equal(old.order.kind,'FILLED');assert.equal(old.terminalContractProof.status,'settled');
  r.provider.lastForecast={};await r.tick();
  assert.equal(r.events.filter(event=>event.event==='COMMIT').length,2);assert.equal(r.status().progress.spentCents,92);
  assert.equal(r.writes.filter(write=>write.body.action==='start').length,1);assert.equal(r.writes.some(write=>write.body.action==='stop'),false);
});

// This legacy verified-private-context fixture uses uncapped probabilities.
// A 40c review plus 2c fee and 2c reserve needs 79% for the EV 10 boundary.
// Capped app-owned entries at a threshold of 10 are covered in the soak test.
function recoveryForecast(r,atThreshold){
  Object.assign(r.proposal,atThreshold
    ?{strength:10,probability:.79,scenarioEdgeCents:37,entryTradingNetCents:35,entryPlanningNetCents:33}
    :{strength:9,probability:.78,scenarioEdgeCents:36,entryTradingNetCents:34,entryPlanningNetCents:32});
}
async function interruptedSuccessor(){
  const r=autoThree({settlement:true});
  r.limits.minRating=10;recoveryForecast(r,true);
  assert.equal((await r.invoke(runOptions(r))).state,'running');
  await r.tick();assert.equal(r.account.position.state,'held');
  r.nextCycle();recoveryForecast(r,false);r.provider.lastForecast=null;
  const o=r.state.observation;o.terms={...o.terms,window:{...o.window}};o.roundKey=Market.roundKey(o.window,o.terms.threshold,o.sourceUrl);
  Object.assign(r.account.binding,{roundKey:o.roundKey,contractFingerprint:Public.contractFingerprint(o)});
  r.state.observationBinding.roundKey=o.roundKey;Object.assign(r.proposal,r.account.binding);
  r.proofReply(body=>r.terminalReply(body));
  await r.tick();await new Promise(setImmediate);await r.tick();
  assert.equal(r.status().reason,'settlement_forecast_wait');
  r.provider.lastForecast={};await r.tick();
  assert.equal(r.status().reason,'no_eligible_opportunity');assert.equal(r.status().progress.elapsedRounds,2);
  Object.assign(r.provider,{running:false,state:'waiting_for_data_recovery',analysisResumePending:true});
  Object.assign(r.provider.safety,{state:'paused',ready:false,incidentId:'data',dataRecoveryEligible:true});
  assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).reason,'source_recovery_wait');
  await new Promise(setImmediate);
  r.readHook(()=>{throw Error('status unavailable');});
  assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).reason,'workflow_status_unavailable');
  r.readHook(null);
  Object.assign(r.provider,{running:true,state:'running',analysisResumePending:false});
  Object.assign(r.provider.safety,{state:'healthy',ready:true,incidentId:null,dataRecoveryEligible:false});
  assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).recoveryPending,true);
  return r;
}

test('Auto recovery waits through lagging collector flags after a purchase and uses only the fresh successor evaluation',async()=>{
  for(const lag of [{jevRunning:false},{safetyState:'paused'},{safetyState:'syncing'}]){
    const r=await interruptedSuccessor();
    Object.assign(r.state,lag);recoveryForecast(r,true);
    await r.tick();
    const wait=await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(wait.reason,'source_recovery_wait');assert.equal(wait.recoveryPending,true);
    assert.equal(wait.automatic.state,'paused');assert.equal(wait.automatic.entryEvaluation,undefined);
    assert.equal(wait.remainingCycles,2);assert.equal(wait.deadline,'2026-11-16T01:45:00.000Z');
    Object.assign(r.state,{jevRunning:true,safetyState:'healthy'});recoveryForecast(r,false);
    await r.tick();
    const resumed=await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(resumed.state,'running');assert.equal(resumed.recoveryPending,false);
    assert.equal(resumed.automatic.reason,'no_eligible_opportunity');assert.equal(resumed.automatic.progress.spentCents,46);
    assert.equal(resumed.deadline,wait.deadline);
    assert.deepEqual(r.events.filter(e=>['PREPARE','COMMIT'].includes(e.event)).map(e=>e.event),['PREPARE','COMMIT']);
    assert.deepEqual(r.writes.filter(w=>w.url.endsWith('/provider/control')).map(w=>w.body.action),['start']);
  }
});

test('Auto recovery with lagging collector flags still fails closed on changed authority or uncertainty',async()=>{
  for(const fault of ['observer','countdown','market','document','provider stopped','incident','uncertain','Stop']){
    const r=await interruptedSuccessor();
    r.state.jevRunning=false;
    if(fault==='observer')r.provider.safety.observerInstanceId='replacement';
    if(fault==='countdown')r.provider.analysisSession.deadline=iso(T+3540000);
    if(fault==='market')r.state.observationBinding.roundKey='other';
    if(fault==='document')r.account.binding.documentId='replacement';
    if(fault==='provider stopped')r.provider.running=false;
    if(fault==='incident')Object.assign(r.provider.safety,{state:'paused',ready:false,incidentId:'hard'});
    if(fault==='uncertain')r.order({kind:'UNKNOWN'});
    if(fault==='Stop')await r.invoke({type:'WORKFLOW_STOP'});
    await r.tick();
    assert.equal(r.status().recoveryPending,false,fault);
    await r.invoke({type:'WORKFLOW_STATUS'});await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(r.status().state,'disarmed',fault);
    r.state.jevRunning=true;recoveryForecast(r,true);await r.tick();
    assert.equal(r.events.filter(e=>e.event==='COMMIT').length,1,fault);
    assert.equal(r.writes.filter(w=>w.body.action==='start').length,1,fault);
  }
});

test('Auto rechecks observer and ticket after lagging collector flags clear',async()=>{
  for(const fault of ['observer','document']){
    const r=await interruptedSuccessor();
    r.state.safetyState='syncing';await r.tick();assert.equal(r.status().recoveryPending,true);
    r.state.safetyState='healthy';recoveryForecast(r,true);
    if(fault==='observer')r.provider.safety.observerInstanceId='replacement';
    else r.account.binding.documentId='replacement';
    await r.tick();
    assert.equal(r.status().state,'paused',fault);assert.equal(r.status().recoveryPending,false,fault);
    assert.equal(r.events.filter(e=>e.event==='PREPARE').length,1,fault);
  }
});

test('lagging collector flags keep the original ticket through stale quotes and missing forecasts',async()=>{
  for(const unavailable of ['quotes','forecast'])for(const replaced of ['during','after','never']){
    const r=await interruptedSuccessor();
    r.state.safetyState='syncing';await r.tick();assert.equal(r.status().recoveryPending,true);
    r.state.safetyState='healthy';recoveryForecast(r,true);
    if(replaced==='during')r.account.binding.documentId='replacement';
    if(unavailable==='quotes')r.stale();else r.provider.lastForecast=null;
    await r.tick();
    const wait=await r.invoke({type:'WORKFLOW_STATUS'});
    if(replaced==='after')r.account.binding.documentId='replacement';
    r.fresh();r.provider.lastForecast={};
    if(replaced==='never')recoveryForecast(r,false);
    await r.tick();
    const final=await r.invoke({type:'WORKFLOW_STATUS'});
    assert.deepEqual(r.events.filter(e=>['PREPARE','COMMIT'].includes(e.event)).map(e=>e.event),['PREPARE','COMMIT']);
    assert.equal(wait.state,'paused');assert.equal(wait.recoveryPending,replaced!=='during');
    assert.equal(final.state,replaced==='never'?'running':'paused');
    assert.equal(final.recoveryPending,false);
    if(replaced!=='never')assert.equal(final.reason,'current_market_unverified');
  }
});

test('a confirmed owned prior fill allows current Auto evaluation while settlement proof still runs',async()=>{
  for(const scenario of ['owned fill','retained owned fill','foreign order','changed native identity','unknown fees','covered quantity mismatch','exhausted pool']){
    const r=rig({workflowWrites:true,settlement:true});
    assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits})).state,'running');
    await r.tick();
    const old={...r.account.binding},oldWindow={...r.state.observation.window};
    const clear={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0,items:[]};
    const brokerOrderId='synthetic-receipt-BUY';
    const nativeFill={id:scenario==='foreign order'?'other-order':brokerOrderId,action:'BUY',status:'FILLED',
      side:'YES',quantity:1,filledQuantity:1,remainingQuantity:0,limitCents:40,roundKey:old.roundKey};
    if(scenario==='retained owned fill')r.order({kind:'FILLED',scope:'app-owned-entry',result:nativeFill});
    else r.account.orders={...clear,filledEntryQuantity:1,items:[nativeFill]};
    if(scenario==='covered quantity mismatch')r.account.position.quantity=2;
    await r.automaticContext();
    if(scenario==='changed native identity'){
      old.contractFingerprint=r.account.binding.contractFingerprint='other-old-contract';
      await r.automaticContext();
    }
    r.nextCycle();r.account.orders=clear;r.order({kind:'IDLE'});
    r.account.binding.contractFingerprint=Public.contractFingerprint(r.state.observation);
    const at=Date.parse(r.account.observedAt),feeCents=scenario==='unknown fees'?null:2;
    const accountScope='fixture-account',createdAt=T,attemptId='first-entry',runId='owned-auto-run',reviewFingerprint='review-fingerprint';
    let ledger=OwnOrders.initialize({ledgerId:'owned-ledger',accountScope,declaredCapCents:scenario==='exhausted pool'?42:200,at:T});
    ledger=OwnOrders.beginRun(ledger,{runId,mode:'auto',maxSpendCents:200,maxContractsPerCycle:1,maxPriceCents:99,
      quantitySettingsFingerprint:'sizing',at:T,expectedRevision:ledger.revision});
    ledger=OwnOrders.reserveAttempt(ledger,{...old,attemptId,reviewId:'review-id',runId,accountScope,reviewFingerprint,action:'BUY',side:'YES',quantity:1,limitCents:40,
      feesCents:2,reservedCents:42,quantitySettingsFingerprint:'sizing',at:T,expectedRevision:ledger.revision});
    ledger=OwnOrders.markDispatched(ledger,{attemptId,at:T,expectedRevision:ledger.revision});
    const receipt={attemptId,brokerOrderId,accountScope,contractFingerprint:old.contractFingerprint,reviewFingerprint,receiptSequence:1,status:'FILLED',
      filledQuantity:1,remainingQuantity:0,ownership:'native-submit-correlated',observedAt:T,receivedAt:T,sourceUpdatedAt:T,feeCents,feeUnit:feeCents===null?null:'cents'};
    ledger=OwnOrders.applyOwnedReceipt(ledger,{...receipt,at:T,expectedRevision:ledger.revision});
    const journal={schema:'app-owned-execution-store/v1',ledger,contexts:[{receipt,marketWindow:oldWindow,attempt:{attemptId,accountScope,
      contractFingerprint:old.contractFingerprint,reviewFingerprint,quantity:1,createdAt,expiresAt:T+1000,
      binding:{documentId:old.documentId,collectorCommandId:old.collectorCommandId,generation:1},adapterId:'fixture-adapter',submitRequestId:'first-submit'}}]};
    const store=OwnExecution.create({storage:{read:async()=>journal,write:async()=>assert.fail('read-only journal')},
      core:OwnOrders,receipts:OwnOrderReceipt,now:()=>at,noKnownLegacyOwnUnresolved:()=>true});
    const book=await store.readBook(r.account.binding);
    assert.equal(book.state,scenario==='unknown fees'?'blocked':'ready',scenario);
    assert.equal(book.readTargets[0].lastReceipt.status,'FILLED',scenario);
    r.executionBook(book);
    // All four cases have a verified old contract and funded current book, regardless of who filled the old ticket.
    const owned=['owned fill','retained owned fill','foreign order','covered quantity mismatch'].includes(scenario);
    if(owned){
      const forecast=r.provider.lastForecast;
      r.provider.lastForecast=null;
      await r.tick();
      assert.equal(r.status().state,'armed',scenario);
      assert.equal(r.status().reason,'forecast_unavailable_or_changed',scenario);
      assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1,scenario);
      r.provider.lastForecast=forecast;
    }
    const context=await r.automaticContext();
    await new Promise(setImmediate);
    assert.equal(context.ready,owned,scenario);
    assert.equal(context.settlementWait,!owned,scenario);
    assert.deepEqual(Object.keys(r.proofRequests[0]),['identity'],scenario);
    assert.equal(r.proofRequests.length,1,scenario);
    assert.equal(r.status().progress.spentCents,46,scenario);
    assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1,scenario);
    assert.equal(r.retained().find(item=>item.roundKey===old.roundKey).terminalContractProof,undefined,scenario);
  }
});

async function heldRollover(){
  const r=rig({workflowWrites:true,settlement:true});
  await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});await r.tick();r.nextCycle();return r;
}
test('settlement lookup coalesces repeated reads and preserves current context freshness during a slow public request',async()=>{
  const r=await heldRollover();let release;
  r.proofReply(body=>new Promise(resolve=>{release=()=>resolve(r.terminalReply(body));}));
  await r.tick();for(let i=0;i<5;i++)await r.tick();
  assert.equal(r.proofRequests.length,1);assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'settlement_pending');
  assert.equal(r.status().progress.spentCents,46);assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1);
  release();await new Promise(setImmediate);r.account.orders.state='unknown';await r.tick();
  assert.equal(r.status().state,'paused');assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1);
});
test('late settlement replies after Stop, same-quarter reactivation, deadline, source generation or old-slot changes cannot clear held audit',async()=>{
  for(const change of ['stop','reactivate','deadline','source','slot','clock']){
    const r=await heldRollover();let release;
    const old=r.retained().find(item=>item.position.state==='held');
    r.proofReply(body=>new Promise(resolve=>{const response=r.terminalReply(body);release=()=>resolve(response);}));
    await r.tick();assert.equal(r.proofRequests.length,1);
    if(change==='stop'||change==='reactivate')await r.invoke({type:'WORKFLOW_STOP'});
    if(change==='reactivate'){
      r.provider.running=true;r.provider.lastForecast={};
      await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});
    }
    if(change==='deadline')r.advance(4000000);
    if(change==='source'){r.state.collectorCommandId++;r.state.collectorReadyCommandId=r.state.collectorCommandId;}
    if(change==='slot'){old.version++;old.order={kind:'UNKNOWN'};}
    if(change==='clock')r.advance(-1);
    release();await new Promise(setImmediate);
    assert.equal(old.terminalContractProof,undefined,change);assert.equal(old.position.state,'held',change);
    assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1,change);
  }
});
test('official proof never absorbs uncertain old orders or unverified original public identities',async()=>{
  for(const fault of ['UNKNOWN','SUBMITTING','PENDING','PARTIALLY_FILLED','pendingQuantity','missingIdentity']){
    const r=await heldRollover(),old=r.retained().find(item=>item.position.state==='held');
    if(fault==='pendingQuantity')old.orders.pendingEntryQuantity=1;
    else if(fault==='missingIdentity')delete old.publicIdentity;
    else old.order={kind:fault};
    r.proofReply(body=>r.terminalReply(body));await r.tick();await new Promise(setImmediate);
    assert.equal(r.proofRequests.length,0,fault);assert.equal(r.status().state,'paused',fault);
    assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1,fault);
    assert.equal(old.position.state,'held');assert.equal(old.terminalContractProof,undefined);
  }
});
test('bad, stale or unavailable public proof stays a recoverable wait while a known-idle external holding can be terminal',async()=>{
  const r=await heldRollover(),old=r.retained().find(item=>item.position.state==='held');old.order={kind:'IDLE'};
  for(const fault of ['identity','winner','stale','busy']){
    r.proofReply(body=>{const response=r.terminalReply(body);
      if(fault==='identity')response.identity.instrumentId='33333333-3333-4333-8333-333333333333';
      if(fault==='winner')response.proof.winner='NO';
      if(fault==='stale')response.proof.observedAt=iso(T+835000);
      return fault==='busy'?{status:'unknown',reason:'reader_busy'}:response;
    });
    old.proofNextAt=0;await r.tick();await new Promise(setImmediate);
    assert.equal(r.status().state,'armed',fault);assert.equal(r.status().reason,'settlement_pending',fault);assert.equal(old.terminalContractProof,undefined,fault);
  }
  r.proofReply(body=>r.terminalReply(body));old.proofNextAt=0;await r.tick();await new Promise(setImmediate);
  assert.equal(old.terminalContractProof.status,'settled');assert.equal(old.order.kind,'IDLE');assert.equal(old.position.state,'held');
  await r.tick();assert.equal(r.events.filter(event=>event.event==='COMMIT').length,2);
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

test('real background Auto recovers a status-read pause only through its existing private/order checks',async()=>{
  for(const uncertain of [false,true]){
    const r=rig({workflowWrites:true});await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});
    const before=await r.invoke({type:'WORKFLOW_STATUS'}),writes=r.writes.length;
    r.readHook(()=>{throw Error('PRIVATE_CANARY');});assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).recoveryPending,true);
    assert.equal(r.writes.length,writes,'a failed read does not Stop the companion');
    r.readHook(null);if(uncertain)r.account.orders.submissionPendingQuantity=1;
    await r.tick();const recovering=await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(recovering.deadline,before.deadline);assert.deepEqual(recovering.limits,before.limits);
    await r.tick();const after=await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(after.recoveryPending,false);assert.equal(after.deadline,before.deadline);assert.deepEqual(after.limits,before.limits);
    assert.equal(r.writes.filter(v=>v.body.action==='start').length,1);
    assert.equal(r.events.filter(v=>v.event==='COMMIT').length,uncertain?0:1);
    assert.equal(after.state,uncertain?'paused':'running');assert.equal(r.status().state,uncertain?'disarmed':'armed');
  }
});

test('real background uncertainty remains a hard hold through public and private staleness',async()=>{
  for(const stale of ['none','public','private','both']){
    const r=rig({workflowWrites:true});await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});
    r.order({kind:'UNKNOWN',reason:'submission_response_lost'});r.account.orders.submissionPendingQuantity=1;
    if(stale==='public'||stale==='both')r.stale();if(stale==='private'||stale==='both')r.advance(6000);
    const context=await r.automaticContext();assert.equal(context.privateReply.order.kind,'UNKNOWN');
    await r.tick();assert.equal(r.status().state,'paused');assert.equal(r.status().reason,'execution_uncertain');
    r.order({kind:'IDLE'});r.account.orders.submissionPendingQuantity=0;r.account.observedAt=iso(T+6000);r.fresh();
    if(stale==='none'||stale==='public')r.account.observedAt=iso(T);
    await r.tick();assert.equal(r.status().state,'paused');assert.equal(r.events.filter(event=>event.event==='COMMIT').length,0);
  }
  const ordinary=rig({workflowWrites:true});await ordinary.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:ordinary.limits});
  ordinary.stale();await ordinary.tick();assert.equal(ordinary.status().state,'armed');ordinary.fresh();await ordinary.tick();
  assert.equal(ordinary.events.filter(event=>event.event==='COMMIT').length,1,'ordinary source recovery still proceeds without an uncertainty latch');
});

test('Auto source readiness waits for fresh matching current quotes without stopping or duplicating an entry',async()=>{
  for(const source of ['stale','incomplete']){
    const r=rig({workflowWrites:true,settlement:true});
    assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits})).state,'running');
    const deadline=r.provider.analysisSession.deadline;
    r.state.collectorReadyCommandId=null;
    if(source==='stale')r.stale();else for(const side of ['YES','NO'])r.quotes[side].askStatus='unknown';
    assert.equal((await r.automaticContext()).reason,'fresh_observed_quotes_required');
    for(let i=0;i<2;i++){
      await r.tick();assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'fresh_observed_quotes_required');
      assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).state,'running');
    }
    assert.equal(r.events.filter(e=>e.event==='COMMIT').length,0);
    assert.equal(r.writes.filter(w=>w.url.endsWith('/provider/control')&&w.body.action==='stop').length,0);
    r.fresh();for(const side of ['YES','NO'])r.quotes[side].askStatus='fresh';r.state.collectorReadyCommandId=1;
    await r.tick();await r.tick();
    assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'holding_to_settlement');
    assert.equal(r.events.filter(e=>e.event==='COMMIT').length,1);
    assert.equal(r.provider.analysisSession.deadline,deadline);
  }
});

test('Auto source readiness does not soften changed or incomplete current market identity',async()=>{
  for(const fault of ['source','round','collector','tab','native fingerprint','missing binding','expired window']){
    const r=rig({workflowWrites:true,settlement:true});
    assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits})).state,'running');
    const original=structuredClone(r.state.observationBinding),fingerprint=r.account.binding.contractFingerprint,window=structuredClone(r.state.observation.window);
    r.stale();r.state.collectorReadyCommandId=null;
    if(fault==='source')r.state.observationBinding.sourceUrl='https://robinhood.com/events/other';
    if(fault==='round')r.state.observationBinding.roundKey='other';
    if(fault==='collector')r.state.observationBinding.collectorCommandId=2;
    if(fault==='tab')r.state.observationBinding.eventTabId=2;
    if(fault==='native fingerprint')r.account.binding.contractFingerprint='other';
    if(fault==='missing binding')r.state.observationBinding=null;
    if(fault==='expired window')r.state.observation.window={start:iso(T-960000),end:iso(T-60000)};
    assert.equal((await r.automaticContext()).reason,'current_market_unverified',fault);
    await r.tick();assert.equal(r.status().state,'paused',fault);assert.equal(r.status().reason,'current_market_unverified',fault);
    r.state.observationBinding=original;r.account.binding.contractFingerprint=fingerprint;r.state.observation.window=window;
    r.fresh();r.state.collectorReadyCommandId=1;await r.tick();
    assert.equal(r.status().state,'paused',fault);assert.equal(r.events.filter(e=>e.event==='COMMIT').length,0,fault);
  }
});

test('Auto source readiness preserves explicit Stop and own uncertainty through quote recovery',async()=>{
  for(const fault of ['Stop','UNKNOWN']){
    const r=rig({workflowWrites:true,settlement:true});
    assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits})).state,'running');
    r.stale();r.state.collectorReadyCommandId=null;
    if(fault==='UNKNOWN'){r.order({kind:'UNKNOWN',reason:'submission_response_lost'});r.account.orders.submissionPendingQuantity=1;}
    await r.tick();
    if(fault==='UNKNOWN'){assert.equal(r.status().state,'paused');assert.equal(r.status().reason,'execution_uncertain');}
    else{const stopped=await r.invoke({type:'WORKFLOW_STOP'});assert.equal(stopped.state,'stopped');assert.equal(stopped.reason,'user_stopped');}
    r.fresh();r.state.collectorReadyCommandId=1;await r.tick();
    assert.equal(r.status().state,fault==='Stop'?'disarmed':'paused');assert.equal(r.events.filter(e=>e.event==='COMMIT').length,0);
  }
});

test('Auto source readiness keeps the original rollover horizon and waits for a verified successor',async()=>{
  const r=rig({workflowWrites:true,settlement:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits})).state,'running');
  const deadline=r.provider.analysisSession.deadline;
  r.advance(840000);r.account.observedAt=iso(T+840000);r.stale();r.state.collectorReadyCommandId=null;
  Object.assign(r.provider.safety,{ready:false,state:'syncing',boundaryGrace:true,recoveryDeadline:iso(T+960000)});
  await r.tick();assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'rollover_wait');
  r.nextCycle();const o=r.state.observation;o.terms={...o.terms,window:{...o.window}};o.roundKey=Market.roundKey(o.window,o.terms.threshold,o.sourceUrl);
  Object.assign(r.account.binding,{roundKey:o.roundKey,contractFingerprint:Public.contractFingerprint(o)});
  r.state.observationBinding.roundKey=o.roundKey;Object.assign(r.proposal,{roundKey:o.roundKey,contractFingerprint:r.account.binding.contractFingerprint});
  Object.assign(r.provider.safety,{ready:true,state:'healthy',boundaryGrace:false});
  await r.tick();assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'fresh_observed_quotes_required');
  assert.equal(r.events.filter(e=>e.event==='COMMIT').length,0);
  r.fresh();r.state.collectorReadyCommandId=1;await r.tick();await r.tick();
  assert.equal(r.status().state,'armed');assert.equal(r.events.filter(e=>e.event==='COMMIT').length,1);
  assert.equal(r.provider.analysisSession.deadline,deadline);assert.equal(r.provider.safety.recoveryDeadline,iso(T+960000));
});

test('actual background preparation uncertainty cannot become an automatic retry',async()=>{
  for(const evidence of ['UNKNOWN','SUBMITTING','submission quantity','ordinary miss']){
    let injected=false;
    const r=rig({workflowWrites:true,respond:(message,{account,setOrder})=>{
      if(message.event!=='PREPARE'||injected)return false;injected=true;
      setOrder({kind:evidence==='submission quantity'||evidence==='ordinary miss'?'PAUSED':evidence,reason:'request_outcome_unconfirmed'});
      if(evidence==='submission quantity')account.orders.submissionPendingQuantity=1;
      return true;
    }});
    await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});await r.tick();
    assert.equal(r.status().state,evidence==='ordinary miss'?'armed':'paused');
    assert.equal(r.status().reason,evidence==='ordinary miss'?'review_unverified':'execution_uncertain');
    r.order({kind:'IDLE'});r.account.orders.submissionPendingQuantity=0;r.advance(10000);r.account.observedAt=iso(T+10000);
    Object.assign(r.proposal,{inputAsOf:iso(T+10000),expiresAt:iso(T+25000)});await r.tick();
    assert.equal(r.events.filter(event=>event.event==='COMMIT').length,evidence==='ordinary miss'?1:0);
  }
});

test('Manual first click reports setup on the observer until Stop cancels the pending three cycles',async()=>{
  const gate=relayGate(),r=rig({workflowWrites:true,heartbeat:true,coldStart:true,collectorGate:gate.promise});
  r.provider.running=false;
  const start=r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,requireStopped:true,limits:{...r.limits,roundLimit:3}});
  const frame=async cycleId=>{
    const socket=r.sockets[0];
    socket.onmessage({data:JSON.stringify({type:'collect',generation:'cycle-1',cycleId,at:iso(T),jevRunning:false,safety:r.provider.safety})});
    await relayUntil(()=>socket.sent.length===cycleId);
    return socket.sent.at(-1).diagnostics.workflow;
  };
  try{
    await relayUntil(()=>r.writes.some(v=>v.url.endsWith('/collector')));
    const panel=await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(panel.setupPending,true);
    assert.equal(panel.remainingCycles,3);
    const pending=await frame(1);
    await r.invoke({type:'WORKFLOW_STOP'});
    assert.equal((await frame(2)).state,'stopped');
    assert.deepEqual(pending,{state:'starting',mode:'manual',reason:null,cycleLimit:3,remainingCycles:3,
      stopPending:false,recoveryPending:false,deadline:null});
  }finally{gate.resolve();await start;}
  assert.equal(r.status().state,'disarmed');
  assert.equal(r.writes.filter(w=>w.body.action==='start').length,0);
});

test('heartbeat carries public workflow state without financial details and cannot enrich provider requests',async()=>{
  const r=rig({workflowWrites:true,heartbeat:true});await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
  const socket=r.sockets[0];socket.onmessage({data:JSON.stringify({type:'collect',generation:'cycle-1',cycleId:1,at:iso(T),jevRunning:true,safety:r.provider.safety})});
  for(let n=0;n<20&&!socket.sent.length;n++)await new Promise(setImmediate);
  assert.equal(socket.sent.length,1);const health=socket.sent[0].diagnostics.workflow;
  assert.equal(health.mode,'manual');assert.equal(health.state,'running');assert.equal(health.cycleLimit,4);assert.equal(health.remainingCycles,4);
  assert.deepEqual(Object.keys(health).sort(),['cycleLimit','deadline','mode','reason','recoveryPending','remainingCycles','state','stopPending']);
  assert.equal(Object.hasOwn(health,'limits'),false);assert.equal(Object.hasOwn(health,'automatic'),false);assert.equal(Object.hasOwn(health,'spentCents'),false);
  assert.ok(r.writes.every(v=>!Object.hasOwn(v.body,'workflow')));assert.ok(Buffer.byteLength(JSON.stringify(socket.sent[0]))<1024);
});

test('workflow Stop requires affirmative native preparation Pause and blocks restart on unknown or malformed ACKs',async()=>{
  const good={kind:'OFF',reason:'user_pause',generation:1};
  for(const reply of [
    {status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'},order:{kind:'UNKNOWN'}},
    {},{status:{kind:'OFF'}},{status:{...good,reason:'request_timeout'}},{status:{...good,generation:-1}},
    {status:{...good,generation:'PRIVATE_CANARY'}},{status:good,order:{kind:'REVIEW_READY'}},
    {status:good,order:{kind:'UNKNOWN',reason:'user_pause',paused:true}},
    {status:good,order:{kind:'SUBMITTING',reason:'user_pause',paused:true}},
  ]){
    const r=rig({workflowWrites:true});await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
    r.pauseReply(reply);const stopped=await r.invoke({type:'WORKFLOW_STOP'});
    assert.equal(r.provider.running,false);assert.equal(r.provider.requestInFlight,false);
    assert.equal(r.provider.analysisResumePending,false);assert.equal(r.provider.forecastRefreshPending,false);
    assert.equal(stopped.state,'paused');assert.equal(stopped.reason,'stop_unconfirmed');assert.equal(stopped.stopPending,true);
    const starts=r.writes.filter(v=>v.body.action==='start').length;
    const restarting=await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});
    assert.equal(restarting.stopPending,true);assert.equal(r.writes.filter(v=>v.body.action==='start').length,starts);
    await r.invoke({type:'WORKFLOW_STATUS'});await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(r.writes.filter(v=>v.body.action==='stop').length,2,'bad Pause never replenishes the Stop retry budget');
    assert.equal(r.status().state,'disarmed');assert.equal(r.events.some(v=>['PREPARE','COMMIT','PREPARE_CANCEL'].includes(v.event)),false);
    r.pauseReply({status:{kind:'PAUSED',reason:'user_pause',generation:2},order:{kind:'PAUSED',reason:'user_pause'}});
    assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).state,'stopped','explicit retry can obtain affirmative Pause');
    assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits})).state,'running');
  }
});

test('collector dependency Stop retains its target until both acknowledgments are confirmed',async()=>{
  const r=rig({workflowWrites:true});
  const start={type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits};
  assert.equal((await r.invoke(start)).state,'running');
  r.state.enabled=false;
  r.pauseReply({status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}});
  const pending=await r.invoke({type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:r.state.collectorCommandId});
  assert.equal(pending.state,'paused');assert.equal(pending.reason,'stop_unconfirmed');assert.equal(pending.stopPending,true);
  assert.equal(r.provider.running,false);assert.equal(r.status().state,'disarmed');
  const starts=r.writes.filter(v=>v.body.action==='start').length;
  assert.equal((await r.invoke(start)).stopPending,true);
  assert.equal(r.writes.filter(v=>v.body.action==='start').length,starts);
  r.pauseReply(pauseAck());r.advance(1100);
  await r.invoke({type:'WORKFLOW_STATUS'});await new Promise(setImmediate);
  assert.equal(r.health().state,'paused');assert.equal(r.health().reason,'source_or_safety_paused');
  assert.equal(r.health().stopPending,false);assert.equal(r.health().recoveryPending,false);
  assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).reason,'user_stopped');
});

test('collector dependency Stop rejects untrusted senders and malformed reasons',async()=>{
  const r=rig({workflowWrites:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits})).state,'running');
  const dependency={type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:r.state.collectorCommandId};
  await r.invoke(dependency,{id:'owned',url:r.state.observation.sourceUrl,tab:{id:1},frameId:0});
  for(const fields of [{origin:'user_stopped'},{origin:null},{origin:['collector_dependency']},{reason:'countdown_complete'}]){
    await r.invoke({type:'WORKFLOW_STOP',...fields});
    assert.equal(r.health().state,'running');assert.equal(r.health().reason,null);
  }
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,0);
  assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).reason,'user_stopped');
});

test('collector dependency Stop cannot replace an existing explicit Stop target',async()=>{
  const r=rig({workflowWrites:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits})).state,'running');
  r.pauseReply({status:{kind:'UNKNOWN'}});
  assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).stopPending,true);
  r.state.enabled=false;
  const dependency={type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:r.state.collectorCommandId};
  for(let i=0;i<4;i++)assert.equal((await r.invoke(dependency)).stopPending,true);
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,2,'dependency requests cannot replenish the Stop retry budget');
  await new Promise(setImmediate);
  r.pauseReply(pauseAck());r.advance(1100);
  await r.invoke(dependency);await new Promise(setImmediate);
  assert.equal(r.health().state,'stopped');assert.equal(r.health().reason,'user_stopped');
  assert.equal((await r.invoke(dependency)).reason,'user_stopped');
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,2);
  r.provider.running=true;
  assert.equal((await r.invoke(dependency)).reason,'source_or_safety_paused');
  assert.equal(r.provider.running,false);
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,3);
});

test('collector dependency Stop shuts down an orphaned provider after a worker restart',async()=>{
  const r=rig({workflowWrites:true});
  r.state.enabled=false;
  assert.equal(r.health().reason,'not_started');assert.equal(r.provider.running,true);
  const stopped=await r.invoke({type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:r.state.collectorCommandId});
  assert.equal(r.provider.running,false);
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,1);
  assert.equal(r.events.filter(v=>v.event==='PAUSE').length,1);
  assert.equal(stopped.state,'paused');assert.equal(stopped.reason,'source_or_safety_paused');assert.equal(stopped.stopPending,false);
});

test('collector dependency Stop refuses a reenabled collector or superseded collector command without mutations',async()=>{
  const r=rig({workflowWrites:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits})).state,'running');
  const dependency={type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:r.state.collectorCommandId};
  const epochs=r.epochs(),before=r.events.length;
  assert.equal((await r.invoke(dependency)).status,'dependency_stop_superseded');
  r.state.enabled=false;r.state.collectorCommandId++;
  assert.equal((await r.invoke(dependency)).status,'dependency_stop_superseded');
  assert.equal(r.health().state,'running');assert.equal(r.provider.running,true);
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,0);
  assert.equal(r.events.length,before);assert.equal(r.epochs(),epochs);
});

test('collector dependency Stop is superseded while awaiting readback of an earlier terminal Stop',async()=>{
  const r=rig({workflowWrites:true});
  assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  r.state.enabled=false;r.provider.running=true;
  const epochs=r.epochs(),before=r.events.length;
  r.readHook(()=>{r.state.enabled=true;});
  const result=await r.invoke({type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:r.state.collectorCommandId});
  assert.equal(result.status,'dependency_stop_superseded');
  assert.equal(r.health().reason,'user_stopped');assert.equal(r.provider.running,true);
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,1);
  assert.equal(r.events.length,before);assert.equal(r.epochs(),epochs);
});

test('collector dependency Stop does not interrupt a new run started during storage verification',async()=>{
  const r=rig({workflowWrites:true});
  r.state.enabled=false;
  let release,entered;
  const gate=new Promise(resolve=>{release=resolve;}),reading=new Promise(resolve=>{entered=resolve;});
  r.storageRead(keys=>{if(Array.isArray(keys)&&keys.join(',')==='enabled,collectorCommandId'){entered();return gate;}});
  const result=r.invoke({type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:r.state.collectorCommandId});
  const first=await Promise.race([reading.then(()=>null),result]);assert.equal(first,null,'collector state must be verified before dispatch');
  r.state.enabled=true;
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits})).state,'running');
  r.state.enabled=false;
  const before=r.events.length,epochs=r.epochs();
  release();
  assert.equal((await result).status,'dependency_stop_superseded');
  assert.equal(r.health().state,'running');assert.equal(r.provider.running,true);
  assert.equal(r.writes.filter(v=>v.body.action==='stop').length,0);
  assert.equal(r.events.length,before);assert.equal(r.epochs(),epochs);
});

test('collector dependency Stop permits a never-initialized collector to shut down an orphan',async()=>{
  const r=rig({workflowWrites:true});delete r.state.enabled;delete r.state.collectorCommandId;
  const stopped=await r.invoke({type:'WORKFLOW_STOP',origin:'collector_dependency',collectorCommandId:null});
  assert.equal(r.provider.running,false);assert.equal(stopped.reason,'source_or_safety_paused');
  assert.equal(r.events.filter(v=>v.event==='PAUSE').length,1);
});

test('OFF and already-PAUSED native preparation ACKs confirm Stop while known broker orders remain uncanceled',async()=>{
  for(const kind of ['OFF','PAUSED'])for(const orderKind of ['PAUSED','PENDING','PARTIALLY_FILLED']){
    const r=rig({workflowWrites:true});await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
    const pending=orderKind!=='PAUSED';
    r.account.orders.pendingEntryQuantity=pending?1:0;
    r.order({kind:orderKind,reason:null});await r.invoke({type:'privateTicket',event:'READ'});
    r.pauseReply({status:{kind,reason:'user_pause',generation:2},order:{kind:orderKind,reason:'user_pause',...(pending?{paused:true}:{})}});
    const stopped=await r.invoke({type:'WORKFLOW_STOP'});
    assert.equal(stopped.state,'stopped');assert.equal(stopped.stopPending,false);assert.equal(stopped.recoveryPending,false);
    assert.equal(r.account.orders.pendingEntryQuantity,pending?1:0,'stopping preparations does not cancel a broker order');
    assert.equal(r.retained()[0].order.kind,orderKind);assert.equal(r.events.some(v=>['COMMIT','PREPARE_CANCEL'].includes(v.event)),false);
  }
});

test('one cold Manual Start establishes owned observations before requiring affirmative native Pause and starting Jev',async()=>{
  const r=rig({workflowWrites:true,coldStart:true});r.provider.running=false;r.provider.state='configured_stopped';
  assert.equal(r.state.eventTabId,null);assert.equal(r.state.enabled,false);
  const started=await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits});
  assert.equal(started.state,'running');assert.equal(started.mode,'manual');assert.equal(r.state.enabled,true);
  assert.equal(r.state.eventTabId,1);assert.equal(r.state.spotTabId,2);
  assert.equal(r.writes[0].url,'http://127.0.0.1:8765/collector');assert.equal(r.writes[0].body.active,true);
  assert.equal(r.events.filter(v=>v.event==='PAUSE').length,1);assert.equal(r.writes.filter(v=>v.body.action==='start').length,1);
  assert.equal(r.events.some(v=>['PREPARE','COMMIT'].includes(v.event)),false);assert.equal(r.status().state,'disarmed');
});

for(const mode of ['manual','auto'])for(const cycleLimit of [4,0]){
  test(`one header Start replaces two closed observer tabs and preserves ${mode}/${cycleLimit||'unlimited'}`,async()=>{
    const r=rig({workflowWrites:true}),opened=[],live=new Map([[99,{id:99,url:'https://example.org/'}]]);
    const send=r.tabs.sendMessage;
    r.tabs.get=async id=>{if(!live.has(id))throw Error('No tab');return live.get(id);};
    r.tabs.query=async()=>[...live.values()];
    r.tabs.create=async options=>{assert.equal(options.active,false);opened.push(options.url);
      const tab={id:100+opened.length,url:options.url,status:'complete'};live.set(tab.id,tab);return tab;};
    const ready=new Set();
    r.tabs.sendMessage=async(id,msg)=>{
      await r.tabs.get(id);
      if(msg.type==='observerStartupStatus'){
        if(!ready.has(id)){ready.add(id);throw Error('Receiving end does not exist');}
        return {status:'ready',role:id===101?'event':'spot',sourceUrl:live.get(id).url,collectorCommandId:r.state.collectorCommandId};
      }
      assert.ok(ready.has(id),'the native receiver must be installed before Pause');return send(id,msg);
    };
    r.storageRead(keys=>{
      // The public collector navigates to a verified event and publishes its fresh binding.
      if(!Array.isArray(keys)||!keys.includes('spot')||!r.state.enabled)return;
      if(r.state.eventTabId!==101)return;
      live.get(101).url=r.state.observation.sourceUrl;
      Object.assign(r.account.binding,{tabId:101,collectorCommandId:r.state.collectorCommandId});
      Object.assign(r.proposal,r.account.binding);
      r.state.collectorReadyCommandId=r.state.collectorCommandId;
      r.state.observationBinding={...r.account.binding,eventTabId:101};
    });
    if(!cycleLimit)r.provider.analysisSession.deadline=null;
    const options={type:'WORKFLOW_START',mode,cycleLimit,requireStopped:true,limits:{...r.limits,roundLimit:cycleLimit}};
    const [first,duplicate]=await Promise.all([r.invoke(options),r.invoke(options)]);
    assert.deepEqual(opened,['https://robinhood.com/prediction-markets','https://robinhood.com/crypto/BTC']);
    assert.equal(live.get(99).url,'https://example.org/');assert.deepEqual([r.state.eventTabId,r.state.spotTabId],[101,102]);
    assert.ok(r.state.collectorCommandId>1);assert.equal(r.writes.filter(w=>w.url.endsWith('/collector')&&w.body.active).length,1);
    for(const result of [first,duplicate]){assert.equal(result.state,'running',JSON.stringify(result));assert.equal(result.mode,mode);assert.equal(result.cycleLimit,cycleLimit);}
    assert.equal((await r.invoke(options)).reason,'run_already_active');
    assert.equal(r.writes.filter(w=>w.body.action==='start').length,1);assert.equal(r.events.filter(v=>v.event==='PAUSE').length,1);
    assert.equal(r.events.some(v=>['PREPARE','COMMIT'].includes(v.event)),false);
  });
}

test('public setup rejects a conflicting selection, preserves open tabs and reports a missing collector acknowledgement',async()=>{
  const gate=relayGate();
  const r=rig({workflowWrites:true,coldStart:true,workflowFetch:async url=>{
    if(url.endsWith('/collector')){await gate.promise;return new Response(JSON.stringify({status:'stopped'}));}
  }});
  r.tabs.create=()=>assert.fail('existing matching tabs should be reused');
  const manual={...runOptions(r),mode:'manual'};
  const first=r.invoke(manual);
  assert.equal((await r.invoke({...manual,mode:'auto'})).reason,'run_already_active');gate.resolve();
  const result=await first;assert.equal(result.status,'observations_not_ready');assert.equal(result.reason,'collector_not_confirmed');
  assert.equal(r.state.enabled,false);assert.equal(r.status().state,'disarmed');
  assert.equal(r.writes.some(w=>w.body.action==='start'),false);
});
test('Start selects the eligible sibling when a known market path opens the position source',async()=>{
  const r=rig({workflowWrites:true}),event=r.state.observation.sourceUrl,btc='https://robinhood.com/crypto/BTC';
  const tabs=[{id:1,url:event+'?source=event_contract_position'},{id:2,url:btc},{id:3,url:event+'?ref=markets'}];
  r.tabs.get=async id=>tabs.find(tab=>tab.id===id);r.tabs.query=async()=>tabs;
  r.tabs.create=()=>assert.fail('the clean sibling already exists');
  const result=await r.invoke({...runOptions(r),mode:'manual',cycleLimit:4,limits:r.limits});
  assert.equal(result.state,'running');assert.equal(r.state.eventTabId,3);assert.equal(r.state.spotTabId,2);
  assert.equal(r.writes.filter(w=>w.body.action==='start').length,1);
});

test('Start rejects a query-only navigation after the document reply during worker storage verification',async()=>{
  const r=rig({workflowWrites:true,timers:{setTimeout:(fn,ms)=>setTimeout(fn,ms===200?0:ms),clearTimeout}});
  const event=r.state.observation.sourceUrl,spot='https://robinhood.com/crypto/BTC',send=r.tabs.sendMessage;
  let href=event+'?ref=markets',replied=false;
  r.tabs.get=async id=>({id,url:id===1?href:spot});
  r.tabs.sendMessage=async(id,msg,...rest)=>{if(msg.type==='observerStartupStatus')replied=true;return send(id,msg,...rest);};
  r.storageRead(keys=>{if(replied&&Array.isArray(keys)&&keys.includes('collectorCommandId'))href=event+'?source=event_contract_position';});
  const result=await r.invoke({...runOptions(r),mode:'manual',cycleLimit:4,limits:r.limits});
  assert.equal(result.status,'observations_not_ready');assert.equal(r.writes.some(w=>w.body.action==='start'),false);
});
test('Start preserves collector generation verification while the final URL read is pending',async()=>{
  const r=rig({workflowWrites:true}),send=r.tabs.sendMessage;let replied=false,checked=false,changed=false;
  r.tabs.sendMessage=async(id,msg,...rest)=>{if(msg.type==='observerStartupStatus')replied=true;return send(id,msg,...rest);};
  r.storageRead(keys=>{if(replied&&Array.isArray(keys)&&keys.includes('collectorCommandId'))checked=true;});
  r.tabRead(id=>{if(id===1&&checked&&!changed){changed=true;const oldValue=r.state.collectorCommandId++;
    r.changes()({collectorCommandId:{oldValue,newValue:r.state.collectorCommandId}},'local');}});
  const result=await r.invoke({...runOptions(r),mode:'manual',cycleLimit:4,limits:r.limits});
  assert.equal(changed,true);assert.equal(result.reason,'collector_changed');assert.equal(r.writes.some(w=>w.body.action==='start'),false);
});

for(const enabled of [true,false])test('R1 Start waits for loading reused tabs before native Pause, enabled='+enabled,async()=>{
  const r=rig({workflowWrites:true});r.state.enabled=enabled;
  const send=r.tabs.sendMessage,ready=new Set(),seen=new Set();
  r.tabs.create=()=>assert.fail('reused tabs must stay in place');
  r.tabs.sendMessage=async(id,message,...args)=>{
    if(message.type==='observerStartupStatus'){
      if(!seen.has(id)){seen.add(id);throw Error('Receiving end does not exist');}
      ready.add(id);
    }else if(message.event==='PAUSE'&&ready.size!==2)throw Error('Receiving end does not exist');
    return send(id,message,...args);
  };
  const result=await r.invoke({...runOptions(r),mode:'manual',cycleLimit:4,limits:r.limits});
  assert.equal(result.state,'running');assert.deepEqual([...ready].sort(),[1,2]);
  assert.equal(r.events.filter(m=>m.event==='PAUSE').length,1);assert.equal(r.writes.filter(w=>w.body.action==='start').length,1);
});

for(const change of ['role','url','generation','stale_receiver','stop'])test('R1 observer handshake rejects '+change+' before workflow admission',async()=>{
  const r=rig({workflowWrites:true,timers:{setTimeout:(fn,ms)=>setTimeout(fn,ms===200?0:ms),clearTimeout}});
  const send=r.tabs.sendMessage,gate=relayGate();let entered=false;
  r.tabs.sendMessage=async(id,msg,...args)=>{
    const value=await send(id,msg,...args);
    if(id!==1||msg.type!=='observerStartupStatus')return value;
    entered=true;
    if(change==='stop')await gate.promise;
    if(change==='generation')r.state.collectorCommandId++;
    if(change==='role')return {...value,role:'spot'};
    if(change==='url')return {...value,sourceUrl:'https://robinhood.com/events/unrelated'};
    if(change==='stale_receiver')return {...value,collectorCommandId:r.state.collectorCommandId-1};
    return value;
  };
  const pending=r.invoke({...runOptions(r),mode:'manual',cycleLimit:4,limits:r.limits});
  if(change==='stop'){await relayUntil(()=>entered);await r.invoke({type:'WORKFLOW_STOP'});gate.resolve();}
  const result=await pending;
  if(change==='stop')assert.equal(result.state,'stopped');
  else assert.equal(result.reason,change==='generation'?'collector_changed':'observer_document_unavailable');
  assert.equal(r.writes.some(w=>w.body.action==='start'),false);assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
});

test('a new worker retries unconfirmed collector activation even with enabled and valid tab IDs',async()=>{
  const r=rig({workflowWrites:true});r.state.collectorActivationPending=r.state.collectorCommandId;
  const start=await r.invoke({...runOptions(r),mode:'manual',cycleLimit:4,limits:r.limits});
  assert.equal(start.state,'running');assert.equal(r.state.collectorActivationPending,null);
  assert.equal(r.writes[0].url,'http://127.0.0.1:8765/collector');assert.ok(r.writes[0].body.commandId>1);
});

test('Stop during deferred observation setup prevents a late provider Start or automatic arm',async()=>{
  let release;const gate=new Promise(resolve=>release=resolve),r=rig({workflowWrites:true,coldStart:true,collectorGate:gate});
  r.provider.running=false;r.provider.state='configured_stopped';
  const starting=r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});
  while(!r.writes.some(v=>v.url.endsWith('/collector')))await new Promise(setImmediate);
  assert.equal(r.state.eventTabId,1);assert.equal((await r.invoke({type:'WORKFLOW_STOP'})).state,'stopped');
  release();assert.equal((await starting).state,'stopped');assert.equal(r.writes.filter(v=>v.body.action==='start').length,0);
  assert.equal(r.events.some(v=>['ARM','PREPARE','COMMIT'].includes(v.event)),false);assert.equal(r.status().state,'disarmed');
  assert.equal(r.state.enabled,false,'a late collector response cannot finish the canceled activation');
});
test('a manual workflow submit consumes one cycle entry and stopped workflow rejects new preparations',async()=>{
  const r=rig({workflowWrites:true,manualBuy:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits})).state,'running');
  const unstamped=r.manualProposal();
  const authority=(await r.invoke({type:'RESEARCH_ENTRY_STATUS',roundKey:unstamped.roundKey})).authority;
  const prepare=proposal=>r.invoke({type:'privateTicket',event:'PREPARE',proposal,expiresAt:T+8000});
  const stale={...authority,instance:'00000000-0000-4000-8000-000000000001'};
  for(const proposal of [unstamped,{...unstamped,entryAuthority:stale}])
    assert.equal((await prepare(proposal)).order.reason,'research_entry_changed');
  assert.equal(r.events.some(m=>m.event==='PREPARE'),false);
  const proposal={...unstamped,entryAuthority:authority};
  const prepared=await prepare(proposal);
  assert.equal(prepared.order.kind,'REVIEW_READY');
  assert.equal(prepared.order.review.feesCents,2);
  const result=await r.invoke({type:'privateTicket',event:'COMMIT',reviewId:prepared.order.review.id,proposal,expiresAt:T+2000});
  assert.equal(result.order.kind,'FILLED');assert.equal((await prepare(proposal)).order.reason,'cycle_action_limit_reached');
  await r.invoke({type:'WORKFLOW_STOP'});
  assert.equal((await prepare(proposal)).order.reason,'workflow_not_running');assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1);
});
async function heldAutoCycle(){
  const r=rig({workflowWrites:true});
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:{...r.limits,maxOrders:4}})).state,'running');
  await r.tick();assert.equal(r.account.position.state,'held');
  Object.assign(r.proposal,{id:'close-decision',action:'CLOSE',probability:.1});
  await r.tick();await new Promise(setImmediate);
  assert.equal(r.account.position.state,'held');assert.equal(r.provider.running,true);assert.notEqual(r.provider.lastForecast,null);
  assert.equal(r.status().reason,'holding_to_settlement');assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1);
  return r;
}
test('confirmed held auto cycle stays armed with its original forecast and no automatic sale',async()=>{
  const r=await heldAutoCycle(),mutations=r.events.filter(event=>event.event!=='READ').length;
  await r.tick();const status=await r.invoke({type:'WORKFLOW_STATUS'});
  assert.equal(status.state,'running');assert.equal(status.reason,null);assert.equal(r.status().state,'armed');
  assert.equal(r.status().reason,'holding_to_settlement');assert.equal(r.provider.running,true);assert.equal(status.remainingCycles,4);
  assert.equal(r.events.filter(event=>event.event!=='READ').length,mutations);
  assert.equal(r.writes.some(write=>write.body.action==='stop'),false);
  assert.equal(r.events.filter(event=>event.event==='COMMIT').length,1);
});

test('an exhausted Unlimited dollar limit cannot force an automatic sale of a held position',async()=>{
  for(const cap of [46,47]){
  const r=rig({workflowWrites:true});r.provider.analysisSession.deadline=null;
  const limits={...r.limits,maxSpendCents:cap,maxOrders:4,roundLimit:0,maxContractsPerCycle:1,runningCostCentsPerOrder:2};
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:0,limits})).state,'running');
  await r.tick();assert.equal(r.account.position.state,'held');assert.equal(r.provider.running,true);
  Object.assign(r.proposal,{id:'budget-close',action:'CLOSE',probability:.1});
  await r.tick();assert.equal(r.account.position.state,'held');
  await r.tick();await new Promise(setImmediate);
  const status=await r.invoke({type:'WORKFLOW_STATUS'});
  assert.equal(status.state,'running');assert.equal(status.remainingCycles,null);assert.equal(r.status().reason,'holding_to_settlement');
  assert.equal(status.spentCents,46);assert.equal(r.provider.running,true);
  assert.equal(r.writes.filter(item=>item.body.action==='stop').length,0);
  assert.equal(r.writes.filter(item=>item.body.action==='wait_next_cycle').length,0);
  assert.equal(r.events.filter(item=>item.event==='COMMIT').length,1);
  }
});
test('waiting without completed-cycle proof or with stale sources holds actions while the run stays armed',async()=>{
  const missing=rig({workflowWrites:true});await missing.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:missing.limits});
  const missingCommits=missing.events.filter(event=>event.event==='COMMIT').length;
  missing.provider.state='waiting_for_next_cycle';missing.provider.lastForecast=null;await missing.tick();
  assert.equal(missing.status().state,'armed');assert.equal(missing.status().reason,'forecast_unavailable_or_changed');
  assert.equal(missing.events.filter(event=>event.event==='COMMIT').length,missingCommits,'no action while the forecast is missing');
  const stale=await heldAutoCycle(),staleCommits=stale.events.filter(event=>event.event==='COMMIT').length;
  stale.stale();await stale.tick();assert.equal(stale.status().state,'armed');
  assert.equal(stale.status().reason,'fresh_observed_quotes_required');
  assert.equal(stale.events.filter(event=>event.event==='COMMIT').length,staleCommits,'no action on stale quotes');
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

test('automatic context permits a sole held-side bid for management while entry and unknown orders remain blocked',async()=>{
 const r=rig();Object.assign(r.quotes.YES,{status:'partial',bidStatus:'fresh',askStatus:'unavailable',bid:40,ask:null});
 Object.assign(r.quotes.NO,{status:'unavailable',bidStatus:'unavailable',askStatus:'unavailable',bid:null,ask:null});
 assert.equal((await r.automaticContext()).ready,false);
 r.account.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};Object.assign(r.proposal,{action:'CLOSE',id:'held-close'});
 assert.equal((await r.automaticContext()).ready,true);assert.equal(r.events.filter(x=>x.event!=='READ').length,0);
 r.account.orders.state='unknown';assert.equal((await r.automaticContext()).ready,false);
 r.account.orders.state='known';r.quotes.YES.bid=null;r.quotes.YES.bidStatus='unavailable';assert.equal((await r.automaticContext()).ready,false);
});

test('a resting Auto order is cancelled end to end and both ledgers release its slot for a new entry',async()=>{
  const native={id:'native-1',action:'BUY',side:'YES',quantity:1,limitCents:40,filledQuantity:0,remainingQuantity:1};
  const r=rig({workflowWrites:true,respond:(m,{account,setOrder,now})=>{
    account.observedAt=iso(now());
    if(m.event==='PREPARE_CANCEL'){setOrder({kind:'REVIEW_READY',review:{id:'cancel-review',verified:true,action:'CANCEL',orderId:m.orderId}});return true;}
    if(m.event==='COMMIT'&&m.reviewId==='cancel-review'){
      account.orders={...account.orders,pendingEntryQuantity:0,items:[{...native,status:'CANCELED'}]};
      setOrder({kind:'CANCELED',review:{id:'cancel-review',action:'CANCEL'},result:{...native,status:'CANCELED'}});return true;}
    if(m.event==='COMMIT'&&!resting){resting=true;account.orders={...account.orders,pendingEntryQuantity:1,items:[{...native,status:'PENDING'}]};
      setOrder({kind:'PENDING',review:{id:'review'},result:{...native,status:'PENDING'}});return true;}
    return false;}});
  let resting=false;
  assert.equal((await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits})).state,'running');
  await r.tick();assert.equal(r.status().reason,'order_pending');
  r.advance(120000);r.account.observedAt=iso(T+120000);await r.tick();
  assert.ok(r.events.some(e=>e.event==='PREPARE_CANCEL'&&e.orderId==='native-1'));
  r.advance(1000);r.account.observedAt=iso(T+121000);await r.tick();
  assert.equal(r.status().state,'armed');assert.equal(r.status().reason,'order_canceled');
  const workflow=await r.invoke({type:'WORKFLOW_STATUS'});
  assert.equal(workflow.state,'running');assert.equal(workflow.spentCents,1,'only the running-cost allowance stays charged');
  r.account.orders={...r.account.orders,items:[]};
  r.advance(10000);const at=T+131000;r.account.observedAt=iso(at);Object.assign(r.proposal,{id:'second-entry',inputAsOf:iso(at),expiresAt:iso(at+15000)});
  await r.tick();
  assert.equal(r.events.filter(e=>e.event==='COMMIT').length,3,'entry, cancel, and a new entry in the same quarter');
  assert.equal(r.account.position.state,'held');
});

for(const side of ['YES','NO'])test('automatic context accepts a fresh entry ask with a stale opposite '+side+' quote',async()=>{
 const r=rig(),other=side==='YES'?'NO':'YES';
 Object.assign(r.quotes[side],{status:'partial',bidStatus:'unavailable',askStatus:'fresh',bid:null,ask:40});
 Object.assign(r.quotes[other],{status:'stale',bidStatus:'stale',askStatus:'stale',bid:57,ask:59});
 assert.equal((await r.automaticContext()).ready,true);assert.equal(r.events.filter(x=>x.event!=='READ').length,0);
 r.quotes[side].ask=null;r.quotes[side].askStatus='unavailable';assert.equal((await r.automaticContext()).ready,false);
});

test('observer resets once per browser lifetime and keeps a started worker on wake',async()=>{
  const saved={},session={async get(key){return {[key]:saved[key]};},async set(values){Object.assign(saved,values);}};
  for(const cold of [true,false,true]){
    if(cold)delete saved.observerInitialized;
    const r=rig({workflowWrites:true,observerSession:session});
    const check=()=>r.invoke({type:'checkTab'},{id:'owned',url:r.state.observation.sourceUrl,tab:{id:1,url:r.state.observation.sourceUrl}});
    // The content script can ask while storage still says enabled from the last lifetime.
    assert.equal(await check(),!cold);
    assert.equal(r.state.enabled,!cold);assert.equal(saved.observerInitialized,true);
    if(cold){
      assert.equal(r.state.jevRunning,false);assert.equal(r.state.observationBinding,null);
      assert.equal(r.state.collectorReadyCommandId,null);assert.ok(r.state.collectorCommandId>1);
    }else assert.equal(r.state.collectorCommandId,1);
    const [a,b]=await Promise.all([r.invoke({type:'OBSERVER_START'}),r.invoke({type:'OBSERVER_START'})]);
    assert.equal(a.status,'started');assert.equal(b.status,'started');
    assert.equal(await check(),true);assert.equal(r.writes.length,cold?1:0);
    assert.ok(r.writes.every(w=>w.url.endsWith('/collector')&&w.body.active===true));
    assert.deepEqual(r.events,[]);assert.equal(r.status().state,'disarmed');
  }
});
test('observer lifetime read failure and foreign or malformed Start stay stopped',async()=>{
  const r=rig({observerSession:{async get(){throw Error('read failed');}}});
  const cmd={type:'OBSERVER_START'};
  assert.equal(await r.invoke(cmd,{id:'other',url:'chrome-extension://owned/sidepanel.html'}),null);
  assert.equal(await r.invoke({...cmd,mode:'auto'}),null);
  assert.equal((await r.invoke(cmd)).reason,'observer_initialization_failed');
  assert.equal(r.state.enabled,false);assert.equal(r.writes.length,0);
});
for(const mode of ['manual','auto'])test(mode+' Start shares observer setup and waits for the matching live event pair before admission',async()=>{
  const r=autoThree({coldStart:true,pairOnStart:false}),cmd={type:'OBSERVER_START'};
  const first=r.invoke(cmd),start=r.invoke({...runOptions(r),mode});
  await relayUntil(()=>r.state.enabled);
  assert.deepEqual(r.writes.map(w=>w.body.active),[true]);
  assert.equal(r.events.length,0);
  r.state.collectorReadyCommandId=r.state.collectorCommandId;
  r.state.observationBinding={...r.account.binding,eventTabId:1,collectorCommandId:r.state.collectorCommandId-1};
  r.stale();await new Promise(resolve=>setTimeout(resolve,550));
  assert.equal(r.events.length,0);assert.equal(r.writes.length,1);
  r.fresh();r.account.binding.collectorCommandId=r.state.observationBinding.collectorCommandId=r.state.collectorCommandId;
  assert.equal((await first).status,'started');const admitted=await start;assert.equal(admitted.state,'running',admitted.reason);
  assert.equal(r.writes.filter(w=>w.body.action==='start').length,1);
  assert.ok(!r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)));
});
test('observer Stop cancels setup before an unfinished activation can enable collection',async()=>{
  const gate=relayGate(),r=rig({coldStart:true,collectorGate:gate.promise,workflowWrites:true});
  const first=r.invoke({type:'OBSERVER_START'});
  await relayUntil(()=>r.writes.length===1);
  assert.equal((await r.invoke({type:'OBSERVER_CANCEL_START'})).status,'received');
  gate.resolve();assert.equal((await first).reason,'collector_changed');
  assert.equal(r.state.enabled,false);assert.equal(r.events.length,0);
});
test('old receiver is refreshed once after five seconds and never during a valid page reply',async()=>{
  const r=rig({workflowWrites:true,timers:{setTimeout:(fn,ms)=>setTimeout(fn,ms===200?1:ms),clearTimeout}});
  const send=r.tabs.sendMessage,reloaded=[];let attempts=0;
  r.tabRead(()=>({status:'complete'}));
  r.tabs.reload=async id=>{reloaded.push(id);};
  r.tabs.sendMessage=async(id,m,...args)=>{
    if(id===2&&m.type==='observerStartupStatus'&&++attempts<=4){
      r.advance(2000);throw Error('Could not establish connection. Receiving end does not exist.');
    }
    return send(id,m,...args);
  };
  const result=await r.invoke({type:'OBSERVER_START'});
  assert.equal(result.status,'started');assert.deepEqual(reloaded,[2]);assert.equal(r.events.length,0);
});

for(const mode of ['manual','auto'])for(const change of ['navigation','stale','document','collector','market']){
  test(mode+' rechecks the observed pair after configuration before starting Jev: '+change,async()=>{
    let configured=false;
    const r=autoThree({workflowFetch:async url=>{
      if(!url.endsWith('/provider/settings'))return;
      configured=true;
      if(change==='navigation'){
        const hub='https://robinhood.com/prediction-markets';
        r.tabRead(id=>id===1?{url:hub}:{});
        r.updateTab(1,{url:hub,status:'loading'});
      }else if(change==='stale')r.stale();
      else if(change==='collector')r.state.collectorReadyCommandId=null;
      else if(change==='market')r.state.observationBinding.roundKey=r.state.observation.roundKey='next';
      else{
        const send=r.tabs.sendMessage;
        r.tabs.sendMessage=async(id,m,...args)=>{
          const reply=await send(id,m,...args);
          return id===2&&m.type==='observerStartupStatus'?{...reply,documentId:'new-spot'}:reply;
        };
      }
    }});
    const result=await r.invoke({...runOptions(r),mode});
    assert.equal(configured,true);
    assert.equal(r.writes.some(w=>w.body.action==='start'),false);
    assert.equal(result.state,'paused');assert.equal(result.diagnostic.stage,'source_wait');
    assert.equal(result.diagnostic.code,'observer_tab_changed');
    assert.equal(r.status().state,'disarmed');
    assert.equal(r.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
    if(change==='navigation')assert.equal(r.state.observationBinding,null);
  });
}

function slowStartup({heartbeatReturns=true,authenticated=false}={}){
  let elapsed=0,r,cycle=0,disconnectedAt=null;
  const timers={setTimeout(fn,ms){
    if(ms!==500&&ms!==200)return setTimeout(fn,ms);
    return setImmediate(()=>{elapsed+=ms;r.advance(ms);r.account.observedAt=iso(T+elapsed);fn();});
  },clearTimeout};
  const generation=()=>r.sockets.length===1?'original':'restored';
  const pulse=jevRunning=>{
    const socket=r.sockets.at(-1),gen=generation(),captureAt=iso(T+elapsed);
    r.transport({connected:true,instanceId:socket.instanceId,generation:gen,disconnectSequence:r.sockets.length-1,
      hardDisconnectSequence:0,lastDisconnectReason:disconnectedAt===null?null:'capture_ack_timeout',lastDisconnectedAt:disconnectedAt});
    r.provider.safety.observerGeneration=gen;
    socket.onmessage({data:JSON.stringify({type:'collect',generation:gen,cycleId:++cycle,
      at:captureAt,jevRunning,safety:r.provider.safety})});
  };
  r=autoThree({coldStart:true,pairOnStart:false,heartbeat:true,settlement:authenticated,startupTransport:authenticated,timers,workflowFetch:async(url,options)=>{
    if(heartbeatReturns&&url.endsWith('/provider/control')&&JSON.parse(options.body).action==='start'){
      if(authenticated)pulse(true);
      else r.sockets.at(-1).onmessage({data:JSON.stringify({type:'collect',generation:'restored',cycleId:1,
        at:iso(T+elapsed),jevRunning:true,safety:{ready:true,state:'healthy'}})});
    }
  }});
  r.provider.settings.intervalSeconds=24;
  const pair=()=>{
    r.account.binding.collectorCommandId=r.state.collectorReadyCommandId=r.state.collectorCommandId;
    r.state.observationBinding={...r.account.binding,eventTabId:1};
    if(authenticated){
      const at=iso(T+elapsed),o=r.state.observation,gen=generation(),health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
      Object.assign(o,{observedAt:at,sourceHealth:health,
        acquisition:{status:'paired',generation:gen,cycleId:cycle+1,pairSkewMs:0,eventReadAt:at,spotReadAt:at,capturedAt:at}});
      for(const p of o.pairs)Object.assign(p,{observedAt:at,quoteEvidence:{...p.quoteEvidence,
        sourceUpdatedAt:at,receivedAt:at,validatedAt:at,identityVerifiedAt:at,metadataReceivedAt:at}});
      r.state.spot={price:'$101.00',observedAt:at,...health};
      Object.assign(r.proposal,{inputAsOf:at,expiresAt:iso(T+elapsed+15000)});
    }
    r.fresh();
  };
  const send=r.tabs.sendMessage;
  let onProbe=()=>{};
  r.tabs.sendMessage=async(id,message,...args)=>{
    if(id===2&&message.type==='observerStartupStatus'){
      await onProbe(elapsed);
      if(authenticated&&r.sockets.length)pulse(heartbeatReturns&&r.provider.running);
    }
    return send(id,message,...args);
  };
  const disconnect=()=>{
    disconnectedAt=iso(T+elapsed);
    r.sockets.at(-1).onclose();
  };
  return {r,pair,disconnect,elapsed:()=>elapsed,probe:fn=>{onProbe=fn;}};
}
async function waitForSetup(r,first){
  if(!first.autoStartPending)return first;
  let status=first;
  for(let i=0;i<200&&status.state==='starting';i++){
    await new Promise(setImmediate);
    status=await r.invoke({type:'WORKFLOW_STATUS'});
  }
  return status;
}

for(const mode of ['manual','auto']){
  test(mode+' one click retains a slow BTC start through disconnect and duplicate requests',async()=>{
    const {r,probe,pair,disconnect,elapsed}=slowStartup({authenticated:mode==='auto'}),request={...runOptions(r),mode};
    let disconnected=false;
    probe(ms=>{
      if(ms>=6000&&!disconnected){disconnect();disconnected=true;}
      if(ms>=31000)pair();
    });
    const first=r.invoke(request),duplicate=r.invoke(structuredClone(request));
    const conflict=await r.invoke({...request,limits:{...request.limits,minRating:8}});
    assert.equal(conflict.reason,'run_already_active');
    const initial=await first;
    assert.deepEqual(await duplicate,initial);
    if(mode==='auto'){
      assert.equal(initial.autoStartPending,true);
      assert.equal(initial.automatic.state,'disarmed');
      assert.equal(initial.deadline,iso(T-60000+3*900000));
      assert.equal(r.writes.filter(w=>w.body.action==='start').length,0);
    }
    const result=await waitForSetup(r,initial);
    assert.equal(result.state,'running',result.reason);
    if(mode==='auto'){
      assert.equal(result.deadline,initial.deadline);
      assert.equal(result.automatic.limits.maxLossCents,request.limits.maxSpendCents);
    }
    assert.ok(elapsed()>=31000);assert.equal(r.sockets.length,2);
    assert.equal(result.mode,mode);assert.equal(result.remainingCycles,3);
    assert.equal(result.limits.maxSpendCents,request.limits.maxSpendCents);
    assert.equal(r.writes.filter(w=>w.body.action==='start').length,1);
    assert.equal(r.writes.filter(w=>w.body.intervalSeconds===24).length,1);
    assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  });
  test(mode+' one click expires once without a pair and ignores late recovery',async()=>{
    const {r,elapsed,pair}=slowStartup();
    const result=await r.invoke({...runOptions(r),mode});
    assert.equal(result.reason,'observer_pair_unavailable');
    assert.ok(elapsed()>=60000&&elapsed()<61000);
    pair();await relayFlush();
    const status=await r.invoke({type:'WORKFLOW_STATUS'});
    assert.equal(status.state,'stopped');
    if(mode==='manual'){
      assert.equal(status.reason,'startup_data_unavailable');
      assert.equal(status.cycleLimit,3);assert.equal(status.remainingCycles,3);assert.equal(status.deadline,null);
      assert.equal(status.diagnostic,undefined);
    }
    assert.equal(r.writes.some(w=>w.body.action==='start'),false);
    assert.equal(r.events.length,0);
  });
  test(mode+' one click can be stopped from another panel while a receiver is pending',async()=>{
    const {r,probe,pair}=slowStartup(),gate=relayGate();
    let waiting=false;
    probe(async ms=>{if(ms>=3000){waiting=true;await gate.promise;pair();}});
    const first=r.invoke({...runOptions(r),mode});
    await relayUntil(()=>waiting);
    const status=await r.invoke({type:'WORKFLOW_STATUS'});
    const stop=await r.invoke({type:'WORKFLOW_STOP'});
    gate.resolve();await first;
    assert.equal(status.setupPending,true);assert.equal(status.mode,mode);assert.equal(status.cycleLimit,3);
    assert.equal(stop.state,'stopped');
    assert.equal(r.writes.some(w=>w.body.action==='start'),false);
    assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  });
}


for(const mode of ['manual','auto']){
  for(const change of ['rollover','new collector','late pair']){
    test(mode+' one click rejects '+change+' while BTC is loading',async()=>{
      const {r,pair,probe}=slowStartup();
      probe(ms=>{
        if(ms===0){pair();r.stale();}
        if(ms<27000)return;
        if(change==='new collector')r.state.collectorCommandId++;
        if(change==='rollover')r.account.binding.roundKey=r.state.observation.roundKey='new contract';
        if(change==='late pair')r.advance(34000);
        pair();
      });
      const result=await r.invoke({...runOptions(r),mode});
      assert.equal(result.reason,change==='late pair'?'observer_pair_unavailable':'collector_changed');
      assert.equal(r.writes.some(w=>w.body.action==='start'),false);
      assert.equal(r.status().state,'disarmed');
    });
  }
}
test('authenticated Auto expires on its confirmed countdown without a pair',async()=>{
  const {r}=slowStartup({authenticated:true});
  const start=await r.invoke({...runOptions(r),cycleLimit:1,limits:{...r.limits,roundLimit:1}});
  assert.equal(start.autoStartPending,true);
  assert.equal(start.deadline,iso(T+840000));
  r.advance(840001);
  await relayFlush();
  const terminal=await r.invoke({type:'WORKFLOW_STATUS'});
  assert.equal(terminal.state,'completed');
  assert.equal(terminal.mode,'auto');
  assert.equal(terminal.remainingCycles,0);
  assert.equal(terminal.deadline,start.deadline);
  assert.equal(r.status().state,'disarmed');
  assert.equal(r.writes.some(w=>w.body.action==='start'),false);
  assert.equal(r.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
});

test('auto one click remains disarmed when Jev status never recovers',async()=>{
  const {r,probe,pair}=slowStartup({heartbeatReturns:false,authenticated:true});
  probe(ms=>{if(ms>=31000)pair();});
  const result=await waitForSetup(r,await r.invoke(runOptions(r)));
  assert.equal(result.reason,'automatic_not_ready');
  assert.equal(r.status().state,'disarmed');
  assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
});

for(const mode of ['manual','auto']){
  test(mode+' one click gets past a hung receiver and ignores its stale answer',async()=>{
    const gate=relayGate(),timers={setTimeout(fn,ms){
      return ms===1500||ms===200?setTimeout(fn,0):setTimeout(fn,ms);
    },clearTimeout};
    const r=autoThree({timers}),send=r.tabs.sendMessage;
    let attempts=0;
    r.tabs.sendMessage=async(id,m,...args)=>{
      if(m.type==='observerStartupStatus'&&id===2&&++attempts===1)return gate.promise;
      return send(id,m,...args);
    };
    const started=await r.invoke({...runOptions(r),mode});
    assert.equal(started.state,'running');
    assert.ok(attempts>1);
    await r.invoke({type:'WORKFLOW_STOP'});
    gate.resolve({status:'ready',role:'spot',documentId:'retired',collectorCommandId:1,sourceUrl:'https://robinhood.com/crypto/BTC'});
    await relayFlush();
    assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).state,'stopped');
    assert.equal(r.writes.filter(w=>w.body.action==='start').length,1);
    assert.equal(r.status().state,'disarmed');
  });

  test(mode+' one click rejects a rollover during the provider start reply',async()=>{
    const r=autoThree({workflowFetch:async(url,options)=>{
      if(url.endsWith('/provider/control')&&JSON.parse(options.body).action==='start'){
        r.state.observationBinding.roundKey=r.state.observation.roundKey='next';
      }
    }});
    const result=await r.invoke({...runOptions(r),mode});
    assert.equal(result.state,'paused');
    assert.equal(result.diagnostic.code,'observer_tab_changed');
    assert.equal(r.provider.running,false);
    assert.equal(r.status().state,'disarmed');
    assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  });
}

for(const mode of ['manual','auto']){
  test(mode+' one click binds the current contract before the first BTC reply',async()=>{
    const r=autoThree(),send=r.tabs.sendMessage;
    r.tabs.sendMessage=async(id,message,...args)=>{
      if(id===2&&message.type==='observerStartupStatus'){
        r.state.observationBinding.roundKey=r.account.binding.roundKey=r.state.observation.roundKey='next';
      }
      return send(id,message,...args);
    };
    const result=await r.invoke({...runOptions(r),mode});
    assert.equal(result.reason,'collector_changed');
    assert.equal(r.writes.some(w=>w.body.action==='start'),false);
    assert.equal(r.status().state,'disarmed');
  });
}

test('auto one click keeps the original market through the final private arm check',async()=>{
  const {r,probe,pair}=slowStartup({authenticated:true});let changed=false;
  probe(ms=>{if(ms>=1500)pair();});
  r.storageRead(keys=>{
    if(changed||!r.provider.running||!Array.isArray(keys)||!keys.includes('jevRunning')||!keys.includes('orderSizing'))return;
    changed=true;
    r.state.observationBinding.roundKey=r.account.binding.roundKey=r.state.observation.roundKey='next';
    r.changes()({observation:{oldValue:{roundKey:'round'},newValue:r.state.observation}},'local');
  });
  const initial=await r.invoke(runOptions(r));
  assert.equal(initial.autoStartPending,true);
  const result=await waitForSetup(r,initial);
  assert.ok(r.sockets[0].sent.some(frame=>frame.type==='cycle'&&frame.generation==='original'));
  assert.equal(r.writes.filter(w=>w.body.action==='start').length,1);
  assert.equal(changed,true);
  assert.equal(result.state,'paused');
  assert.equal(r.status().state,'disarmed');
  assert.equal(r.provider.running,false);
  assert.equal(r.events.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
});

test('a native OFF acknowledgment cannot supply missing or mismatched Auto loss proof',async()=>{
  for(const fault of ['missing','stale','run','revision']){
    const r=rig({workflowWrites:true,lossProof:proof=>{
      assert.ok(proof);
      if(fault==='missing')return null;
      if(fault==='stale')return {...proof,checkedAt:proof.checkedAt-5000};
      if(fault==='run')return {...proof,runId:'other-run'};
      return {...proof,revision:proof.revision+1};
    }});
    const status=await r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:4,limits:r.limits});
    assert.equal(status.state,'paused',fault);
    assert.equal(status.startBlocker,'own_ledger_unavailable',fault);
    assert.equal(r.status().state,'disarmed',fault);
    assert.equal(r.events.some(event=>['PREPARE','COMMIT'].includes(event.event)),false,fault);
  }
});
