'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const M=require('../extension/market.js'),P=require('../extension/public-records.js'),S=require('../extension/order-sizing.js');
const Proposals=require('../extension/proposals.js'),AutoSession=require('../extension/auto-session.js'),Controller=require('../extension/order-controller.js');
const OwnOrders=require('../extension/own-orders.js'),OwnOrderReceipt=require('../extension/own-order-receipt.js');
const OwnExecution=require('../extension/own-execution.js'),PredictHistory=require('../extension/predict-history.js');
const historyUrl='https://robinhood.com/account/history?type=eventContracts';
const T=Date.parse('2026-11-14T23:34:00Z'),iso=n=>new Date(n).toISOString();
// The default 40-cent ask has a positive six-cent edge after both fees (EV 5).
const limits={maxSpendCents:500,maxContracts:10,maxOrders:10,minRating:5,roundLimit:5,runningCostCentsPerOrder:2,maxPriceCents:99,maxContractsPerCycle:1};
function fixture({writeFault=false,lostReply=false,transportLost=false,forgedNativeHold=false,completionObserved=false,donePending=false,receiptDiagnostic,diagnosticDelay=0,beforeWrite=null,beforeJournalRead=null,afterMockNativeClick,beforeNativePause,pauseHook=null,pauseUnknown=false,pauseOrder,realWorkflow=false,workflowDelay,resumeSafety,continueManual,promoteRatings,beforeProviderStatus,executionModule=OwnExecution,nativeStatus='FILLED',reviewFees=2,initialState={},offset=0,marketAt=T+offset,feed=false,priorMarket=null,auditMode='manual',priorAckGeneration='fixture',priorAckFailures=0,reviewChange,refusalTransform=value=>value,historyRead,mockGuardedQuote=false,fullRestart=false,captureSubmissionTime=false}={}){
  let now=marketAt,listener,changeListener,book=null,review=null,clicks=0,writeCount=0,workflowState='stopped',mode='manual',readReceipt=null,preparedEntryQuote=null;
  const events=[],writes=[],publicRequests=[],quarter=Math.floor(now/900000)*900000,settlementRows=[];
  const clock=new Intl.DateTimeFormat('en-US',{hour:'numeric',minute:'2-digit',timeZoneName:'short',timeZone:'America/New_York'});
  const date=new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'America/New_York'});
  const start=clock.format(quarter),end=clock.format(quarter+900000),title='BTC 15 min · '+start.replace(/ (EST|EDT)$/,'')+'–'+end;
  const split=feed==='split',target=split||feed==='target';
  if(target)feed=true;
  const terms=M.parseAbout(target?`Will BTC be at or above the $100.00 target price at the end of the 15-minute window (${start.slice(0,-4)} - ${end})? `
    +"The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "
    +`Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before ${end} on ${split?'Friday, December 25':'Thursday, December 31'}, 2026.`
    :`Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${end} on ${date.format(quarter+900000)} is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${start} on ${date.format(quarter)}, then the market resolves to Yes.`,title,null);
  assert.ok(terms);
  const health={sourceStatus:'fresh',lastReadAt:iso(now),lastSourceUpdateAt:iso(now)};
  let spot={price:'$101.00',observedAt:iso(now),...health};
  let sourceUrl=feed?'https://robinhood.com/events/owned-btc-'+quarter:'https://robinhood.com/events/owned-synthetic';
  const evidence={kind:'companion-public-book',sourceUrl,roundKey:M.roundKey(terms.window,'100.00',sourceUrl),eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId:'22222222-2222-4222-8222-'+quarter.toString(16).padStart(12,'0'),
    symbol:split?['BTC15M-26DEC250000-00','BTC15M-26DEC250015-15','BTC15M-26DEC250030-30'][(quarter-splitStart)/900000]
      :target?['BTC15M-26DEC311915-15','BTC15M-26DEC311930-30','BTC15M-26DEC311945-45'][(quarter-targetStart)/900000]:'KXBTC15M-'+quarter,
    receivedAt:iso(now),sourceUpdatedAt:iso(now),validatedAt:iso(now),identityVerifiedAt:iso(now),metadataReceivedAt:iso(now)};
  let observation=P.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:iso(now),sourceHealth:health,
    acquisition:{generation:'fixture',cycleId:1,capturedAt:iso(now),eventReadAt:iso(now),spotReadAt:iso(now),pairSkewMs:0,status:'paired'},
    pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:39,ask:40},{side:'NO',threshold:'100.00',condition:'or above',bid:59,ask:60}]
      .map(pair=>feed===true?{...pair,provenance:'companion-public-book',observedAt:iso(now),quoteEvidence:evidence}:pair)});
  let binding={tabId:1,documentId:'doc-1',collectorCommandId:1,roundKey:observation.roundKey,sourceUrl:observation.sourceUrl,contractFingerprint:P.contractFingerprint(observation)};
  const state={enabled:true,eventTabId:1,spotTabId:2,collectorCommandId:1,collectorReadyCommandId:1,observation,
    observationBinding:{collectorCommandId:1,eventTabId:1,roundKey:observation.roundKey,sourceUrl:observation.sourceUrl},spot,orderSizing:S.normalize(),jevRunning:true,safetyState:'healthy',...structuredClone(initialState)};
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',probabilityYes:.85,strength:9,
    inputObservation:{...observation,spotContext:spot},inputAsOf:iso(now),expiresAt:iso(now+5000),roundKey:observation.roundKey,inputFingerprint:P.marketFingerprint(observation,spot)};
  const provider={configured:true,running:true,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,safety:{ready:true,state:'healthy'},
    settings:{decisionCosts:{settlementFeeCents:0}},lastForecast:forecast,
    runningCostEstimate:{status:'assumed',value:2,roundStart:terms.window.start,asOf:terms.window.start},analysisSession:{phase:'active',anchorStart:terms.window.start,deadline:null,limit:0,elapsedWindows:1}};
  const broker=split?{binding:null,ticket:{verified:false,reason:'current_market_not_verified'}}:{};
  const account=()=>({binding,contractFingerprint:binding.contractFingerprint,observedAt:iso(now),liveUsable:true,orderSizing:state.orderSizing,
    quotes:P.quoteStatuses(observation,now,5000),position:{state:'unknown'},orders:{state:'unknown'},ticket:{verified:false},previousRounds:[],
    ...(preparedEntryQuote?{preparedEntryQuote}:{}),...broker});
  const adapter={readAccount:account,readReview:()=>review,async prepare(p,tab,check){review={verified:true,binding,action:'BUY',side:p.side,quantity:p.quantity,
    limitCents:p.limits.recommendedCents,feesCents:reviewFees,timeInForce:'Good till date',expiration:'Synthetic cutoff'};
    if(mockGuardedQuote&&p.initialBuyQuoteProof&&check()){
      preparedEntryQuote={proposalId:p.id,proof:structuredClone(p.initialBuyQuoteProof)};
      for(const row of state.observation.pairs)delete row.quoteEvidence.nativeTicketQuote;
    }
    return check()?review:{verified:false};
  },
    async submitOwned(r,tab,permit,check){assert.equal(check(),true);const attempts=state.appOwnedEntryJournal?.ledger.attempts;
      const attempt=attempts.at(-1);assert.equal(attempt.state,'DISPATCHED');assert.equal(attempt.reviewId,r.id);
      assert.ok(writes.some(value=>value.ledger.attempts.at(-1)?.state==='RESERVED'));assert.ok(writes.some(value=>value.ledger.attempts.at(-1)?.state==='DISPATCHED'));
      clicks++;if(afterMockNativeClick)await afterMockNativeClick(check);
      if(lostReply)throw Error('synthetic response lost');
      if(completionObserved)return {clicked:true,donePending,completion:{attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,
        reviewId:r.id,generation:permit.binding.generation,observedAt:now,priceCents:r.limitCents},observedAt:now,receivedAt:now};
      if(receiptDiagnostic!==undefined){now+=diagnosticDelay;return {clicked:true,receiptDiagnostic,observedAt:now,receivedAt:now};}
       const status=typeof nativeStatus==='function'?nativeStatus(clicks):nativeStatus;
       const brokerOrderId=offset?'own-broker-next':'own-broker-'+clicks;
       return {clicked:true,donePending,...(captureSubmissionTime?{submittedAt:now}:{}),receipt:{brokerOrderId,status,side:r.side,quantity:r.quantity,limitCents:r.limitCents,
          filledQuantity:status==='FILLED'?r.quantity:0,remainingQuantity:['ACKNOWLEDGED','PENDING'].includes(status)?r.quantity:0,feeCents:reviewFees,feeUnit:'cents',observedAt:now,receivedAt:now,sourceUpdatedAt:now},observedAt:now,receivedAt:now};}};
  const controller=Controller.create({adapter,readExecutionBook:()=>book,now:()=>now});
  const nativeReply=()=>{const value=controller.reconcile(1);const {snapshot,...order}=value;return {snapshot,status:{kind:'OFF'},order};};
  const chrome={storage:{local:{async get(keys){const names=typeof keys==='string'?[keys]:keys;if(names.includes('appOwnedEntryJournal')&&beforeJournalRead)await beforeJournalRead();return structuredClone(Object.fromEntries(names.filter(key=>state[key]!==undefined).map(key=>[key,state[key]])));},
    async set(value){if(value.appOwnedEntryJournal){writeCount++;if(beforeWrite)await beforeWrite(writeCount,()=>call({type:'WORKFLOW_STOP'}));if(writeFault&&writeCount>2)throw Error('synthetic persistence failure');writes.push(structuredClone(value.appOwnedEntryJournal));}Object.assign(state,structuredClone(value));}},onChanged:{addListener(fn){changeListener=fn;}}},
    ...(historyRead?{alarms:{onAlarm:{addListener(fn){historyRead.tick=()=>fn({name:'observer-reconnect'});}}}}:{}),
    tabs:{...(historyRead?{async query(){return [await this.get(3)];}}:{}),async get(id){return {id,windowId:7,incognito:false,status:'complete',active:historyRead?.active,url:id===3?historyUrl:id===2?'https://robinhood.com/crypto/BTC':observation.sourceUrl};},async sendMessage(tab,message){
      if(tab===3&&message.type==='predictHistoryRead'){
        const rows=historyRead(message.orderIds,message.confirmations,message.expandMatching);
        const response={type:'PREDICT_HISTORY_RESULT',requestId:message.requestId,observedAt:now,...(Array.isArray(rows)?{rows}:rows)};
        listener(response,{id:'fixture',tab:{id:3},frameId:1,documentId:'wrong-frame',url:historyUrl},()=>{});
        listener(response,{id:'fixture',tab:{id:3},frameId:0,documentId:'history-doc',url:historyUrl},()=>{});
        return {acknowledged:true};
      }
      if(message.type==='observerStartupStatus')return {status:'ready',role:tab===2?'spot':'event',documentId:tab===1?binding.documentId:'doc-'+tab,sourceUrl:tab===2?'https://robinhood.com/crypto/BTC':observation.sourceUrl,collectorCommandId:state.collectorCommandId};
      if(message.type==='capturePair')return {status:'captured',kind:tab===1?'event':'spot',documentId:tab===1?binding.documentId:'doc-'+tab,
        ...(split&&tab===1?{diagnostics:{titleCheck:'split_heading'}}:{}),
        generation:message.generation,cycleId:message.cycleId,readAt:iso(now),sourceUrl:tab===1?sourceUrl:'https://robinhood.com/crypto/BTC',
        ...(tab===1?{observation}:{spot})};
      events.push(structuredClone(message));
      if(message.executionBook)book=message.executionBook;
      if(message.event==='PAUSE'||message.event==='OFF'||message.event==='CANCEL'){
        if(message.event==='PAUSE'&&beforeNativePause)await beforeNativePause();
        controller.pause('user_pause');if(pauseHook)pauseHook();
        if(pauseUnknown)return {status:{kind:'UNKNOWN',reason:'pause_unconfirmed'},order:{kind:'UNKNOWN',reason:'pause_unconfirmed'}};
        if(pauseOrder!==undefined)return {status:{kind:'OFF',reason:'user_pause',generation:1},order:pauseOrder};
        return {...nativeReply(),status:{kind:'OFF',reason:'user_pause',generation:1}};}
      if(message.event==='PREPARE')await controller.prepare(message.proposal,tab);
      if(message.event==='COMMIT'&&reviewChange)Object.assign(review,reviewChange);
      const submitted=message.event==='COMMIT'?await controller.submit(message.reviewId,tab,message.ownPermit,message.commandId):null;
      if(transportLost&&message.event==='COMMIT')throw Error('synthetic native transport lost after dispatch');
       const response=nativeReply();if(message.event==='READ'&&message.ownReadTargets)response.ownedReads=message.ownReadTargets.map(target=>{
         const value=typeof readReceipt==='function'?readReceipt(target):readReceipt;
         return {attemptId:target.attemptId,...(value?{kind:'receipt',receipt:{...value,observedAt:now,receivedAt:now}}:{kind:'unobserved'})};
       });
      if(forgedNativeHold&&message.event==='COMMIT')response.ownedRolloverHold={attemptId:'native-forgery',runId:'foreign-run',
        roundKey:observation.roundKey,windowStart:observation.window.start,windowEnd:observation.window.end};
      if(submitted?.receiptDiagnostic)response.receiptDiagnostic=submitted.receiptDiagnostic;
      if(submitted?.preClickRefusal)return refusalTransform({...response,preClickRefusal:submitted.preClickRefusal});
      return response;}},runtime:{id:'fixture',getURL:p=>'chrome-extension://fixture/'+p,onMessage:{addListener(fn){listener=fn;}}}};
  class Clock extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
  const WorkflowSession={create(options){const status=()=>({state:workflowState,mode,reason:null,startBlocker:null,stopPending:false,recoveryPending:false,cycleLimit:5,remainingCycles:5,limits,automatic:options.automatic.status()});return {
    status,async refresh(){return status();},async start(input){workflowState='running';mode=input.mode;if(mode==='auto')await options.automatic.arm(input.limits);return status();},
    async stop(){workflowState='stopped';options.automatic.disarm('user_stopped');await options.pauseActions();return status();},check(){return workflowState==='running'?null:'workflow_not_running';},reserve(){return workflowState==='running'?null:'workflow_not_running';},
    releaseReview(){},async observePrivate(){},waitingForNextCycle(){return false;},cycleStatus(){return null;},publicStatus:status};}};
  let socket,cycleId=0,onCycle;
  function reconnect(){
    socket.readyState=3;socket.onclose();
    vm.runInContext('connectObserver(true)',context);
    cycleId=0;
  }
  class PublicSocket {constructor(){socket=this;this.readyState=1;}send(raw){const result=JSON.parse(raw);if(result.type==='cycle')onCycle?.(result);}}
  async function capture(generation='fixture'){
    const reply=new Promise(resolve=>{onCycle=resolve;});
    socket.onmessage({data:JSON.stringify({type:'collect',generation,cycleId:++cycleId,at:iso(now),jevRunning:provider.running,safety:provider.safety})});
    assert.equal((await reply).status,'received');await new Promise(setImmediate);
  }
  const context=vm.createContext({chrome,Market:M,Date:Clock,crypto:require('node:crypto').webcrypto,console,AbortController,AbortSignal,setTimeout,clearTimeout,
    ...(feed?{WebSocket:PublicSocket,Acquisition:require('../extension/acquisition.js'),PublicSettlementProof:require('../extension/public-settlement-proof.js')}:{}),
    OwnOrders,OwnOrderReceipt,OwnExecution:executionModule,PredictHistory,OrderSizing:S,PublicRecords:P,Proposals,AutoSession,
    AutoPolicy:require('../extension/auto-policy.js'),
    WorkflowSession:realWorkflow?{create:options=>require('../extension/workflow-session.js').create({...options,delay:workflowDelay})}:WorkflowSession,TextEncoder,
    fetch:async(url,options={})=>{
      publicRequests.push({url,body:options.body});if(url.endsWith('/records'))return new Response('{}');
      if(url.endsWith('/settlement-history')){
        assert.equal(options.credentials,'omit');assert.equal(options.method,'GET');
        assert.equal(options.body,undefined);
        if(settlementRows.offline)return new Response(null,{status:503});
        return new Response(JSON.stringify({version:1,rows:settlementRows}));
      }
      if(url.endsWith('/collector'))return new Response(JSON.stringify({status:'waiting'}));
      if(url.endsWith('/public-book')||url.endsWith('/public-btc'))return new Response('{}');
      if(url.endsWith('/safety/prior-order-start')){
        const body=JSON.parse(options.body),currentEvidence=observation.pairs[0].quoteEvidence;
        const {currentEntryAudit,...marketProof}=body;
        assert.deepEqual(currentEntryAudit,{schema:target?auditMode+'-current-entry-audit/v1':'current-entry-audit/v1',roundKey:observation.roundKey,contractFingerprint:binding.contractFingerprint,
          coverageStartedAt:state.appOwnedEntryJournal.ledger.createdAt,validatedAt:now});
        assert.deepEqual(marketProof,{incidentId:'held-original',observerGeneration:'fixture',roundKey:observation.roundKey,
          contractFingerprint:binding.contractFingerprint,eventId:currentEvidence.eventId,instrumentId:currentEvidence.instrumentId,symbol:currentEvidence.symbol,priorOrderMarkets:state.appOwnedEntryJournal.ledger.attempts.length&&priorMarket?[priorMarket]:[]});
        if(priorAckFailures>0){priorAckFailures--;return new Response('{}',{status:409});}
        const reply={ready:true,state:'healthy',reasons:[],incidentId:null,observerGeneration:priorAckGeneration};
        if(priorAckGeneration===body.observerGeneration)provider.safety=reply;
        return new Response(JSON.stringify(reply));
      }
      if(url.endsWith('/entry'))return new Response(JSON.stringify({roundKey:observation.roundKey,state:'none',hold:false}));
      if(url.endsWith('/provider/status')){await beforeProviderStatus?.();return new Response(JSON.stringify(provider));}
      if(realWorkflow&&url.endsWith('/provider/settings')){Object.assign(provider.settings,JSON.parse(options.body));
        provider.analysisSession.limit=provider.settings.roundLimit;provider.analysisSession.deadline=provider.settings.roundLimit?iso(Date.parse(provider.analysisSession.anchorStart)+provider.settings.roundLimit*900000):null;
        return new Response(JSON.stringify(provider));}
      if(url.endsWith('/provider/control')||url.endsWith('/safety/issue')){
        if(realWorkflow&&url.endsWith('/provider/control')){
          const control=JSON.parse(options.body);
          if(control.action==='continue_manual_ratings'&&continueManual)return new Response(JSON.stringify(await continueManual(control,provider)));
          if(control.action==='promote_ratings_entry'&&promoteRatings)return new Response(JSON.stringify(await promoteRatings(control,provider)));
          if(control.action==='pause_entry_analysis')Object.assign(provider,{state:'entry_analysis_paused',entryAnalysisPause:control.market,lastForecast:null});
          if(control.action==='resume_entry_analysis'){
            delete provider.entryAnalysisPause;
            Object.assign(provider,{state:'waiting_for_current_data',lastForecast:null});
          }
          if(control.action==='stop')Object.assign(provider,{purpose:undefined,running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false});
          if(control.action==='start'&&control.purpose==='ratings_only')Object.assign(provider,{running:true,purpose:control.purpose});
          if(control.action==='start'&&control.purpose===undefined){
            if(resumeSafety)provider.safety=resumeSafety(control.acknowledgedIncidentId,control.manualPublicFeedResume??control.currentMarketResume);
            provider.running=!resumeSafety||provider.safety.ready===true;if(feed)await capture();
          }
        }
        return new Response(JSON.stringify(provider));}
      throw Error('Unexpected synthetic route '+url);
    }});
  if(historyRead){
    chrome.tabs.onActivated={addListener(fn){this.fire=fn;}};
    chrome.tabs.onUpdated={addListener(fn){this.fire=fn;}};
  }
  if(fullRestart){
    const session={};
    chrome.storage.session={
      async get(keys){
        return structuredClone(Object.fromEntries([keys].flat().filter(key=>Object.hasOwn(session,key)).map(key=>[key,session[key]])));
      },
      async set(value){Object.assign(session,structuredClone(value));}
    };
    provider.running=false;
  }
  vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),context);
  const call=(message,sender={id:'fixture',url:'chrome-extension://fixture/sidepanel.html'})=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('synthetic handler timeout')),message.type==='WORKFLOW_START'?7000:3000);const used=listener(message,sender,value=>{clearTimeout(timer);resolve(value);});if(used===false){clearTimeout(timer);reject(Error('synthetic unsupported handler'));}});
  async function ready(runMode='manual',activeLimits=limits){
    const enrolled=await call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});assert.equal(enrolled.state,'ready');
    const started=await call({type:'WORKFLOW_START',mode:runMode,cycleLimit:5,limits:activeLimits});assert.equal(started.state,'running');
  }
  async function prepare({expectReady=true,side='YES',expectedScore,override}={}){const response=await call({type:'privateTicket',event:'READ'});assert.equal(response.snapshot.position.state,'unknown');assert.equal(response.snapshot.orders.state,'unknown');
    const model=Proposals.build({forecast,observation,spot,running:true,jevRunning:true,privateContext:response.snapshot,executionBook:response.executionBook,
      collectorCommandId:1,tabId:1,orderSizing:state.orderSizing,entry:{state:'none',hold:false},entryMode:'manual',threshold:7,runningCostEstimate:provider.runningCostEstimate,settlementFeeCents:0},now);
    const proposal=model.sides[side].find(p=>p.action==='BUY');assert.equal(proposal.eligible,true,JSON.stringify(proposal.reasons));
    if(expectedScore!==undefined)assert.equal(proposal.strength,expectedScore);
    const authority=await call({type:'RESEARCH_ENTRY_STATUS',roundKey:observation.roundKey});
    const result=await call({type:'privateTicket',event:'PREPARE',proposal:{...proposal,...override,entryAuthority:authority.authority}});if(!expectReady)return result;
    assert.equal(result.order.kind,'REVIEW_READY',JSON.stringify(result));return result.order.review.id;}
  function moveTo(next,documentId=binding.documentId,keepPreviousTicket=false){
    const rollover=observation.roundKey!==next.state.observation.roundKey;
    observation=structuredClone(next.state.observation);spot=structuredClone(next.state.spot);now=Date.parse(observation.observedAt);
    sourceUrl=observation.sourceUrl;
    if(!keepPreviousTicket)binding={...binding,documentId,roundKey:observation.roundKey,sourceUrl,contractFingerprint:P.contractFingerprint(observation)};
    Object.assign(state,{observation,spot,observationBinding:structuredClone(next.state.observationBinding)});
    Object.assign(forecast,structuredClone(next.provider.lastForecast));provider.lastForecast=forecast;
    if(rollover&&provider.entryAnalysisPause){
      delete provider.entryAnalysisPause;
      provider.state='running';
    }
    provider.runningCostEstimate=structuredClone(next.provider.runningCostEstimate);if(rollover)provider.analysisSession.elapsedWindows++;
  }
  // Supply an affordable quote on the requested side. With an empty account
  // sample the 50% ceiling makes the old 60-cent NO ask ineligible.
  function offer(side,ask=40,probabilityYes=side==='YES'?.85:.1,otherAsk=100-ask){
    for(const pair of observation.pairs){
      pair.ask=pair.side===side?ask:otherAsk;
      pair.bid=pair.ask-1;
    }
    state.observation=structuredClone(observation);
    Object.assign(forecast,{modelAction:side,probabilityYes,inputObservation:{...observation,spotContext:spot},
      inputFingerprint:P.marketFingerprint(observation,spot)});
  }
  function witnessBook(quoteState,witnessSide=null){
    for(const row of observation.pairs){
      const q=row.quoteEvidence;
      Object.assign(q,{quoteState,eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',
        bidVenueTimestamp:iso(now),askVenueTimestamp:iso(now)});
      if(row.side===witnessSide)q.nativeTicketQuote={side:row.side,bid:row.bid,ask:row.ask,observedAt:iso(now),
        roundKey:observation.roundKey,instrumentId:q.instrumentId};
    }
    observation.selectedSide=witnessSide;
    state.observation=structuredClone(observation);
  }
  return {offer,witnessBook,broker,state,provider,events,writes,publicRequests,settlementRows,call,ready,prepare,controller,capture,reconnect,moveTo,clicks:()=>clicks,context,advance:delta=>{now+=delta;},changes:value=>changeListener(value,'local'),readReceipt:value=>{readReceipt=value;}};

}

async function autoBuyCommand(f,side){
  const context=await vm.runInContext('automaticContext()',f.context);
  const p=context.proposals.find(p=>p.action==='BUY'&&p.side===side);
  assert.equal(!!p,true);
  return {type:'AUTO_BUY',runId:context.privateReply.executionBook.activeRun.runId,side,proposalId:p.id,
    documentId:context.privateReply.snapshot.binding.documentId,bidCents:p.bidCents,askCents:p.askCents,
    quantity:p.quantity,limitCents:p.limits.recommendedCents,expiresAt:Date.parse(f.state.observation.observedAt)+2000};
}

for(const side of ['YES','NO'])test('Shared Buy armed worker routes '+side+' through one Review and pending receipt',async()=>{
  const f=fixture({feed:true,realWorkflow:true,nativeStatus:'PENDING'});
  f.provider.estimateValidity={forecastCurrent:true};
  f.offer(side);await f.capture();await f.ready('auto');
  const command=await autoBuyCommand(f,side);
  const status=await f.call(command);
  assert.equal(status.lastSubmissionStage,'pending_receipt');
  assert.equal(f.clicks(),1);
  assert.deepEqual(f.events.filter(e=>['PREPARE','COMMIT'].includes(e.event)).map(e=>e.event),['PREPARE','COMMIT']);
  const [attempt]=f.state.appOwnedEntryJournal.ledger.attempts;
  assert.equal(attempt.side,side);
  assert.equal(attempt.state,'PENDING');
  await f.call(command);
  await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(f.clicks(),1);
});

for(const first of ['click','tick'])test(`Shared Buy ${first} owns a delayed native reply across both views`,async()=>{
  let release,observed;
  const gate=new Promise(resolve=>{release=resolve;});
  const clicked=new Promise(resolve=>{observed=resolve;});
  const f=fixture({feed:true,realWorkflow:true,nativeStatus:'PENDING',afterMockNativeClick:()=>{observed();return gate;}});
  f.provider.estimateValidity={forecastCurrent:true};
  f.offer('YES',30,.5,35);await f.capture();await f.ready('auto');
  const command=await autoBuyCommand(f,'NO');
  const other=await autoBuyCommand(f,'YES');
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  const active=first==='click'?f.call(command):tick();
  const competitor=first==='click'?tick():f.call(command);
  try{
    await Promise.race([clicked,active.then(()=>assert.fail('expected one native click'))]);
    const popup={id:'fixture',url:'chrome-extension://fixture/popup.html'};
    await f.call(first==='click'?other:command,popup);
    assert.equal(f.clicks(),1);
    assert.deepEqual(f.events.filter(e=>['PREPARE','COMMIT'].includes(e.event)).map(e=>e.event),['PREPARE','COMMIT']);
  }finally{release();await Promise.all([active,competitor]);}
  const [attempt]=f.state.appOwnedEntryJournal.ledger.attempts;
  assert.deepEqual([attempt.side,attempt.state],[first==='click'?'NO':'YES','PENDING']);
  await tick();
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,1);
});

test('Shared Buy drops a stale or mismatched click without falling back to the eligible side',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  f.provider.estimateValidity={forecastCurrent:true};
  f.offer('YES');await f.capture();await f.ready('auto');
  const command=await autoBuyCommand(f,'YES');
  for(const change of [{side:'NO'},{runId:'old-run'},{proposalId:'old-proposal'},{documentId:'old-document'},
    {askCents:command.askCents-1},{expiresAt:Date.parse(f.state.observation.observedAt)}]){
    await f.call({...command,...change});
    assert.equal(f.clicks(),0,JSON.stringify(change));
    assert.equal(f.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false,JSON.stringify(change));
  }
  await f.call(command);
  assert.equal(f.clicks(),1);
});

for(const blocker of ['trigger','reviewed fees'])test(`Shared Buy applies the armed Auto ${blocker} to a button request`,async()=>{
  const f=fixture({feed:true,realWorkflow:true,reviewFees:blocker==='reviewed fees'?5:2});
  f.provider.estimateValidity={forecastCurrent:true};
  f.offer('YES',36,.5);await f.capture();
  await f.ready('auto',{...limits,minRating:blocker==='trigger'?7:6});
  const status=await f.call(await autoBuyCommand(f,'YES'));
  assert.equal(f.clicks(),0);
  assert.equal(f.events.filter(e=>e.event==='PREPARE').length,blocker==='trigger'?0:1);
  assert.equal(f.events.some(e=>e.event==='COMMIT'),false);
  assert.equal(blocker==='trigger'?status.entryEvaluation.sides.YES.blocker:status.reason,'strength_below_entry_threshold');
});

for(const interruption of ['Stop','rollover'])test(`Shared Buy drops an in-flight click after ${interruption} during the fresh read`,async()=>{
  let release,observed,wait=false;
  const gate=new Promise(resolve=>{release=resolve;});
  const reading=new Promise(resolve=>{observed=resolve;});
  const f=fixture({feed:true,realWorkflow:true,beforeProviderStatus:()=>{
    if(wait){wait=false;observed();return gate;}
  }});
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();await f.ready('auto');
  const command=await autoBuyCommand(f,'YES');
  wait=true;const active=f.call(command);
  try{
    await Promise.race([reading,active.then(()=>assert.fail('expected a fresh read'))]);
    if(interruption==='Stop')await f.call({type:'WORKFLOW_STOP'});
    else f.moveTo(fixture({feed:true,marketAt:Date.parse(f.state.observation.window.end)+1000}),'successor');
  }finally{release();await active;}
  assert.equal(f.clicks(),0);
  assert.equal(f.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
});

for(const mode of ['manual','auto'])for(const signal of ['held','pending','filled'])test(mode+' blocks both initial Buys for observed '+signal+' broker entry until rollover',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();await f.ready(mode);
  const {observation}=f.state,initial=structuredClone(f.state.appOwnedEntryJournal);
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  const read=async()=>{
    const result=mode==='auto'?(await vm.runInContext('automaticContext()',f.context)).privateReply
      :await f.call({type:'privateTicket',event:'READ'});
    const model=Proposals.build({forecast:f.provider.lastForecast,observation,spot:f.state.spot,running:true,jevRunning:true,
      privateContext:result.snapshot,executionBook:result.executionBook,collectorCommandId:1,tabId:1,orderSizing:f.state.orderSizing,
      entry:{state:'none',hold:false},threshold:limits.minRating,runningCostEstimate:f.provider.runningCostEstimate,settlementFeeCents:0},T);
    return side=>model.sides[side].find(value=>value.action==='BUY');
  };
  const prior=(await read())('YES');
  assert.equal(prior.eligible,true);
  if(signal==='held')f.broker.position={state:'held',side:'YES',quantity:1};
  else f.broker.orders={state:'known',items:[{action:'BUY',side:'NO',roundKey:observation.roundKey,quantity:1,
    status:signal==='filled'?'FILLED':'PENDING',filledQuantity:Number(signal==='filled'),remainingQuantity:Number(signal==='pending')}]};
  for(const transient of [false,true]){
    if(transient){delete f.broker.position;delete f.broker.orders;}
    const action=await read();
    for(const side of ['YES','NO']){
      const decision=Proposals.entryDecision(action(side),limits.minRating,T);
      assert.equal(decision.eligible,false);
      assert.ok(decision.reasons.includes('current_entry_already_attempted'),JSON.stringify(decision.reasons));
    }
    if(mode==='auto')await tick();
  }
  if(mode==='manual'){
    const auth=await f.call({type:'RESEARCH_ENTRY_STATUS',roundKey:observation.roundKey});
    const result=await f.call({type:'privateTicket',event:'PREPARE',proposal:{...prior,entryAuthority:auth.authority}});
    assert.equal(result.order.reason,'current_entry_already_attempted');
  }
  assert.equal(f.clicks(),0);
  assert.deepEqual(f.state.appOwnedEntryJournal,initial);
  f.moveTo(fixture({feed:true,marketAt:Date.parse(observation.window.end)+1000}),'new-doc');
  f.offer('NO');await f.capture();
  if(mode==='manual')assert.equal(typeof await f.prepare({side:'NO'}),'string');
  else{await tick();await tick();assert.equal(f.clicks(),1);assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].side,'NO');}
});

for(const [mode,terminal,successor] of [['manual','SETTLED',8],['auto','EXPIRED',1]]){
  test(`SUBMISSION TIMING worker History reconciles the original ${mode} dispatch at successor ${successor}`,async()=>{
    const start=Math.floor(T/900000)*900000,end=start+900000,submittedAt=end-241000;
    const side=mode==='manual'?'YES':'NO';
    const executionModule={...OwnExecution,submissionIntervalReport:rows=>({count:rows.length,entry:rows[0]})};
    const original=fixture({feed:true,realWorkflow:true,workflowDelay:async()=>{},marketAt:submittedAt,nativeStatus:'PENDING',
      captureSubmissionTime:true,executionModule});
    Object.assign(original.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    original.provider.estimateValidity={forecastCurrent:true};
    original.offer(side,20);
    await original.capture();
    await original.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    assert.equal((await original.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true})).state,'running');
    if(mode==='manual'){
      const reviewId=await original.prepare({side});
      assert.equal((await original.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,'PENDING');
    }else await vm.runInContext('autoSession.tick()',original.context);
    assert.equal(original.clicks(),1);
    const order=original.state.appOwnedEntryJournal.ledger.attempts[0];
    const before=await original.call({type:'OWN_POOL_STATUS'});
    assert.deepEqual(before.submissionIntervals?.count,1);
    assert.equal(before.submissionIntervals.entry.submittedAt,submittedAt);
    assert.equal(before.submissionIntervals.entry.state,'PENDING');
    assert.equal(before.entrySubmissions,undefined);

    let privateReads=0,rows=[];
    const marketAt=start+successor*900000+1000;
    const restart=fixture({feed:true,realWorkflow:true,fullRestart:true,marketAt,executionModule,
      initialState:structuredClone(original.state),historyRead:()=>{privateReads++;return rows;}});
    assert.equal(await vm.runInContext('observerBoot',restart.context),true);
    assert.equal((await vm.runInContext('checkPredictHistory(true)',restart.context)).status,'inactive');
    assert.equal(privateReads,0);
    assert.equal((await restart.call({type:'OWN_POOL_STATUS'})).submissionIntervals.entry.state,'PENDING');
    rows=[{brokerOrderId:order.brokerOrderId,sourceUrl:order.sourceUrl,side,quantity:1,limitCents:order.limitCents,
      status:terminal,filledQuantity:terminal==='SETTLED'?1:0,remainingQuantity:0,
      feeCents:order.confirmedFeeCents,feeUnit:'cents',sourceUpdatedAt:marketAt}];
    if(terminal==='SETTLED')Object.assign(rows[0],{priceCents:order.limitCents,
      debitCents:order.limitCents+order.confirmedFeeCents,netPayoutCents:100});
    assert.equal((await restart.call({type:'OWN_HISTORY_READ'})).updated,1);
    assert.equal((await restart.call({type:'OWN_HISTORY_READ'})).updated,0);
    const {count,entry}= (await restart.call({type:'OWN_POOL_STATUS'})).submissionIntervals;
    assert.equal(count,1);
    assert.equal(entry.submittedAt,submittedAt);
    assert.equal(entry.marketWindow.end,iso(end));
    assert.equal(entry.state,terminal);
    assert.equal(entry.actual?.netCents,terminal==='SETTLED'?100-order.limitCents-order.confirmedFeeCents:undefined);
    const workflow=await restart.call({type:'WORKFLOW_STATUS'});
    assert.equal(workflow.state,'stopped');
    assert.equal(workflow.automatic.state,'disarmed');
    assert.equal(restart.clicks(),0);
  });
}

for(const mode of ['manual','auto'])test(mode+' retains an observed same-market entry across enrollment and document replacement',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();
  f.broker.entryObservedFor=P.contractFingerprint(f.state.observation);
  const read=()=>f.call({type:'privateTicket',event:'READ'});
  const before=await read();
  assert.equal(before.executionBook.reason,'declared_pool_required');
  assert.equal(S.currentEntrySeen(before.snapshot),true);
  delete f.broker.entryObservedFor;
  f.moveTo(fixture({feed:true}),'replacement-doc');
  await f.ready(mode);
  const retained=mode==='auto'?(await vm.runInContext('automaticContext()',f.context)).privateReply:await read();
  assert.equal(S.currentEntrySeen(retained.snapshot),true);
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  if(mode==='auto'){await tick();await tick();}
  assert.equal(f.clicks(),0);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,0);
  f.moveTo(fixture({feed:true,marketAt:Date.parse(f.state.observation.window.end)+1000}),'next-doc');
  f.offer('NO');await f.capture();
  if(mode==='manual')assert.equal(typeof await f.prepare({side:'NO'}),'string');
  else{await tick();await tick();assert.equal(f.clicks(),1);assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].side,'NO');}
});

for(const mode of ['manual','auto'])test(mode+' restores an observed entry after Stop and worker restart for this market only',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();await f.ready(mode);
  f.broker.entryObservedFor=P.contractFingerprint(f.state.observation);
  const read=async x=>mode==='auto'?(await vm.runInContext('automaticContext()',x.context)).privateReply
    :x.call({type:'privateTicket',event:'READ'});
  assert.equal(S.currentEntrySeen((await read(f)).snapshot),true);
  delete f.broker.entryObservedFor;
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).state,'stopped');
  const g=fixture({feed:true,realWorkflow:true,initialState:f.state});
  g.provider.estimateValidity={forecastCurrent:true};await g.capture();
  assert.equal((await g.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits})).state,'running');
  assert.equal(S.currentEntrySeen((await read(g)).snapshot),true);
  const tick=()=>vm.runInContext('autoSession.tick()',g.context);
  if(mode==='auto'){await tick();await tick();}
  assert.equal(g.clicks(),0);
  assert.equal(g.state.appOwnedEntryJournal.ledger.attempts.length,0);
  g.moveTo(fixture({feed:true,marketAt:Date.parse(g.state.observation.window.end)+1000}),'next-doc');
  g.offer('NO');await g.capture();
  if(mode==='manual')assert.equal(typeof await g.prepare({side:'NO'}),'string');
  else{await tick();await tick();assert.equal(g.clicks(),1);assert.equal(g.state.appOwnedEntryJournal.ledger.attempts[0].side,'NO');}
});

for(const mode of ['manual','auto'])test(mode+' keeps the duplicate guard at private history capacity after restart',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  const read=x=>x.call({type:'privateTicket',event:'READ'});
  await f.capture();
  for(let i=0;i<11;i++){
    await read(f);
    f.moveTo(fixture({feed:true,marketAt:Date.parse(f.state.observation.window.end)+1000}),'doc-'+i);
    await f.capture();
  }
  const fingerprint=P.contractFingerprint(f.state.observation);
  f.broker.entryObservedFor=fingerprint;
  assert.equal(S.currentEntrySeen((await read(f)).snapshot),true);
  delete f.broker.entryObservedFor;
  assert.equal(S.currentEntrySeen((await read(f)).snapshot),true);
  assert.equal(f.state.observedEntryMarket,fingerprint);
  const g=fixture({feed:true,realWorkflow:true,marketAt:Date.parse(f.state.observation.observedAt),initialState:f.state});
  g.provider.estimateValidity={forecastCurrent:true};await g.capture();await g.ready(mode);
  assert.equal(S.currentEntrySeen((await read(g)).snapshot),true);
  if(mode==='auto')for(let i=0;i<2;i++)await vm.runInContext('autoSession.tick()',g.context);
  assert.equal(g.clicks(),0);
});

test('broker entry arriving after Review prevents the final native click and earns no receipt',async()=>{
  const f=fixture();await f.ready();const reviewId=await f.prepare();
  f.broker.position={state:'held',side:'NO',quantity:1};
  const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(f.clicks(),0);
  assert.equal(result.order.noClickConfirmed,true);
  assert.equal(result.executionBook.currentRound.ownPosition.state,'none');
  assert.equal(result.executionBook.budget.availableDeclaredCents,500);
});

test('seeing the position immediately after the click does not interrupt a correlated receipt',async()=>{
  let canObserve;
  const f=fixture({afterMockNativeClick:check=>{
    f.broker.position={state:'held',side:'YES',quantity:1};
    canObserve=check();
  }});
  await f.ready();const reviewId=await f.prepare();
  const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(canObserve,true);assert.equal(result.order.kind,'FILLED');assert.equal(f.clicks(),1);
});

test('older broker facts, an empty history read and a zero-fill rejection cannot consume the new contract',()=>{
  const prior=fixture().state.observation,current=fixture({offset:900000}).state.observation;
  const contractFingerprint=P.contractFingerprint(current);
  const snapshot={contractFingerprint,binding:{contractFingerprint,roundKey:current.roundKey},entryObservedFor:P.contractFingerprint(prior),
    position:{state:'held',side:'YES',quantity:1,roundKey:prior.roundKey},orders:{state:'known',items:[
      {roundKey:prior.roundKey,action:'BUY',side:'YES',status:'FILLED',quantity:1,filledQuantity:1,remainingQuantity:0},
      {roundKey:current.roundKey,action:'BUY',side:'NO',status:'REJECTED',quantity:1,filledQuantity:0,remainingQuantity:0}]}};
  assert.equal(S.currentEntrySeen(snapshot),false);
  assert.equal(S.currentEntrySeen({...snapshot,orders:{state:'unknown'}}),false);
});

test('Manual BUY persists and reads back own reservation before one native dispatch with raw broker UNKNOWN',async()=>{
  const f=fixture();await f.ready();const reviewId=await f.prepare();
  const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});assert.equal(f.clicks(),1);assert.equal(result.order.kind,'FILLED',JSON.stringify(result));
  assert.equal(result.executionBook.currentRound.ownPosition.state,'held');assert.equal(result.snapshot.position.state,'unknown');
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'FILLED');
  await f.call({type:'privateTicket',event:'COMMIT',reviewId});assert.equal(f.clicks(),1);
});

test('latest account coverage requires the cursor to pass the oldest included market or exhaust history',async()=>{
  const f=fixture();
  const quarter=900000,base=Math.floor(T/quarter)*quarter-101*quarter;
  const historicalFills=[],historicalPayouts=[];
  for(let i=0;i<100;i++){
    const start=base+i*quarter;
    const contract={sourceUrl:'https://robinhood.com/events/market-'+i,side:'YES',targetCents:10000,quantity:1,
      marketWindow:{start:iso(start),end:iso(start+quarter)}};
    historicalFills.push({...contract,brokerOrderId:null,filledAt:start+60000,action:'BUY',filledQuantity:1,
      limitCents:40,priceCents:39,feeCents:2,debitCents:41,creditCents:null,status:'FILLED',netPayoutCents:null});
    historicalPayouts.push({...contract,settledAt:start+901000,settlementPriceCents:i<40?100:0,payoutCents:i<40?100:0});
  }
  const owner={schema:'app-owned-enrollment/v1',ledgerId:'sample',profileScope:'scope'};
  const activity=OwnExecution.mergePredictActivity(null,{ledgerId:'sample',profileScope:'scope',observedAt:T,historicalFills,historicalPayouts});
  const view=vm.runInContext('activityView',f.context);
  for(const [latestCovered,reachedCutoff,unverified,complete] of [[false,true,0,false],[true,false,0,false],[true,true,1,false],[true,true,0,true]]){
    const result=view({activity,checkedAt:T,latestCovered,reachedCutoff,unverified},owner);
    assert.equal(result.latest.complete,complete);
    assert.equal(result.latest.oldestStart,base);
    assert.equal(result.latest.actualRate,.4);
    assert.equal(result.latest.evRate,.4);
    assert.equal(result.actualRate,.4);
  }
});

test('account payout sample reaches EV without app ownership or changes to commitments',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  await f.capture();await f.ready();
  const status=()=>f.call({type:'OWN_POOL_STATUS'});
  const initial=await status(),journal=structuredClone(f.state.appOwnedEntryJournal);
  assert.equal(initial.evHistory.checkedAt,null);
  const {ledgerId,profileScope}=f.state.appOwnedEntryEnrollment;
  const start=Math.floor(T/900000)*900000-15*86400000;
  const contract={sourceUrl:'https://robinhood.com/events/direct',side:'YES',targetCents:10000,quantity:1,
    marketWindow:{start:iso(start),end:iso(start+900000)}};
  const fill={...contract,brokerOrderId:null,filledAt:start+60000,action:'BUY',filledQuantity:1,
    limitCents:40,priceCents:39,feeCents:2,debitCents:41,creditCents:null,status:'FILLED',netPayoutCents:null};
  const paid={...contract,settledAt:start+901000,settlementPriceCents:100,payoutCents:100};
  const activity=OwnExecution.mergePredictActivity(null,{ledgerId,profileScope,observedAt:T,
    historicalFills:[fill],historicalPayouts:[paid]});
  const saved={activity,checkedAt:T,reachedCutoff:true,unverified:0,exhausted:true};
  f.state.verifiedPredictActivity=saved;
  const report=await f.call({type:'PREDICT_ACTIVITY_STATUS'}),after=await status();
  assert.equal(report.pairedPayouts,0);
  assert.equal(report.latest.complete,true);
  assert.deepEqual(after.evHistory,report.latest);
  assert.equal(after.evHistory.actualRate,1);assert.equal(after.evHistory.evRate,.5);
  assert.equal(after.appHistory.settled,0);
  assert.deepEqual(after.budget,initial.budget);
  assert.deepEqual(after.readTargets,initial.readTargets);
  assert.doesNotMatch(JSON.stringify(report),/brokerOrderId|sourceUrl|ledgerId|profileScope|marketWindow/);
  for(const change of [{unverified:1},{exhausted:false}]){
    f.state.verifiedPredictActivity={...saved,...change};
    const partial=await status();
    assert.equal(partial.evHistory.complete,false);
    assert.equal(partial.evHistory.wins,1);
  }
  for(const change of [{activity:{...activity,profileScope:'another'}},{checkedAt:T+60000},
    {checkedAt:paid.settledAt-1},{unverified:-1},{activity:{...activity,fills:[{...fill,feeCents:null}]}}]){
    f.state.verifiedPredictActivity={...saved,...change};
    const invalid=await status();
    assert.equal(invalid.evHistory.status,'unavailable');
    assert.deepEqual(invalid.budget,initial.budget);
  }
  assert.deepEqual(f.state.appOwnedEntryJournal,journal);
  assert.equal(f.clicks(),0);
});

test('paired observations send only matched payout counts from both Activity windows and retain the EV cap',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  await f.capture();
  const first=JSON.parse(f.publicRequests.find(r=>r.url.endsWith('/records')).body);
  assert.equal(first.matchedPayouts,undefined);
  assert.equal(f.state.verifiedPredictActivity,undefined);
  await f.ready();
  const zero=await f.call({type:'OWN_POOL_STATUS'});
  const afterStart=JSON.parse(f.publicRequests.filter(r=>r.url.endsWith('/records')).at(-1).body);
  assert.equal(afterStart.matchedPayouts,undefined);
  assert.equal(f.provider.running,true);
  assert.equal(zero.evHistory.settled,0);
  assert.equal(zero.evHistory.actualRate,null);
  assert.equal(zero.evHistory.evRate,null);
  assert.equal(f.clicks(),0);
  const {ledgerId,profileScope}=f.state.appOwnedEntryEnrollment;
  const historicalFills=[],historicalPayouts=[];
  for(let i=0;i<101;i++){
    const start=Math.floor(T/900000)*900000-(i<3?i+2:1440+i)*900000;
    const contract={sourceUrl:'https://robinhood.com/events/private-history-'+i,side:'YES',targetCents:10000,quantity:1,
      marketWindow:{start:iso(start),end:iso(start+900000)}};
    historicalFills.push({...contract,brokerOrderId:null,filledAt:start+60000,action:'BUY',filledQuantity:1,
      limitCents:40,priceCents:39,feeCents:2,debitCents:41,creditCents:null,status:'FILLED',netPayoutCents:null});
    const won=i!==2&&i<81;
    historicalPayouts.push({...contract,settledAt:start+901000,settlementPriceCents:won?100:0,payoutCents:won?100:0});
  }
  const activity=OwnExecution.mergePredictActivity(null,{ledgerId,profileScope,observedAt:T,historicalFills,historicalPayouts});
  const saved={activity,checkedAt:T,reachedCutoff:true,unverified:0,latestCovered:true};
  async function capture(change){
    f.state.verifiedPredictActivity={...saved,...change};
    f.changes({verifiedPredictActivity:{newValue:f.state.verifiedPredictActivity}});
    const offset=f.publicRequests.length;
    await f.capture();
    const records=f.publicRequests.slice(offset).filter(r=>r.url.endsWith('/records'));
    assert.equal(records.length,1);
    assert.doesNotMatch(records[0].body,/private-history|ledgerId|profileScope|brokerOrderId|netCents|evRate/);
    assert.equal(f.state.observation.matchedPayouts,undefined);
    return JSON.parse(records[0].body).matchedPayouts;
  }
  const last14Days={wins:2,losses:1,coverage:'complete'},latest100={wins:80,losses:20,coverage:'complete'};
  const counts={checkedAt:T,last14Days,latest100};
  assert.deepEqual(await capture({}),counts);
  const book=await f.call({type:'OWN_POOL_STATUS'});
  assert.equal(book.evHistory.actualRate,.8);
  assert.equal(book.evHistory.evRate,.5);
  assert.deepEqual(await capture({latestCovered:false}),{checkedAt:T,last14Days,latest100:{...latest100,coverage:'partial'}});
  assert.deepEqual(await capture({omitted:[Date.parse(historicalFills[0].marketWindow.start)]}),
    {checkedAt:T,last14Days:{wins:1,losses:1,coverage:'partial'},latest100:{wins:79,losses:21,coverage:'partial'}});
  const timed=count=>({...activity,fills:activity.fills.map((row,i)=>({...row,
    filledAt:Date.parse(row.marketWindow.start)+(i<count?241000:271000)}))});
  assert.deepEqual(await capture({activity:timed(29)}),counts);
  assert.equal((await f.call({type:'PREDICT_ACTIVITY_STATUS'})).intervals.rows[8].preview.payoutProbability,24/59);
  const thirty=timed(30);
  assert.deepEqual(await capture({activity:thirty}),counts);
  const {intervals}=await f.call({type:'PREDICT_ACTIVITY_STATUS'});
  assert.equal(intervals.rows[8].sample,30);
  assert.equal(intervals.rows[8].preview.payoutProbability,25/60);
  assert.equal(intervals.rows[9].sample,71);
  assert.doesNotMatch(JSON.stringify(intervals),/private-history|ledgerId|profileScope|brokerOrderId|marketWindow|filledAt/);
  const correction={activity:thirty,missingPayouts:[Date.parse(thirty.fills[0].marketWindow.start)]};
  assert.deepEqual(await capture(correction),{checkedAt:T,last14Days,latest100:{...latest100,coverage:'partial'}});
  const corrected=(await f.call({type:'PREDICT_ACTIVITY_STATUS'})).intervals.rows[8];
  assert.equal(corrected.sample,29);
  assert.equal(corrected.entries,30);
  assert.equal(corrected.ambiguous,1);
  assert.equal(corrected.preview.payoutProbability,25/59);
  for(const change of [{checkedAt:T-900000},{checkedAt:T+1},{activity:{...activity,profileScope:'unrelated'}},{activity:null}]){
    assert.equal(await capture(change),undefined);
  }
  assert.equal(f.clicks(),0);
});

test('late public result joins only a verified private fill and updates app history without another click or ledger write',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  await f.capture();await f.ready();
  const {roundKey,sourceUrl,window,terms:{condition,threshold}}=f.state.observation;
  const reviewId=await f.prepare();
  const ordered=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(ordered.order.kind,'FILLED');
  const marketAt=Date.parse(window.end)+2*900000+1000;
  f.moveTo(fixture({feed:true,marketAt}));
  const status=()=>f.call({type:'OWN_POOL_STATUS'});
  const journal=structuredClone(f.state.appOwnedEntryJournal);
  const pending=await status();
  assert.equal(pending.appHistory.pending,1);
  assert.equal(pending.appHistory.actualRate,null);
  const row={roundKey,sourceUrl,window,condition,threshold,winner:'YES',observedAt:iso(marketAt)};
  f.settlementRows.push(row,row);
  f.advance(31000);
  for(const result of await Promise.all([status(),status()])){
    assert.equal(result.evHistory.settled,0);
    assert.deepEqual({...result.appHistory},{wins:1,losses:0,settled:1,pending:0,actualRate:1,evRate:.5});
  }
  assert.deepEqual(f.state.appOwnedEntryJournal,journal);
  assert.equal(f.clicks(),1);
});
test('a cold or failed result lookup never presents unknown past fills as an empty or current app sample',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  await f.capture();await f.ready();
  const {roundKey,sourceUrl,window,terms:{condition,threshold}}=f.state.observation;
  const reviewId=await f.prepare();
  f.settlementRows.offline=true;
  const order=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(order.order.kind,'FILLED');
  const marketAt=Date.parse(window.end)+900000+1000;
  f.moveTo(fixture({feed:true,marketAt}));
  const status=async()=> (await f.call({type:'OWN_POOL_STATUS'})).appHistory;
  assert.equal((await status()).status,'unavailable');
  f.settlementRows.offline=false;
  f.settlementRows.push({roundKey,sourceUrl,window,condition,threshold,winner:'NO',observedAt:iso(marketAt)});
  f.advance(5100);
  const prior=await status();
  assert.equal(prior.evRate,0);
  assert.equal(prior.losses,1);
  f.settlementRows.offline=true;
  f.advance(31000);
  assert.equal((await status()).status,'unavailable');
  f.settlementRows.offline=false;
  f.advance(5100);
  assert.deepEqual(await status(),prior);
  assert.equal(f.clicks(),1);
});
test('Manual can prepare NO in the next cycle after a confirmed YES fill without settlement',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  await f.capture();
  await f.ready();
  const started=await f.call({type:'WORKFLOW_STATUS'});
  const oldMarket=f.state.observation;
  const reviewId=await f.prepare();
  const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(result.order.kind,'FILLED');
  assert.equal(f.clicks(),1);
  const previous=structuredClone(f.state.appOwnedEntryJournal);

  f.moveTo(fixture({feed:true,marketAt:Date.parse(oldMarket.window.end)+1000}));
  f.offer('NO');
  await f.capture();
  const current=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(current.state,'running');
  assert.equal(current.deadline,started.deadline);
  assert.equal(current.remainingCycles,4);
  const read=await f.call({type:'privateTicket',event:'READ'});
  assert.equal(read.executionBook.state,'ready');
  assert.equal(read.executionBook.currentRound.ownPosition.state,'none');
  assert.equal(read.executionBook.priorOwnedRounds[0].state,'FILLED');
  assert.equal(read.executionBook.budget.debitedCents,result.executionBook.budget.debitedCents);
  assert.equal(typeof await f.prepare({side:'NO'}),'string');
  assert.equal(f.clicks(),1);
  assert.deepEqual(f.state.appOwnedEntryJournal,previous);
});

for(const mode of ['manual','auto'])for(const side of ['YES','NO'])for(const cycles of [1,8])
test('Buy continues while prior settlement history is refreshing / '+mode+' / '+side+' / '+cycles,async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
  f.provider.estimateValidity={forecastCurrent:true};
  const first=side==='YES'?'NO':'YES';
  f.offer(first,15);
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:10,
    limits:{...limits,roundLimit:10,minRating:8},requireStopped:true});
  assert.equal(started.state,'running');
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  const buy=reviewId=>f.call({type:'privateTicket',event:'COMMIT',reviewId});
  if(mode==='auto')await tick();
  else assert.equal((await buy(await f.prepare({side:first}))).order.kind,'FILLED');
  const {roundKey,sourceUrl,window,terms:{condition,threshold}}=f.state.observation;
  const previous=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts[0]);
  assert.equal(previous.state,'FILLED');
  assert.equal(f.clicks(),1);
  await new Promise(setImmediate);
  assert.equal(f.provider.state,'entry_analysis_paused');
  assert.equal(f.provider.lastForecast,null);
  assert.equal((await f.call({type:'OWN_POOL_STATUS'})).appHistory.pending,1);

  for(let cycle=1;cycle<cycles;cycle++){
    f.moveTo(fixture({feed:true,marketAt:Date.parse(window.start)+cycle*900000+1000}));
    f.offer(side,50);
    await f.capture();
    if(mode==='auto')await tick();
    assert.equal(f.clicks(),1);
    assert.equal((await f.call({type:'OWN_POOL_STATUS'})).appHistory.pending,1);
  }
  const at=Date.parse(window.start)+cycles*900000+1000;
  f.moveTo(fixture({feed:true,marketAt:at}));
  f.offer(side,15);
  const requested=Promise.withResolvers(),history=Promise.withResolvers(),fetch=f.context.fetch;
  let historyRequests=0;
  f.context.fetch=async(url,options)=>{
    if(!url.endsWith('/settlement-history'))return fetch(url,options);
    historyRequests++;
    requested.resolve();
    return new Response(JSON.stringify({version:1,rows:await history.promise}));
  };
  let completed=false;
  const action=f.capture().then(async()=>{
    if(mode==='auto')return tick();
    const reviewId=await f.prepare({side});
    assert.equal(f.clicks(),1);
    return buy(reviewId);
  }).then(value=>{completed=true;return value;});
  try{
    await Promise.race([requested.promise,action]);
    await new Promise(setImmediate);
    assert.equal(historyRequests,1);
    assert.equal(completed,true,'current Buy completes before prior settlement responds');
    assert.equal(f.clicks(),2);
    const current=await f.call({type:'WORKFLOW_STATUS'});
    assert.deepEqual([current.mode,current.deadline,current.remainingCycles], [mode,started.deadline,10-cycles]);
    assert.equal(current.automatic.state,mode==='auto'?'armed':'disarmed');
  }finally{
    const row={roundKey,sourceUrl,window,condition,threshold,winner:first,observedAt:iso(at)};
    history.resolve([row,row]);
    await action;
  }
  const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
  assert.deepEqual(attempts[0],previous);
  assert.deepEqual([attempts[1].roundKey,attempts[1].side,attempts[1].runId],
    [f.state.observation.roundKey,side,previous.runId]);
  if(mode==='auto')await tick();
  assert.equal(f.clicks(),2);
  for(let read=0;read<2;read++){
    const {appHistory}=await f.call({type:'OWN_POOL_STATUS'});
    assert.deepEqual([appHistory.wins,appHistory.losses,appHistory.settled],[1,0,1]);
  }
  await f.call({type:'WORKFLOW_STOP'});
});

for(const side of ['YES','NO'])test('Manual binds '+side+' to the replacement event document after a fill',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  const rate=s=>f.offer(s);
  const first=side==='YES'?'NO':'YES';
  rate(first);await f.capture();await f.ready();
  const {deadline}=await f.call({type:'WORKFLOW_STATUS'});
  async function buy(s){
    const reviewId=await f.prepare({side:s});
    const commit={type:'privateTicket',event:'COMMIT',reviewId};
    assert.equal((await f.call(commit)).order.kind,'FILLED');
    await f.call(commit);
  }
  await buy(first);
  assert.equal(f.clicks(),1);
  const prior=f.state.observation;
  f.moveTo(fixture({feed:true,marketAt:Date.parse(prior.window.end)+1000}),'next-doc');
  rate(side);await f.capture();
  const current=await f.call({type:'WORKFLOW_STATUS'});
  assert.deepEqual([current.state,current.deadline,current.remainingCycles],['running',deadline,4]);
  await buy(side);
  assert.equal(f.clicks(),2);
  const commits=f.events.filter(e=>e.event==='COMMIT');
  assert.deepEqual(commits.map(e=>[e.ownPermit.side,e.ownPermit.binding.documentId,e.ownPermit.binding.roundKey]),
    [[first,'doc-1',prior.roundKey],[side,'next-doc',f.state.observation.roundKey]]);
});

test('a prior Manual ratings hold survives a missing owned-order module on restart',async()=>{
  const f=fixture({executionModule:null,initialState:{manualRatingsOrderHold:true}});
  for(const mode of ['manual','auto']){
    const result=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
    assert.equal(result.reason,'own_ledger_unavailable');
  }
  assert.equal(f.publicRequests.length,0);assert.equal(f.clicks(),0);
});

for(const mode of ['manual','auto'])test('PARITY '+mode+' ratings preserve the held journal and block trading through restart',async()=>{
  const prior=fixture({lostReply:true});await prior.ready();const reviewId=await prior.prepare();
  assert.equal((await prior.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,'UNKNOWN');
  const saved=structuredClone(prior.state),journal=JSON.stringify(saved.appOwnedEntryJournal);
  for(const cycleLimit of [5,0]){
    const f=fixture({realWorkflow:true,initialState:saved});
    f.provider.safety={state:'paused',ready:false,incidentId:'old-submit',observerGeneration:'fixture',ratingsOnlyReady:true,reasons:['execution_uncertain']};
    f.provider.running=false;
    const options={type:'WORKFLOW_START',mode,cycleLimit,requireStopped:true,limits:{...limits,roundLimit:cycleLimit}};
    const started=await f.call(options);
    assert.equal(started.state,'running',JSON.stringify(started));assert.equal(started.purpose,'ratings_only');
    assert.equal(started.mode,mode);assert.equal(started.automatic.state,'disarmed');
    assert.equal(started.cycleLimit,cycleLimit);assert.equal(started.remainingCycles,cycleLimit||null);
    assert.equal(started.deadline,cycleLimit?iso(Date.parse(f.state.observation.window.start)+cycleLimit*900000):null);
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'running');assert.equal(f.provider.safety.ready,false);
    assert.equal(JSON.stringify(f.state.appOwnedEntryJournal),journal);
    const cold=fixture({realWorkflow:true,initialState:f.state});
    assert.equal((await cold.call({type:'WORKFLOW_STATUS'})).state,'stopped');assert.equal(cold.provider.purpose,undefined);
    for(const worker of [f,cold]){
      for(const event of ['ARM','UPDATE','PREPARE','PREPARE_CANCEL','COMMIT']){
        const reply=await worker.call({type:'privateTicket',event});assert.equal(reply.order.reason,'own_submission_unresolved');
      }
      assert.equal((await worker.call({type:'AUTO_ARM',limits})).canArm,false);
      assert.ok((await worker.call({type:'privateTicket',event:'READ'})).snapshot);
      assert.equal(worker.events.some(e=>['ARM','UPDATE','PREPARE','COMMIT','PREPARE_CANCEL'].includes(e.event)),false);
      assert.equal(worker.clicks(),0);
    }
    assert.equal((await f.call({type:'WORKFLOW_STOP'})).state,'stopped');
    assert.equal(JSON.stringify(f.state.appOwnedEntryJournal),journal);
  }
});

for(const mode of ['manual','auto'])test('PARITY '+mode+' ratings require native containment and retain an uncertain Stop',async()=>{
  const prior=fixture({lostReply:true});await prior.ready();
  const reviewId=await prior.prepare();await prior.call({type:'privateTicket',event:'COMMIT',reviewId});
  const options={type:'WORKFLOW_START',mode,cycleLimit:5,requireStopped:true,limits};
  for(const [order,shouldStart] of [[null,false],[{kind:'SUBMITTING',reason:'user_pause',paused:true},false],
    [{kind:'UNKNOWN',reason:'timeout',paused:true},false],[{kind:'UNKNOWN',reason:'user_pause',paused:false},false],
    [{kind:'UNKNOWN',reason:'user_pause',paused:true},true]]){
    const f=fixture({realWorkflow:true,initialState:prior.state,pauseOrder:order});
    f.provider.running=false;f.provider.safety={state:'paused',ready:false,incidentId:'inc',observerGeneration:'fixture',ratingsOnlyReady:true,reasons:['execution_uncertain']};
    const r=await f.call(options);assert.equal(r.state==='running',shouldStart);
    assert.equal(f.provider.purpose,shouldStart?'ratings_only':undefined);
    if(shouldStart){
      const stopped=await f.call({type:'WORKFLOW_STOP'});
      assert.equal(stopped.stopPending,true);assert.equal(stopped.reason,'stop_unconfirmed');
      assert.equal((await f.call(options)).stopPending,true);assert.equal(f.provider.running,false);
    }
  }
  const normal=fixture({realWorkflow:true});await normal.ready();
  assert.equal(normal.provider.purpose,undefined);
  const injected=await normal.call({...options,purpose:'ratings_only',mode:'auto'});
  assert.notEqual(injected.purpose,'ratings_only');assert.equal(normal.provider.purpose,undefined);
});

test('explicit Manual pending Stop recovery retains a previous unresolved submission and admits only ratings',async()=>{
  const prior=fixture({lostReply:true});await prior.ready();
  prior.offer('NO');
  const reviewId=await prior.prepare({side:'NO'});await prior.call({type:'privateTicket',event:'COMMIT',reviewId});
  const unresolved=structuredClone(prior.state.appOwnedEntryJournal.ledger.attempts);
  assert.equal(unresolved[0].side,'NO');assert.equal(unresolved[0].state,'UNKNOWN');
  await prior.call({type:'WORKFLOW_STOP'});await new Promise(setImmediate);
  assert.notEqual(prior.state.appOwnedEntryJournal.ledger.runs[0].closedAt,null);
  const order={kind:'UNKNOWN',reason:'user_pause',paused:true};
  const f=fixture({realWorkflow:true,initialState:prior.state,pauseOrder:order});
  f.provider.safety={state:'paused',ready:false,incidentId:'held',observerGeneration:'fixture',ratingsOnlyReady:true,reasons:['execution_uncertain']};
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).stopPending,true);
  const journal=structuredClone(f.state.appOwnedEntryJournal);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,unresolved);
  const options={type:'WORKFLOW_START',mode:'manual',cycleLimit:5,requireStopped:true,limits};
  assert.equal((await f.call(options)).stopPending,true,'local containment cannot acknowledge the original Stop');
  order.kind='PAUSED';
  const started=await f.call(options);
  assert.equal(started.state,'running');assert.equal(started.purpose,'ratings_only');
  for(const event of ['ARM','PREPARE','PREPARE_CANCEL','COMMIT']){
    assert.equal((await f.call({type:'privateTicket',event})).order.reason,'own_submission_unresolved');
  }
  assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
  assert.equal(f.clicks(),0);assert.deepEqual(f.state.appOwnedEntryJournal,journal);
});

test('a next-cycle Manual handoff fences trading before acknowledging native preparation pause',async()=>{
  const original=fixture({lostReply:true,feed:true});
  await original.ready();
  const reviewId=await original.prepare();
  await original.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(original.state.appOwnedEntryJournal.ledger.attempts[0].state,'UNKNOWN');
  const observation=original.state.observation,journal=structuredClone(original.state.appOwnedEntryJournal);
  const pause={roundKey:observation.roundKey,windowStart:observation.window.start,windowEnd:observation.window.end,observerGeneration:'fixture'};
  const initialState={appOwnedEntryJournal:journal,appOwnedEntryEnrollment:original.state.appOwnedEntryEnrollment};
  for(const [kind,changed,accepted] of [['SUBMITTING',false,false],['UNKNOWN',true,false],['UNKNOWN',false,true]]){
    const next=fixture({offset:900000,feed:true,initialState,pauseOrder:{kind,reason:'user_pause',paused:true},
      pauseHook:()=>{if(changed)next.changes({collectorCommandId:{oldValue:1,newValue:2}});}});
    await next.capture();
    next.context.originalPause=pause;
    const captured=next.state.observation;
    next.context.successor={roundKey:captured.roundKey,...captured.window,exchangeContractId:captured.exchangeContractId};
    for(const [field,value] of [['roundKey','other-quarter'],['exchangeContractId','other-instrument']]){
      next.context.wrongSuccessor={...next.context.successor,[field]:value};
      assert.equal(await vm.runInContext('prepareManualContinuation(originalPause,wrongSuccessor,()=>true)',next.context),false);
      assert.equal(next.events.filter(event=>event.event==='PAUSE').length,0);
    }
    const resumed=await vm.runInContext('prepareManualContinuation(originalPause,successor,()=>true)',next.context);
    assert.equal(resumed,accepted);
    assert.equal(next.state.manualRatingsOrderHold,true);
    assert.equal(next.events.filter(event=>event.event==='PAUSE').length,1);
    for(const event of ['ARM','UPDATE','PREPARE','PREPARE_CANCEL','COMMIT'])
      assert.equal((await next.call({type:'privateTicket',event})).order.reason,'own_submission_unresolved');
    assert.equal(next.clicks(),0);
    assert.deepEqual(next.state.appOwnedEntryJournal,journal);
  }
});
test('Auto BUY shares actual background durable boundary with the raw broker book still UNKNOWN',async()=>{
  const f=fixture();await f.ready('auto');await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(f.clicks(),1);assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'FILLED');
  assert.equal(f.events.filter(e=>e.event==='COMMIT').length,1);
});
test('Auto retries same-price BUY after a verified terminal zero-fill with separate review and receipt identities',async()=>{
  for(const firstStatus of ['REJECTED','EXPIRED','CANCELED','PENDING']){
    const f=fixture({feed:true,realWorkflow:true,nativeStatus:click=>click===1?firstStatus:'PENDING'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();await f.ready('auto');
    const started=await f.call({type:'WORKFLOW_STATUS'});
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const attempts=()=>f.state.appOwnedEntryJournal.ledger.attempts;
    const controls=()=>f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action);
    const refresh=offset=>f.moveTo(fixture({feed:true,marketAt:T+offset}));
    await tick();
    const first=attempts()[0];assert.equal(first.state,firstStatus);
    assert.equal(first.brokerOrderId,'own-broker-1');
    assert.equal(controls().includes('pause_entry_analysis'),firstStatus==='PENDING');
    let terminalAt=0;
    if(firstStatus==='PENDING'){
      refresh(121000);await tick();
      assert.equal(f.clicks(),1);assert.equal(attempts()[0].state,'PENDING');
      assert.equal(f.events.some(event=>event.event==='PREPARE_CANCEL'),false);
      terminalAt=122000;refresh(terminalAt);
      f.readReceipt(target=>target.brokerOrderId===first.brokerOrderId?{
        brokerOrderId:first.brokerOrderId,side:first.side,quantity:first.quantity,limitCents:first.limitCents,
        status:'CANCELED',filledQuantity:0,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+terminalAt
      }:null);
      await tick();f.readReceipt(null);
      assert.equal(controls().filter(action=>action==='resume_entry_analysis').length,1);
      assert.equal(f.provider.lastForecast,null);
    }
    const terminal=structuredClone(attempts()[0]);
    assert.equal(terminal.state,firstStatus==='PENDING'?'CANCELED':firstStatus);
    assert.equal(terminal.filledQuantity,0);assert.equal(terminal.confirmedFeeCents,2);
    refresh(terminalAt+9999);await tick();assert.equal(f.clicks(),1);
    refresh(terminalAt+10000);await tick();
    assert.equal(f.clicks(),2,firstStatus+' permits one new submission after the cooldown');
    const second=attempts()[1];
    assert.deepEqual(attempts()[0],terminal,'the first receipt is preserved exactly');
    assert.equal(second.brokerOrderId,'own-broker-2');
    assert.equal(second.reviewFingerprint,terminal.reviewFingerprint,'matching terms do not establish receipt ownership');
    assert.notEqual(second.reviewId,terminal.reviewId);
    assert.equal(second.runId,terminal.runId);
    assert.equal(second.roundKey,terminal.roundKey);
    assert.equal(second.state,'PENDING');
    await tick();
    const pending=await f.call({type:'privateTicket',event:'READ'});
    assert.equal(pending.order.kind,'PENDING');
    assert.equal(pending.order.result.id,second.brokerOrderId);
    assert.equal(pending.order.review.id,second.reviewId);
    assert.equal(pending.executionBook.budget.debitedCents,terminal.confirmedFeeCents+second.confirmedFeeCents);
    refresh(terminalAt+11000);
    f.readReceipt(target=>target.brokerOrderId===second.brokerOrderId?{
      brokerOrderId:second.brokerOrderId,side:second.side,quantity:second.quantity,limitCents:second.limitCents,
      status:'FILLED',filledQuantity:second.quantity,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+terminalAt+11000
    }:null);
    await tick();
    assert.equal(attempts()[1].state,'FILLED');
    assert.deepEqual(attempts()[0],terminal,'the later fill can update only its own receipt');
    const check=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(check.deadline,started.deadline);
    assert.equal(check.remainingCycles,started.remainingCycles);
    assert.equal(f.events.filter(event=>event.event==='COMMIT').length,2);
  }
});
test('storage failure blocks before native submit and an unknown reply preserves a durable hold',async()=>{
  const failed=fixture({writeFault:true});await failed.ready();const id=await failed.prepare();await failed.call({type:'privateTicket',event:'COMMIT',reviewId:id});assert.equal(failed.clicks(),0);
  const lost=fixture({lostReply:true});await lost.ready();const reviewId=await lost.prepare();const reply=await lost.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(lost.clicks(),1);assert.equal(reply.order.kind,'UNKNOWN');assert.equal(lost.state.appOwnedEntryJournal.ledger.attempts[0].state,'UNKNOWN');
  await lost.call({type:'privateTicket',event:'COMMIT',reviewId});assert.equal(lost.clicks(),1);
});
test('Done needs the exact durable completion before acknowledgment, never a passive read or another order',async()=>{
  for(const scenario of ['compact','filled','unknown','paused','expired','writeFailed','transportLost','notDismissible','pending','unresponsive','lostFilledAck','filledWriteFailed']){
    const f=fixture({donePending:scenario!=='notDismissible',completionObserved:!['filled','unknown','pending','lostFilledAck','filledWriteFailed'].includes(scenario),
      lostReply:scenario==='unknown',transportLost:scenario==='transportLost',nativeStatus:scenario==='pending'?'PENDING':'FILLED'});
    await f.ready();
    const reviewId=await f.prepare(),tabs=f.context.chrome.tabs,local=f.context.chrome.storage.local,requests=[];
    const original=tabs.sendMessage,write=local.set;
    tabs.sendMessage=async(tab,message)=>{
      if(message.type!=='dismissOwnedCompletion')return original(tab,message);
      requests.push({tab,proof:message.proof,saved:journalState(f)});
      if(['unresponsive','lostFilledAck'].includes(scenario))throw Error('synthetic delivery failed');
      return {dismissed:true};
    };
    local.set=async value=>{
      if(scenario==='filledWriteFailed'&&value.appOwnedEntryJournal?.contexts[0]?.receipt)throw Error('synthetic write failure');
      if(value.appOwnedEntryEnrollment?.observations?.length){
        if(scenario==='writeFailed')throw Error('synthetic write failure');
        if(scenario==='expired')f.advance(3000);
        if(scenario==='paused')vm.runInContext('revokeOwnExecution()',f.context);
      }
      return write(value);
    };
    const reply=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    await f.call({type:'privateTicket',event:'READ'});
    assert.equal(f.clicks(),1,scenario);
    assert.equal(requests.length,['compact','filled','unresponsive','lostFilledAck'].includes(scenario)?1:0,scenario);
    if(!requests.length)continue;
    const {tab,proof,saved}=requests[0],attempt=saved.appOwnedEntryJournal.ledger.attempts[0];
    const dispatched=saved.appOwnedEntryJournal.contexts[0].attempt;
    assert.equal(tab,1);assert.equal(proof.attemptId,attempt.attemptId);assert.equal(proof.reviewId,reviewId);
    assert.equal(proof.submitRequestId,dispatched.submitRequestId);assert.equal(proof.generation,dispatched.binding.generation);
    if(['filled','lostFilledAck'].includes(scenario)){
      assert.equal(proof.brokerOrderId,attempt.brokerOrderId);
      assert.equal(proof.sourceUpdatedAt,saved.appOwnedEntryJournal.contexts[0].receipt.sourceUpdatedAt);
      assert.equal(reply.order.kind,'FILLED');
      assert.equal(attempt.state,'FILLED');
      assert.equal(proof.observedAt,saved.appOwnedEntryJournal.contexts[0].receipt.observedAt);
    }else{
      assert.equal(reply.order.kind,'UNKNOWN');assert.equal(attempt.state,'UNKNOWN');assert.equal(attempt.brokerOrderId,null);
      assert.equal(attempt.reservedCents,attempt.quantity*attempt.limitCents+2);
      assert.equal(proof.brokerOrderId,undefined);
      assert.equal(proof.observedAt,saved.appOwnedEntryEnrollment.observations[0].observedAt);
      assert.equal(reply.order.receiptDiagnostic,scenario==='compact'?'completion_dismissed':'completion_recorded');
    }
  }
});

test('receipt diagnostic is returned only to the originating Manual commit with a durable unknown',async()=>{
  for(const mode of ['manual','quantity','automatic','unrecognized','expired']){
    const receiptDiagnostic=mode==='unrecognized'?'synthetic private text':mode==='quantity'?'review_quantity_error':'review_gone';
    const f=fixture({receiptDiagnostic,diagnosticDelay:mode==='expired'?2000:0});await f.ready();const reviewId=await f.prepare();
    const reply=mode==='automatic'?await vm.runInContext(`automaticRequest('COMMIT',undefined,{reviewId:${JSON.stringify(reviewId)}})`,f.context)
      :await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(f.clicks(),1);
    assert.equal(reply.order.kind,'UNKNOWN');assert.equal(reply.order.reason,'own_submission_unresolved');
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'UNKNOWN');
    assert.equal(f.state.appOwnedEntryJournal.contexts[0].receipt,null);
    assert.equal(reply.order.receiptDiagnostic,mode==='manual'||mode==='quantity'?receiptDiagnostic:undefined);
    assert.equal(reply.order.nativeOutcome,undefined);
    const read=await f.call({type:'privateTicket',event:'READ'});
    assert.equal(read.order.receiptDiagnostic,undefined);
    const repeated=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(repeated.order.receiptDiagnostic,undefined);assert.equal(f.clicks(),1);
    for(const value of [f.state.appOwnedEntryJournal,f.publicRequests])assert.equal(JSON.stringify(value).includes(receiptDiagnostic),false);
  }
});
test('a malformed falsy legacy journal without a marker cannot be replaced by enrollment',async()=>{
  for(const value of [false,0,'']){
    const f=fixture({initialState:{appOwnedEntryJournal:value}});
    assert.equal((await f.call({type:'OWN_POOL_STATUS'})).reason,'own_ledger_unavailable');
    const reply=await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    assert.equal(reply.state,'blocked');assert.equal(f.state.appOwnedEntryJournal,value);assert.equal(f.writes.length,0);
  }
});
test('enrollment requires explicit user declarations and cannot overwrite an existing or missing enrolled journal',async()=>{
  const f=fixture();const missing=await f.call({type:'OWN_POOL_STATUS'});assert.equal(missing.reason,'declared_pool_required');assert.equal(f.state.appOwnedEntryJournal,undefined);
  const denied=await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:false,declaredCapCents:500});assert.equal(denied.state,'blocked');assert.equal(f.state.appOwnedEntryJournal,undefined);
  await f.ready();const before=JSON.stringify(f.state.appOwnedEntryJournal);await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:999});assert.equal(JSON.stringify(f.state.appOwnedEntryJournal),before);
  delete f.state.appOwnedEntryJournal;assert.equal((await f.call({type:'OWN_POOL_STATUS'})).reason,'own_ledger_unavailable');
});
test('Stop and changed collector ownership during durable writes prevent dispatch; Stop also wins during Start',async()=>{
  for(const change of ['stop','collector','source','entry']){
    let f;f=fixture({beforeWrite:async count=>{if(count!==3)return;
      if(change==='stop')void f.call({type:'WORKFLOW_STOP'});
      else if(change==='entry')vm.runInContext('revokeOwnExecution()',f.context);
      else {const key=change==='collector'?'collectorCommandId':'eventTabId',oldValue=f.state[key];f.state[key]++;
        f.changes({[key]:{oldValue,newValue:f.state[key]}});}
    }});await f.ready();const reviewId=await f.prepare();await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(f.clicks(),0,change);assert.equal(f.events.filter(e=>e.event==='COMMIT').length,0,change);
  }
  let f;f=fixture({beforeWrite:async count=>{if(count===2)void f.call({type:'WORKFLOW_STOP'});}});
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const result=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits});assert.equal(result.state,'stopped');assert.equal(f.clicks(),0);
});
const journalState=f=>({appOwnedEntryJournal:structuredClone(f.state.appOwnedEntryJournal),appOwnedEntryEnrollment:structuredClone(f.state.appOwnedEntryEnrollment)});

async function pastUnknown(marketAt,side='NO'){
  const old=fixture({lostReply:true,marketAt});await old.ready();
  if(side==='NO')old.offer('NO');
  const reviewId=await old.prepare({side});
  assert.equal((await old.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,'UNKNOWN');
  await old.call({type:'WORKFLOW_STOP'});await new Promise(setImmediate);
  const journal=old.state.appOwnedEntryJournal;
  assert.equal(journal.ledger.attempts[0].state,'UNKNOWN');
  assert.notEqual(journal.ledger.runs[0].closedAt,null);
  return {initialState:{...journalState(old),manualRatingsOrderHold:true},priorReview:old.controller.status().review,
    priorMarket:{roundKey:old.state.observation.roundKey,...old.state.observation.window}};
}

function stoppedPriorRun(f){
  Object.assign(f.provider,{running:false,requestInFlight:false,forecastRefreshPending:false,analysisResumePending:false,estimateValidity:{forecastCurrent:true},
    safety:{state:'paused',ready:false,incidentId:'held-original',observerGeneration:'fixture',ratingsOnlyReady:true,reasons:['execution_uncertain']}});
}
const targetStart=Date.parse('2027-01-01T00:00:00Z');
const targetRequest={type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true};
async function targetWorker(state,{sameWindow=false,...options}={}){
  const saved=await pastUnknown(sameWindow?targetStart+1000:targetStart-60000);
  if(state==='ready'){
    const empty=fixture({marketAt:targetStart-960000});
    await empty.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    saved.initialState=journalState(empty);
  }else saved.initialState.appOwnedEntryJournal.ledger.attempts[0].state=state;
  const f=fixture({...saved,realWorkflow:true,feed:'target',marketAt:targetStart+60000,workflowDelay:async()=>{},...options});
  stoppedPriorRun(f);
  Object.assign(f.provider,{lastForecast:null,estimateValidity:{forecastCurrent:false}});
  Object.assign(f.provider.safety,{observerInstanceId:'owned-worker',persistence:'durable',resumeAvailable:false,
    priorExecutionWindowStart:saved.priorMarket.start,boundPriorExecution:true,ratingsOnlyMarket:ratingsMarket(f)});
  await f.capture();
  const send=f.context.fetch;
  f.context.fetch=(url,options)=>{
    if(!url.endsWith('/safety/prior-order-start'))return send(url,options);
    f.publicRequests.push({url,body:options.body});
    return new Response(JSON.stringify({entryRefusal:'promotion_scope_market'}),{status:409});
  };
  return f;
}
for(const state of ['DISPATCHED','UNKNOWN','ready'])test('target Manual 3 without a prior EV or Buy keeps the old hold through expiry / '+state,async()=>{
  const f=await targetWorker(state),original=structuredClone(f.state.appOwnedEntryJournal);
  const started=await f.call(targetRequest);
  assert.equal(started.state,'running',JSON.stringify(started));
  assert.equal(started.purpose,'ratings_only');assert.equal(started.mode,'manual');
  assert.equal(started.deadline,iso(targetStart+3*900000));assert.equal(started.remainingCycles,3);
  assert.equal(f.provider.lastForecast,null);assert.equal(f.state.manualRatingsOrderHold,true);
  for(let cycle=0;cycle<3;cycle++){
    if(cycle){
      f.moveTo(fixture({feed:'target',marketAt:targetStart+cycle*900000+60000}));
      f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);await f.capture();
    }
    const status=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(status.state,'running');assert.equal(status.purpose,'ratings_only');
    assert.equal(status.remainingCycles,3-cycle);assert.equal(status.automatic.state,'disarmed');
    assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
    for(const event of ['ARM','PREPARE','COMMIT'])
      assert.equal((await f.call({type:'privateTicket',event})).order.reason,'own_submission_unresolved');
  }
  f.advance(840000);
  const expired=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(expired.remainingCycles,0);assert.notEqual(expired.state,'running');
  await new Promise(setImmediate);
  assert.equal(f.provider.running,false);assert.equal(f.provider.safety.incidentId,'held-original');
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  assert.deepEqual(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>{
    const {commandId,...control}=JSON.parse(r.body);assert.ok(Number.isSafeInteger(commandId));return control;
  }),
    [{action:'start',newSession:true,purpose:'ratings_only',ratingsIncidentId:'held-original',observerGeneration:'fixture',manualRatingsCountdown:true},{action:'stop'}]);
});
function reserveEntireCap(f){
  const ledger=f.state.appOwnedEntryJournal.ledger;
  ledger.declaredCapCents=ledger.attempts[0].reservedCents;
  assert.ok(ledger.declaredCapCents>0);
}
for(const state of ['DISPATCHED','UNKNOWN'])test('target Manual ratings preserve the fully reserved cap / '+state,async()=>{
  const f=await targetWorker(state);
  reserveEntireCap(f);
  const original=structuredClone(f.state.appOwnedEntryJournal);
  const result=await f.call(targetRequest);
  assert.equal(result.state,'running',JSON.stringify(result));assert.equal(result.purpose,'ratings_only');
  assert.equal(result.remainingCycles,3);assert.equal(result.automatic.state,'disarmed');
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).purpose,'ratings_only');
  assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
  for(const event of ['PREPARE','COMMIT'])
    assert.equal((await f.call({type:'privateTicket',event})).order.reason,'own_submission_unresolved');
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  assert.equal(f.provider.running,false);assert.equal(f.provider.safety.incidentId,'held-original');
  assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  assert.deepEqual(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action),['start','stop']);
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.writes.length,0);assert.equal(f.clicks(),0);
});
test('fully reserved cap never permits Auto dispatch, legacy prior-order clearance or ratings promotion',async()=>{
  for(const [state,mode,feed] of [['DISPATCHED','auto','target'],['DISPATCHED','manual',true],['UNKNOWN','manual',true],['UNKNOWN','auto',true]]){
    const f=await targetWorker(state,{feed});
    reserveEntireCap(f);
    const started=await f.call({...targetRequest,mode});
    if(state==='DISPATCHED')assert.equal(started.reason,'execution_uncertain');
    else assert.equal(started.purpose,'ratings_only');
    const status=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(status.automatic.state,'disarmed');
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')||
      r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='promote_ratings_entry'),false);
    assert.equal(f.clicks(),0);
  }
});
test('target Manual refuses invalid budgets even under a verified prior hold',async()=>{
  for(const invalid of [{availableDeclaredCents:-1},{availableDeclaredCents:null},{availableDeclaredCents:1},{reservedCents:undefined},
    {debitedCents:1},{declaredCapCents:0,reservedCents:0},{kind:'unknown'}]){
    const executionModule={...OwnExecution,create(options){
      const real=OwnExecution.create(options);
      return {...real,async readBook(...args){
        const book=await real.readBook(...args);
        return {...book,budget:{...book.budget,...invalid}};
      }};
    }};
    const f=await targetWorker('DISPATCHED',{executionModule});
    reserveEntireCap(f);
    assert.equal((await f.call(targetRequest)).reason,'execution_uncertain');
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')),false);
    assert.equal(f.writes.length,0);assert.equal(f.clicks(),0);
  }
});
test('target Manual after a completed Stop starts ratings once and honors the next Stop',async()=>{
  const f=await targetWorker('DISPATCHED');
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  const started=await f.call(targetRequest);
  assert.equal(started.purpose,'ratings_only');assert.equal(started.state,'running');
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'user_stopped');
  assert.equal(f.provider.running,false);assert.equal(f.clicks(),0);
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,1);
});
test('target Auto retains the earlier DISPATCHED refusal and never arms',async()=>{
  const f=await targetWorker('DISPATCHED');
  const result=await f.call({...targetRequest,mode:'auto'});
  assert.equal(result.reason,'execution_uncertain');
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).automatic.state,'disarmed');
  assert.equal(f.provider.running,false);assert.equal(f.clicks(),0);
});
test('target guard requires a verified earlier incident, fresh paired market, durable journal and quiet execution',async()=>{
  for(const fault of ['same window','live permit','reserved','missing journal','unknown contract','missing market','stale','instrument',
    'wrong generation','unbound','missing prior','same incident window','memory','invalid reason','provider busy','private command','hold write']){
    const f=await targetWorker(fault==='reserved'?'RESERVED':fault==='unbound'?'ready':'DISPATCHED',{sameWindow:fault==='same window'});
    const safety=f.provider.safety,journal=f.state.appOwnedEntryJournal;
    if(fault==='live permit')journal.contexts[0].attempt.expiresAt=targetStart+90000;
    if(fault==='missing journal')delete f.state.appOwnedEntryJournal;
    if(fault==='unknown contract')journal.ledger.attempts[0].contractFingerprint=journal.contexts[0].attempt.contractFingerprint='unknown';
    if(fault==='missing market')delete safety.ratingsOnlyMarket;
    if(fault==='stale')safety.ratingsOnlyMarket.capturedAt=iso(targetStart+55000);
    if(fault==='instrument')safety.ratingsOnlyMarket.exchangeContractId='different';
    if(fault==='wrong generation')safety.observerGeneration='different';
    if(fault==='unbound')delete safety.boundPriorExecution;
    if(fault==='missing prior')delete safety.priorExecutionWindowStart;
    if(fault==='same incident window')safety.priorExecutionWindowStart=iso(targetStart);
    if(fault==='memory')safety.persistence='memory';
    if(fault==='invalid reason')safety.reasons.push('unknown_hold');
    if(fault==='provider busy')f.provider.requestInFlight=true;
    if(fault==='private command')vm.runInContext("privateRequests.add({event:'COMMIT'})",f.context);
    if(fault==='hold write'){
      const store=f.context.chrome.storage.local,set=store.set;
      store.set=value=>value.manualRatingsOrderHold?Promise.reject(Error('unavailable')):set(value);
    }
    const result=await f.call(targetRequest);
    assert.notEqual(result.state,'running',fault);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start'),false,fault);
    assert.equal(f.provider.running,false,fault);assert.equal(f.writes.length,0,fault);assert.equal(f.clicks(),0,fault);
  }
});
test('target guard rechecks the hold after native Pause and yields to Stop during admission',async()=>{
  for(const fault of ['incident','instance','revision','fence','Stop']){
    let f,stopped=false;
    f=await targetWorker('DISPATCHED',{beforeProviderStatus:async()=>{
      if(fault==='Stop'&&!stopped){stopped=true;await f.call({type:'WORKFLOW_STOP'});}
    },pauseHook(){
      if(fault==='incident')f.provider.safety.incidentId='replacement';
      if(fault==='instance')f.provider.safety.observerInstanceId='replacement';
      if(fault==='revision')f.state.appOwnedEntryJournal.ledger.revision++;
      if(fault==='fence')delete f.state.manualRatingsOrderHold;
    }});
    const result=await f.call(targetRequest);
    assert.notEqual(result.state,'running',fault);
    if(fault==='Stop')assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'user_stopped');
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start'),false,fault);
    assert.equal(f.provider.running,false,fault);assert.equal(f.clicks(),0,fault);
  }
});
test('Manual refusal after losing an enrolled journal replaces the old Stop without creating a new run',async()=>{
  const f=fixture({realWorkflow:true});
  const enrolled=await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  assert.equal(enrolled.state,'ready');
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  await new Promise(setImmediate);
  delete f.state.appOwnedEntryJournal;
  const result=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true});
  assert.equal(result.status,'app_entry_blocked');assert.equal(result.reason,'own_ledger_unavailable');
  const heartbeat=require('../companion/observer-transport.cjs').workflowHealth(vm.runInContext('observerWorkflowStatus()',f.context));
  for(const status of [await f.call({type:'WORKFLOW_STATUS'}),heartbeat,result.setupStatus]){
    assert.equal(status.reason,'own_ledger_unavailable');assert.equal(status.state,'stopped');
    assert.equal(status.remainingCycles,3);assert.equal(status.deadline,null);assert.equal(status.diagnostic,undefined);
    assert.equal(status.entry,undefined);
  }
  assert.equal(f.state.appOwnedEntryJournal,undefined);assert.equal(f.clicks(),0);
  assert.deepEqual(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action),['stop']);
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).diagnostic.sequence,2);
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'user_stopped');
});
test('Manual refusal carries only a verified reason and a real Stop wins while the earlier-order check is outstanding',async()=>{
  const saved=await pastUnknown(T);
  saved.initialState.appOwnedEntryJournal.ledger.attempts[0].state='DISPATCHED';
  for(const refusal of ['promotion_scope_market','PRIVATE_CANARY','Stop']){
    const f=fixture({...structuredClone(saved),realWorkflow:true,feed:true,offset:900000});
    stoppedPriorRun(f);await f.capture();
    const send=f.context.fetch;
    let posts=0;
    f.context.fetch=async(url,options)=>{
      if(!url.endsWith('/safety/prior-order-start'))return send(url,options);
      posts++;
      if(refusal==='Stop')await f.call({type:'WORKFLOW_STOP'});
      return new Response(JSON.stringify({entryRefusal:refusal}),{status:409});
    };
    const result=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true});
    const panel=await f.call({type:'WORKFLOW_STATUS'});
    if(refusal==='Stop'){
      assert.equal(posts,1);assert.equal(panel.reason,'user_stopped');assert.equal(panel.diagnostic.operation,'stop');
      assert.equal(result.reason,'user_stopped');assert.equal(result.setupStatus,undefined);
    }else{
      const reason=refusal==='PRIVATE_CANARY'?'prior_order_proof_refused':refusal;
      assert.equal(posts,2);assert.equal(panel.entryDiagnosticReason,reason);
      assert.equal(result.setupStatus.entryDiagnosticReason,reason);
      assert.equal(vm.runInContext('observerWorkflowStatus().entry.reason',f.context),reason);
      assert.doesNotMatch(JSON.stringify([result,panel]),/PRIVATE_CANARY/);
    }
    assert.equal(f.provider.safety.incidentId,'held-original');assert.equal(f.provider.running,false);
    assert.deepEqual(f.state.appOwnedEntryJournal,saved.initialState.appOwnedEntryJournal);assert.equal(f.clicks(),0);
  }
});
test('Manual refusal keeps three selected cycles apart from a previous Stop until an explicit recheck or Stop',async()=>{
  const saved=await pastUnknown(T);
  saved.initialState.appOwnedEntryJournal.ledger.attempts[0].state='DISPATCHED';
  const original=structuredClone(saved.initialState.appOwnedEntryJournal);
  const start={type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true};
  for(const previousStop of [false,true]){
    const f=fixture({...structuredClone(saved),realWorkflow:true,feed:true,offset:900000,priorAckFailures:2});
    stoppedPriorRun(f);await f.capture();
    if(previousStop)assert.equal((await f.call({type:'WORKFLOW_STOP'})).reason,'user_stopped');
    const controls=()=>f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action);
    const refusals=()=>f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length;
    const refused=await f.call(start);
    assert.equal(refused.status,'app_entry_blocked');assert.equal(refused.reason,'execution_uncertain');
    const panel=await f.call({type:'WORKFLOW_STATUS'});
    const heartbeat=require('../companion/observer-transport.cjs').workflowHealth(vm.runInContext('observerWorkflowStatus()',f.context));
    for(const status of [panel,heartbeat,refused.setupStatus]){
      assert.equal(status.reason,'execution_uncertain');
      assert.equal(status.state,'stopped');assert.equal(status.mode,'manual');assert.equal(status.cycleLimit,3);
      assert.equal(status.remainingCycles,3);assert.equal(status.deadline,null);assert.equal(status.diagnostic,undefined);
      assert.equal(status.stopPending,false);assert.equal(status.recoveryPending,false);
    }
    assert.equal(panel.entryDiagnosticReason,'prior_order_proof_refused');
    assert.equal(heartbeat.entry.reason,'prior_order_proof_refused');
    assert.equal(panel.automatic.state,'disarmed');
    assert.equal(refusals(),2);assert.deepEqual(controls(),previousStop?['stop']:[]);
    assert.equal(f.provider.safety.incidentId,'held-original');
    assert.deepEqual(f.state.appOwnedEntryJournal,original);
    await f.capture();
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'execution_uncertain');
    assert.equal(refusals(),2);
    if(previousStop){
      const stopped=await f.call({type:'WORKFLOW_STOP'});
      assert.equal(stopped.reason,'user_stopped');assert.equal(stopped.diagnostic.sequence,2);
      assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'user_stopped');
      assert.equal(vm.runInContext('observerWorkflowStatus().reason',f.context),'user_stopped');
      assert.deepEqual(controls(),['stop','stop']);
    }else{
      const retry=await f.call(start);
      assert.equal(retry.state,'running');assert.equal(retry.mode,'manual');assert.equal(retry.remainingCycles,3);
      assert.equal(retry.deadline,iso(Date.parse(f.state.observation.window.start)+3*900000));
      assert.equal(refusals(),3);assert.deepEqual(controls(),['start']);
      assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,null);
    }
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original.ledger.attempts);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,original.contexts);
    assert.equal(f.clicks(),0);
  }
});
for(const mode of ['manual','auto'])test('PARITY '+mode+' Stop acknowledges only the verified historical review and keeps its reservation',async()=>{
  const saved=await pastUnknown(T,'YES'),original=structuredClone(saved.initialState.appOwnedEntryJournal);
  const start={type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true};
  for(const [name,offset,feed,patch,acknowledged] of [
    ['historical review',900000,true,{},true],
    ['same market',0,true,{},false],
    ['foreign review',900000,true,{review:{...saved.priorReview,fingerprint:'foreign-review'}},false],
    ['missing review',900000,true,{review:undefined},false],
    ['unproved market',900000,'dom-only',{},false],
    ['submitting',900000,true,{kind:'SUBMITTING'},false]
  ]){
    const pauseOrder={kind:'UNKNOWN',reason:'user_pause',paused:true,review:saved.priorReview};
    const loseAutoBook=mode==='auto'&&name==='unproved market';
    const f=fixture({...saved,feed:loseAutoBook?true:feed,realWorkflow:true,offset,pauseOrder,priorAckFailures:2});
    stoppedPriorRun(f);await f.capture();
    const research=await f.call(start);
    assert.equal(research.state,'running',name);assert.equal(research.purpose,'ratings_only',name);
    Object.assign(pauseOrder,patch);
    // Exercise a lost book at Stop after Auto has admitted its verified start.
    if(loseAutoBook)f.moveTo(fixture({feed,marketAt:T+offset}));
    await f.capture();
    const stopped=await f.call({type:'WORKFLOW_STOP'});
    assert.equal(stopped.stopPending,!acknowledged,name);
    assert.equal(stopped.state,acknowledged?'stopped':'paused',name);
    assert.equal(f.provider.running,false,name);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original.ledger.attempts,name);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,original.contexts,name);
    assert.equal(OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents,original.ledger.attempts[0].reservedCents,name);
    assert.equal(f.clicks(),0,name);
    if(!acknowledged)continue;
    f.offer('NO');await f.capture();
    const started=await f.call(start);
    assert.equal(started.mode,mode);assert.equal(started.state,'running',JSON.stringify(started));
    assert.equal(started.purpose,undefined);assert.equal(started.automatic.state,mode==='auto'?'armed':'disarmed');
    if(mode==='manual'){
      const reviewId=await f.prepare({side:'NO'});
      const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
      assert.equal(result.order.kind,'FILLED');assert.equal(result.order.result.side,'NO');
    }else{
      await vm.runInContext('autoSession.tick()',f.context);
      assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.at(-1).state,'FILLED');
      assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.at(-1).side,'NO');
    }
    assert.equal(f.clicks(),1);assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts[0],original.ledger.attempts[0]);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts[0],original.contexts[0]);
    assert.equal(OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents,original.ledger.attempts[0].reservedCents);
  }
});

test('Manual Stop requires historical review proof before the original PAUSE expiry',async()=>{
  const saved=await pastUnknown(T,'YES'),original=saved.initialState.appOwnedEntryJournal;
  const start={type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true};
  for(const [proofDelay,acknowledged] of [[1999,true],[2000,false]]){
    let stopping=false,delayJournalRead=false,appliedDelay=false;
    const f=fixture({...saved,feed:true,realWorkflow:true,offset:900000,priorAckFailures:2,
      pauseOrder:{kind:'UNKNOWN',reason:'user_pause',paused:true,review:saved.priorReview},
      pauseHook:()=>{if(stopping&&!appliedDelay)delayJournalRead=true;},
      beforeJournalRead:async()=>{
        if(!delayJournalRead)return;
        delayJournalRead=false;appliedDelay=true;f.advance(proofDelay);
      }});
    stoppedPriorRun(f);await f.capture();
    const research=await f.call(start);
    assert.equal(research.state,'running');assert.equal(research.purpose,'ratings_only');
    await f.capture();
    stopping=true;
    const stopped=await f.call({type:'WORKFLOW_STOP'});
    assert.equal(appliedDelay,true,'the clock advanced during the post-PAUSE journal read');
    assert.equal(stopped.stopPending,!acknowledged,`proof after ${proofDelay} ms`);
    assert.equal(stopped.state,acknowledged?'stopped':'paused');
    assert.equal(f.provider.running,false);assert.equal(f.clicks(),0);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original.ledger.attempts);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,original.contexts);
  }
});

test('an explicit Manual Start rechecks a transient later-market receipt hold before ratings-only',async()=>{
  const saved=await pastUnknown(T),f=fixture({...saved,feed:true,realWorkflow:true,offset:900000,priorAckFailures:1});
  stoppedPriorRun(f);await f.capture();
  const started=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true});
  assert.equal(started.state,'running',JSON.stringify(started));assert.equal(started.purpose,undefined);
  assert.equal(started.automatic.state,'disarmed');assert.equal(f.clicks(),0);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,saved.initialState.appOwnedEntryJournal.ledger.attempts);
  assert.equal(OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents,saved.initialState.appOwnedEntryJournal.ledger.attempts[0].reservedCents);
});

test('Manual rollover reads the same open ledger before enabling entry with an earlier receipt still held',async()=>{
  const saved=await pastUnknown(T,'YES');
  const old=saved.initialState.appOwnedEntryJournal,oldMarket=saved.priorMarket;
  const marketAt=Date.parse(oldMarket.end)+1000;
  for(const scenario of ['verified','deferred Auto arm','foreign native review','ledger revision changed','explicit Stop']){
    const pauseOrder={kind:'PAUSED',reason:'user_pause'},mode='manual';
    let f,stopTask,deferredArm,waitForArmStatus=false;
    const armStarted=Promise.withResolvers(),armReady=Promise.withResolvers();
    f=fixture({feed:true,realWorkflow:true,marketAt,pauseOrder,beforeProviderStatus:async()=>{
      if(!waitForArmStatus)return;
      waitForArmStatus=false;armStarted.resolve();await armReady.promise;
    },continueManual(control,provider){
      if(scenario==='foreign native review'){
        assert.equal(control.priorOrderStart,undefined);
        Object.assign(provider,{running:true,purpose:'ratings_only'});
        return provider;
      }
      const proof=control.priorOrderStart,current=f.state.observation;
      assert.equal(proof.incidentId,'held-rollover');assert.equal(proof.observerGeneration,'fixture');
      assert.equal(proof.roundKey,current.roundKey);assert.equal(proof.instrumentId,current.exchangeContractId);
      assert.deepEqual(proof.priorOrderMarkets,[oldMarket]);
      if(scenario==='ledger revision changed')f.state.appOwnedEntryJournal.ledger.revision++;
      if(scenario==='explicit Stop')stopTask=f.call({type:'WORKFLOW_STOP'});
      if(stopTask)return stopTask.then(()=>provider);
      Object.assign(provider,{running:true,purpose:null,safety:{state:'healthy',ready:true,incidentId:null,
        observerGeneration:'fixture',observerInstanceId:'owned-worker'}});
      return {...provider,manualEntryContinuation:control.successor};
    }});
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.analysisSession.anchorStart=oldMarket.start;
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
    assert.equal(started.state,'running',scenario);
    const journal=f.state.appOwnedEntryJournal;
    journal.ledger.createdAt=old.ledger.createdAt;
    journal.ledger.runs[0].openedAt=old.ledger.runs[0].openedAt;
    journal.ledger.attempts=[{...structuredClone(old.ledger.attempts[0]),runId:journal.ledger.runs[0].runId,accountScope:journal.ledger.accountScope}];
    journal.contexts=structuredClone(old.contexts);
    journal.contexts[0].attempt.accountScope=journal.ledger.accountScope;
    assert.equal(OwnOrders.validate(journal.ledger),true);
    if(scenario==='deferred Auto arm'){
      waitForArmStatus=true;
      deferredArm=f.call({type:'AUTO_ARM',limits});
      await Promise.race([armStarted.promise,deferredArm.then(()=>assert.fail('Auto arm never reached its deferred read'))]);
    }
    const savedJournal=structuredClone(journal),current=f.state.observation;
    const hold={state:'paused',ready:false,incidentId:'held-rollover',observerGeneration:'fixture',observerInstanceId:'owned-worker',ratingsOnlyReady:true,
      reasons:['execution_uncertain'],ratingsOnlyMarket:{roundKey:current.roundKey,start:current.window.start,end:current.window.end,
        exchangeContractId:current.exchangeContractId,capturedAt:current.acquisition.capturedAt,boundary:false}};
    const marker={ratingsIncidentId:'held-rollover',observerGeneration:'fixture',observerInstanceId:'owned-worker',
      roundKey:oldMarket.roundKey,windowStart:oldMarket.start,windowEnd:oldMarket.end,anchorStart:oldMarket.start,deadline:started.deadline,limit:5};
    Object.assign(f.provider,{running:false,safety:hold,manualRatingsPause:marker});
    Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review:scenario==='foreign native review'?{...saved.priorReview,fingerprint:'foreign'}:saved.priorReview});
    await f.capture();
    const result=await f.call({type:'WORKFLOW_STATUS'});
    const commands=f.publicRequests.filter(request=>request.url.endsWith('/provider/control')).map(request=>JSON.parse(request.body));
    assert.equal(commands.filter(command=>command.action==='start').length,1,scenario);
    assert.equal(commands.filter(command=>command.action==='continue_manual_ratings').length,1,`${scenario} ${JSON.stringify(result)}`);
    assert.equal(f.publicRequests.some(request=>request.url.endsWith('/safety/prior-order-start')),false,scenario);
    assert.equal(result.deadline,started.deadline,scenario);
    assert.equal(result.remainingCycles,4,scenario);
    if(scenario==='verified'||scenario==='deferred Auto arm'){
      assert.equal(result.state,'running',scenario);
      assert.equal(result.purpose,undefined);
      const read=await f.call({type:'privateTicket',event:'READ'});
      assert.equal(read.executionBook.state,'ready');
      assert.equal(read.executionBook.priorMarketSubmissionHeld,true);
      assert.equal(read.executionBook.activeRun.runId,savedJournal.ledger.runs[0].runId);
      assert.equal(read.executionBook.budget.reservedCents,savedJournal.ledger.attempts[0].reservedCents);
      if(deferredArm){
        armReady.resolve();
        assert.equal((await deferredArm).state,'disarmed');
      }
      f.offer('NO');
      await f.capture();
      assert.equal(f.state.jevRunning,true,scenario);
      assert.equal(f.state.safetyState,'healthy',scenario);
      assert.equal(f.events.some(event=>event.event==='COMMIT'),false,scenario);
      assert.equal(typeof await f.prepare({side:'NO',expectedScore:5}),'string');
    }else if(scenario==='foreign native review'){
      assert.equal(result.state,'running',scenario);
      assert.equal(result.purpose,'ratings_only');
    }else{
      assert.notEqual(result.state,'running',scenario);
      assert.equal(f.provider.running,false,scenario);
      if(scenario==='explicit Stop')assert.notEqual(f.state.appOwnedEntryJournal.ledger.runs[0].closedAt,null);
    }
    assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false,scenario);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,savedJournal.ledger.attempts,scenario);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,savedJournal.contexts,scenario);
    assert.equal(f.clicks(),0,scenario);
  }
});

for(const scenario of ['APPROVED target','late fill','three binding misses','late fill with three binding misses',
  'expired DISPATCHED','expired RESERVED','unexpired DISPATCHED','paused market DISPATCHED'])
test('Manual NO rollover preserves the same run after '+scenario,async()=>{
  const late=scenario.startsWith('late fill'),pauseOrder={kind:'PAUSED',reason:'user_pause'};
  const worker={observerGeneration:'fixture',observerInstanceId:'owned-worker'};
  const target=scenario==='APPROVED target',feed=target?'target':true;
  const f=fixture({feed,marketAt:target?targetStart+60000:T,realWorkflow:true,lostReply:!late,nativeStatus:'ACKNOWLEDGED',pauseOrder,
    continueManual(control,provider){
      if(!control.priorOrderStart)return Object.assign(provider,{running:true,purpose:'ratings_only'});
      delete provider.manualRatingsPause;
      Object.assign(provider,{running:true,purpose:null,safety:{...worker,state:'healthy',ready:true,incidentId:null}});
      return {...provider,manualEntryContinuation:control.successor};
    }});
  Object.assign(f.provider.safety,worker);
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const start=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true});
  assert.equal(start.state,'running');
  f.offer('NO');
  const reviewId=await f.prepare({side:'NO'});
  const reply=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(reply.order.kind,'UNKNOWN');
  const old=f.state.observation,end=Date.parse(old.window.end),status=()=>f.call({type:'WORKFLOW_STATUS'});
  const safety={...worker,state:'paused',ready:false,incidentId:'held',priorExecutionWindowStart:old.window.start,
    reasons:['execution_uncertain'],ratingsOnlyReady:true,ratingsOnlyMarket:ratingsMarket(f)};
  Object.assign(f.provider,{running:false,safety,manualRatingsPause:{...worker,ratingsIncidentId:'held',roundKey:old.roundKey,
    windowStart:old.window.start,windowEnd:old.window.end,anchorStart:old.window.start,deadline:start.deadline,limit:5}});
  assert.equal((await status()).reason,'pending_next_cycle');
  if(late){
    const a=f.state.appOwnedEntryJournal.ledger.attempts[0];
    assert.equal(reply.executionBook.receiptEvidence,'known_reference');
    f.advance(50);
    f.readReceipt({brokerOrderId:a.brokerOrderId,status:'FILLED',side:'NO',quantity:a.quantity,limitCents:a.limitCents,
      filledQuantity:a.quantity,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+50});
    assert.equal((await f.call({type:'privateTicket',event:'READ'})).order.kind,'FILLED');
    f.readReceipt(null);
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'FILLED');
  }
  const {ledger,contexts}=f.state.appOwnedEntryJournal,run=ledger.runs[0];
  if(scenario==='paused market DISPATCHED'){
    ledger.attempts[0].state='DISPATCHED';
    assert.equal(OwnOrders.validate(ledger),true);
  }
  if(scenario.includes('expired')){
    const older=(await pastUnknown(T-900000,'YES')).initialState.appOwnedEntryJournal;
    const row=older.ledger.attempts[0],context=older.contexts[0];
    ledger.createdAt=run.openedAt=older.ledger.createdAt;
    row.runId=run.runId;row.accountScope=context.attempt.accountScope=ledger.accountScope;
    row.state=scenario.endsWith('RESERVED')?'RESERVED':'DISPATCHED';
    if(scenario==='unexpired DISPATCHED')context.attempt.expiresAt=end+26000;
    ledger.attempts.unshift(row);contexts.unshift(context);
    assert.equal(OwnOrders.validate(ledger),true);
  }
  const original=structuredClone(f.state.appOwnedEntryJournal);
  assert.equal(f.controller.status().kind,'UNKNOWN');
  Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review:f.controller.status().review});
  const move=offset=>{
    f.moveTo(fixture({feed,marketAt:end+offset}));
    if(target)targetSuccessor(f,'YES',old.window.start);
    safety.ratingsOnlyMarket=ratingsMarket(f);
  };
  const commands=()=>f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body));
  if(scenario.endsWith('three binding misses')){
    const pauses=f.events.filter(e=>e.event==='PAUSE').length;
    for(const offset of [6000,7500,9000]){
      move(offset);f.state.observationBinding.collectorCommandId++;
      assert.equal((await status()).reason,'pending_next_cycle');
    }
    assert.equal(f.events.filter(e=>e.event==='PAUSE').length,pauses);
  }
  move(22000);
  const resumed=await status();
  if(scenario==='unexpired DISPATCHED'||scenario==='paused market DISPATCHED'){
    assert.equal(resumed.state,'paused');assert.equal(resumed.reason,'pending_next_cycle');
    assert.deepEqual(commands().map(c=>c.action),['start']);
  }else{
    assert.equal(resumed.state,'running');assert.equal(resumed.purpose,undefined);
    assert.equal(resumed.deadline,start.deadline);assert.equal(resumed.remainingCycles,4);
    assert.deepEqual(commands().map(c=>c.action),['start','continue_manual_ratings']);
    assert.deepEqual(commands()[1].priorOrderStart.priorOrderMarkets,[{roundKey:old.roundKey,...old.window}]);
    if(target)assert.equal(commands()[1].priorOrderStart.currentEntryAudit?.schema,'manual-current-entry-audit/v1');
    const read=await f.call({type:'privateTicket',event:'READ'});
    assert.equal(read.executionBook.activeRun.runId,run.runId);
    assert.equal(typeof await f.prepare({side:'YES'}),'string');
    assert.equal(f.controller.status().review.side,'YES');
  }
  assert.deepEqual(f.state.appOwnedEntryJournal,original);
  assert.equal(f.clicks(),1);assert.equal(f.events.filter(e=>e.event==='COMMIT').length,1);
});

test('Auto keeps its countdown when feed recovery interrupts an unsent COMMIT',async()=>{
  for(const stage of ['before_reserve','during_reserve','after_native_click','user_stop']){
    let f,entered,release,releasePause,used=false,clock;
    const reached=new Promise(resolve=>{entered=resolve;});
    const wait=new Promise(resolve=>{release=resolve;});
    const pauseReply=new Promise(resolve=>{releasePause=resolve;});
    const gate=async()=>{if(used)return;used=true;entered();await wait;};
    const early=['before_reserve','user_stop'].includes(stage);
    f=fixture({feed:true,realWorkflow:true,
      ...(stage==='before_reserve'?{beforeNativePause:()=>used?pauseReply:undefined}:{}),
      ...(early?{beforeJournalRead:async()=>{
        if(f&&vm.runInContext('autoSession.status().state',f.context)==='submitting')await gate();
      }}:stage==='during_reserve'?{beforeWrite:async count=>{if(count===3)await gate();}}:{afterMockNativeClick:gate})});
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits,requireStopped:true});
    assert.equal(started.state,'running',stage);
    const original=structuredClone(f.state.appOwnedEntryJournal);
    const tick=vm.runInContext('autoSession.tick()',f.context);
    try{
      clock=setTimeout(()=>entered(),3500);
      await reached;
      assert.equal(used,true,'the relay reached '+stage);
      assert.equal(f.clicks(),stage==='after_native_click'?1:0,stage);
      Object.assign(f.provider.safety,{state:'syncing',ready:false,acquisitionGrace:true});
      await f.capture();
      const current=vm.runInContext('autoSession.status()',f.context);
      assert.equal(current.recoveryPending,early,stage);
      if(early){
        const waiting=await f.call({type:'WORKFLOW_STATUS'});
        assert.equal(waiting.deadline,started.deadline,stage);
        assert.equal(waiting.remainingCycles,5,stage);
        assert.equal(current.progress.submittedOrders,0,stage);
        assert.equal(current.progress.contracts,0,stage);
        assert.equal(current.progress.spentCents,0,stage);
        assert.equal(current.progress.reservedCents,0,stage);
        assert.deepEqual(f.state.appOwnedEntryJournal,original,stage);
        if(stage==='user_stop')await f.call({type:'WORKFLOW_STOP'});
      }
    }finally{clearTimeout(clock);release();await tick;}
    assert.equal(f.events.filter(event=>event.event==='COMMIT').length,stage==='after_native_click'?1:0,stage);
    const issues=f.publicRequests.filter(x=>x.url.endsWith('/safety/issue'));
    assert.equal(issues.length>0,!early,stage);
    if(!early){
      assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,1,stage);
      assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,stage==='during_reserve'?'RESERVED':'UNKNOWN',stage);
      assert.ok(OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents>0,stage);
      continue;
    }
    const old=f.state.observation;
    Object.assign(f.provider.safety,{state:'healthy',ready:true,acquisitionGrace:false});
    if(stage==='before_reserve'){
      try{
        f.moveTo(fixture({feed:true,marketAt:T+500}));
        await f.capture();
        const pending=await vm.runInContext('autoSession.tick()',f.context);
        assert.equal(pending.recoveryPending,true,'fresh data arrived before native Pause confirmation');
        assert.equal(f.clicks(),0);
      }finally{releasePause();}
      await new Promise(setImmediate);
      await f.capture();
      assert.equal((await vm.runInContext('autoSession.tick()',f.context)).state,'armed');
      assert.equal(f.clicks(),1,'fresh first market can submit once after pause acknowledgment');
    }
    f.moveTo(fixture({feed:true,marketAt:Date.parse(old.window.end)+1000,offset:1}));
    await f.capture();
    await vm.runInContext('autoSession.tick()',f.context);
    await f.capture();
    await vm.runInContext('autoSession.tick()',f.context);
    const next=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(f.clicks(),stage==='user_stop'?0:2,stage);
    if(stage==='user_stop'){
      assert.equal(next.automatic.state,'disarmed');
      continue;
    }
    assert.equal(next.state,'running');
    assert.equal(next.automatic.state,'armed');
    assert.equal(next.deadline,started.deadline);
    assert.equal(next.remainingCycles,4);
    assert.equal(next.automatic.progress.submittedOrders,2);
    const ledger=f.state.appOwnedEntryJournal.ledger;
    assert.equal(ledger.runs.length,1);
    assert.equal(ledger.runs[0].runId,original.ledger.runs[0].runId);
    assert.deepEqual(ledger.attempts.map(attempt=>attempt.roundKey),[old.roundKey,f.state.observation.roundKey]);
    assert.ok(ledger.attempts.every(attempt=>attempt.state==='FILLED'));
  }
});

test('Auto Review diagnostic follows one unresolved YES click with stable or later 29/30 quotes',async()=>{
  for(const scenario of ['stable','moved','lost','expired','unrecognized','filled']){
    const f=fixture({feed:true,realWorkflow:true,transportLost:scenario==='lost',diagnosticDelay:scenario==='expired'?2000:0,
      receiptDiagnostic:scenario==='filled'?undefined:scenario==='unrecognized'?'PRIVATE_CANARY':'review_still_visible',
      afterMockNativeClick(){if(scenario==='moved')f.offer('YES',30);}});
    f.offer('YES',23);
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();await f.ready('auto');
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const status=await tick();
    const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
    assert.equal(attempts.length,1);
    assert.equal(attempts[0].side,'YES');
    assert.equal(attempts[0].limitCents,23);
    const {bid,ask}=f.state.observation.pairs.find(pair=>pair.side==='YES');
    assert.deepEqual([bid,ask],scenario==='moved'?[29,30]:[22,23]);
    if(scenario==='filled'){
      assert.equal(status.lastReceipt,'filled_receipt');
      assert.equal(status.receiptDiagnostic,undefined);
      continue;
    }
    assert.equal(attempts[0].state,'UNKNOWN');
    assert.equal(status.reason,'execution_uncertain');
    assert.equal(status.lastReceipt,'awaiting_receipt');
    assert.equal(status.receiptDiagnostic,['stable','moved'].includes(scenario)?'review_still_visible':undefined,scenario);
    assert.equal((await tick()).state,'paused');
    assert.equal((await f.call({type:'AUTO_STATUS'})).receiptDiagnostic,status.receiptDiagnostic);
    assert.equal(f.clicks(),1);
    assert.doesNotMatch(JSON.stringify([f.state.appOwnedEntryJournal,f.publicRequests,status]),/PRIVATE_CANARY/);
    assert.doesNotMatch(JSON.stringify([f.state.appOwnedEntryJournal,f.publicRequests]),/review_still_visible/);
    assert.equal((await f.call({type:'AUTO_DISARM'})).receiptDiagnostic,undefined);
  }
});

for(const side of ['YES','NO'])test('Manual and Auto disclose the same scoped '+side+' post-click diagnostic without releasing the reservation',async()=>{
  for(const [scenario,receiptDiagnostic,expected] of [
    ['quantity','review_quantity_error','review_quantity_error'],
    ['review','review_still_visible','review_still_visible'],
    ['missing reference','receipt_id_unverified','receipt_id_unverified'],
    ['unrecognized','PRIVATE_CANARY',undefined],
    ['wrong document','review_quantity_error',undefined],
    ['expired','review_quantity_error',undefined],
    ['reply lost','review_quantity_error',undefined]
  ])for(const mode of ['manual','auto']){
    const label=mode+' '+scenario;
    const f=fixture({feed:true,realWorkflow:true,receiptDiagnostic,transportLost:scenario==='reply lost',
      diagnosticDelay:scenario==='expired'?2000:0,
      afterMockNativeClick(){if(scenario==='wrong document')f.moveTo(fixture({feed:true}),'another-document');}});
    f.offer(side,23);
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();await f.ready(mode);
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const result=mode==='auto'?await tick()
      :(await f.call({type:'privateTicket',event:'COMMIT',reviewId:await f.prepare({side})})).order;
    const [attempt]=f.state.appOwnedEntryJournal.ledger.attempts;
    assert.equal(attempt.side,side,label);
    assert.equal(attempt.state,'UNKNOWN',label);
    assert.equal(result.receiptDiagnostic,expected,label);
    assert.equal(mode==='auto'?result.lastReceipt:result.reason,mode==='auto'?'awaiting_receipt':'own_submission_unresolved',label);
    if(mode==='auto')await tick();
    const read=await f.call({type:'privateTicket',event:'READ'});
    assert.equal(read.order?.receiptDiagnostic,undefined,label);
    assert.equal((await f.call({type:'OWN_POOL_STATUS'})).budget.reservedCents,attempt.reservedCents,label);
    assert.ok(attempt.reservedCents>0,label);
    assert.equal(f.clicks(),1,label);
    assert.equal(JSON.stringify([f.state.appOwnedEntryJournal,f.publicRequests]).includes(receiptDiagnostic),false,label);
  }
});

test('only the correlated Auto COMMIT from the original market can retain next-cycle authority',async()=>{
  for(const [late,transportLost,forgedNativeHold] of [[false,false,false],[false,true,false],[true,true,false],[false,false,true]]){
    const quarterEnd=Math.floor(T/900000)*900000+900000;
    const executionModule=forgedNativeHold?{...OwnExecution,create:options=>({...OwnExecution.create(options),heldAutoRunForMarket:async()=>null})}:OwnExecution;
    const f=fixture({feed:true,realWorkflow:true,transportLost,forgedNativeHold,executionModule,
      receiptDiagnostic:'review_still_visible',diagnosticDelay:late?quarterEnd-T:0});
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits,requireStopped:true});
    assert.equal(started.state,'running',JSON.stringify(started));
    assert.equal(started.automatic.state,'armed');
    const paused=await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(paused.state,'paused');assert.equal(paused.reason,'execution_uncertain');
    const journal=f.state.appOwnedEntryJournal,attempt=journal.ledger.attempts[0];
    assert.equal(attempt.state,'UNKNOWN');assert.equal(f.clicks(),1);
    const hold=await vm.runInContext('autoSession.ownedRolloverHold()',f.context);
    if(late||forgedNativeHold)assert.equal(hold,null);
    else assert.deepEqual(structuredClone(hold),{attemptId:attempt.attemptId,ledgerId:journal.ledger.ledgerId,runId:attempt.runId,
      roundKey:attempt.roundKey,windowStart:f.state.observation.window.start,windowEnd:f.state.observation.window.end,
      reviewFingerprint:attempt.reviewFingerprint});
    const reports=f.publicRequests.filter(request=>request.url.endsWith('/safety/issue')).map(request=>JSON.parse(request.body));
    assert.deepEqual(reports,[{reason:'execution_uncertain',active:true,roundKey:attempt.roundKey}]);
    await f.call({type:'AUTO_DISARM'});
    assert.equal(vm.runInContext('autoSession.ownedRolloverHold()',f.context),null);
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).automatic.state,'disarmed');
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'UNKNOWN');
    assert.equal(OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents,attempt.reservedCents);
  }
});

test('Auto incident PAUSE cannot create or restore authority and unrelated controls still disarm',async()=>{
  for(const scenario of ['no hold','manual pause','foreign market','other countdown','expired','explicit stop','explicit disarm']){
    const f=fixture({feed:true,realWorkflow:true,transportLost:true,pauseOrder:{kind:'PAUSED',reason:'user_pause'}});
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits,requireStopped:true});
    assert.equal(started.automatic.state,'armed');
    if(scenario!=='no hold'){
      const previous=await vm.runInContext('autoSession.tick()',f.context);
      assert.equal(previous.reason,'execution_uncertain');
      assert.ok(vm.runInContext('autoSession.ownedRolloverHold()',f.context));
    }
    const notification={type:'privateTicket',event:'PAUSE',origin:'execution_incident',expiresAt:T+2000,
      pausedRoundKey:f.state.observation.roundKey,pausedDeadline:started.deadline};
    if(scenario==='explicit stop')await f.call({type:'WORKFLOW_STOP'});
    if(scenario==='explicit disarm')await f.call({type:'AUTO_DISARM'});
    if(scenario==='manual pause')delete notification.origin;
    if(scenario==='foreign market')notification.pausedRoundKey='another-round';
    if(scenario==='other countdown')notification.pausedDeadline=iso(Date.parse(started.deadline)+900000);
    if(scenario==='expired')notification.expiresAt=T;
    await f.call(notification);
    assert.equal(vm.runInContext('autoSession.status().state',f.context),'disarmed',scenario);
    assert.equal(vm.runInContext('autoSession.ownedRolloverHold()',f.context),null,scenario);
    assert.equal(f.clicks(),scenario==='no hold'?0:1,scenario);
  }
});

for(const scenario of ['APPROVED target','APPROVED target delayed ticket','APPROVED target lost ticket','verified successor','panel incident','late market','status unavailable','slow status','reconnect','unproved reconnect','foreign native review','late disarm','late ticket','completion without ID'])
  test('Auto carries the original charged run across a verified successor without a second arm: '+scenario,async()=>{
    let disarmed=false,interrupt=false;
    const reconnect=scenario==='reconnect'||scenario==='unproved reconnect';
    const outage=scenario==='status unavailable'||scenario==='slow status'||reconnect;
    const generation=reconnect?'new-connection':'fixture';
    const pauseOrder={kind:'PAUSED',reason:'user_pause'};
    const completionObserved=scenario==='completion without ID';
    const target=scenario.startsWith('APPROVED target'),feed=target?'target':true;
    const f=fixture({feed,marketAt:target?targetStart+60000:T,realWorkflow:true,transportLost:!completionObserved,completionObserved,pauseOrder,beforeProviderStatus(){
      if(!interrupt)return;
      if(scenario==='slow status')f.advance(3500);
      else throw Error('synthetic provider outage');
    },continueManual:async(control,provider)=>{
      assert.equal(control.autoContinuation,true,scenario);
      if(scenario==='APPROVED target lost ticket')f.broker.ticket={verified:false};
      assert.equal(control.priorOrderStart.priorOrderMarkets[0].roundKey,oldMarket.roundKey,scenario);
      if(scenario==='panel incident'){
        const before=f.events.filter(message=>message.event==='PAUSE').length;
        const reply=await f.call({type:'privateTicket',event:'PAUSE',origin:'execution_incident',
          expiresAt:Date.parse(oldMarket.end)+3000,pausedRoundKey:oldMarket.roundKey,pausedDeadline:started.deadline},
          {id:'fixture',url:'chrome-extension://fixture/popup.html'});
        assert.equal(f.events.filter(message=>message.event==='PAUSE').length,before);
        assert.equal(reply.status.reason,'pending_next_cycle');
      }
      if(scenario==='late disarm'){await f.call({type:'AUTO_DISARM'});disarmed=true;}
      assert.equal(control.priorOrderStart.observerGeneration,generation);
      const safety={state:'healthy',ready:true,incidentId:null,observerGeneration:generation,observerInstanceId:'owned-worker'};
      const resumed={...provider,running:true,purpose:null,safety,autoEntryContinuation:control.successor};
      if(!disarmed)Object.assign(provider,resumed);
      return resumed;
    }});
    const oldMarket={roundKey:f.state.observation.roundKey,...f.state.observation.window};
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits,requireStopped:true});
    assert.equal(started.state,'running',JSON.stringify(started));assert.equal(started.automatic.state,'armed');
    const previous=await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(previous.state,'paused');assert.equal(f.clicks(),1);
    const original=structuredClone(f.state.appOwnedEntryJournal),priorReview=f.controller.status().review;
    Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review:scenario==='foreign native review'?{...priorReview,fingerprint:'foreign'}:priorReview});
    const ticketLag=scenario==='late ticket'||completionObserved;
    if(completionObserved)assert.equal(f.state.appOwnedEntryEnrollment.observations.length,1);
    if(scenario==='panel incident'||scenario==='late market'||ticketLag||outage){
      await new Promise(setImmediate);
      const hold=vm.runInContext('autoSession.ownedRolloverHold()',f.context);
      assert.ok(hold);
      const notification={type:'privateTicket',event:'PAUSE',origin:'execution_incident',expiresAt:T+2000,
        pausedRoundKey:oldMarket.roundKey,pausedDeadline:started.deadline};
      const before=f.events.filter(message=>message.event==='PAUSE').length;
      const epoch=vm.runInContext('ownEpoch',f.context);
      await f.call(notification);
      assert.equal(f.events.filter(message=>message.event==='PAUSE').length,before+1);
      assert.ok(vm.runInContext('ownEpoch',f.context)>epoch);
      assert.equal(vm.runInContext('autoSession.ownedRolloverHold()',f.context),hold);
      f.provider.running=false;
      const waiting=await f.call({type:'WORKFLOW_STATUS'});
      assert.equal(waiting.reason,'pending_next_cycle');
      assert.equal(waiting.recoveryPending,true);
      await f.call(notification,{id:'fixture',url:'chrome-extension://fixture/popup.html'});
      assert.equal(vm.runInContext('autoSession.ownedRolloverHold()',f.context),hold);
      assert.equal(f.events.filter(message=>message.event==='COMMIT').length,1);
      f.provider.manualRatingsPause={ratingsIncidentId:'old-issue',observerGeneration:'fixture',observerInstanceId:'owned-worker',
        roundKey:oldMarket.roundKey,windowStart:oldMarket.start,windowEnd:oldMarket.end,anchorStart:oldMarket.start,deadline:started.deadline,limit:5};
      Object.assign(f.provider.safety,{state:'paused',ready:false,incidentId:'old-issue',reasons:['execution_uncertain']});
      assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'pending_next_cycle');
    }
    if(outage){
      interrupt=true;
      for(let i=0;i<3;i++){
        const gap=await f.call({type:'WORKFLOW_STATUS'});
        assert.equal(gap.state,'paused');
        assert.equal(gap.stopPending,false);
        assert.equal(gap.recoveryPending,true);
        assert.equal(gap.deadline,started.deadline);
        assert.equal(f.clicks(),1);
      }
      interrupt=false;
      assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'pending_next_cycle');
    }
    const delayed=scenario==='late market';
    if(delayed){
      let now=T;
      for(const offset of [120000,268000]){
        const at=Date.parse(oldMarket.end)+offset;
        f.advance(at-now);now=at;
        const waiting=await f.call({type:'WORKFLOW_STATUS'});
        assert.equal(waiting.reason,'pending_next_cycle');
        assert.equal(waiting.remainingCycles,4);
        assert.equal(waiting.deadline,started.deadline);
        assert.equal(f.clicks(),1);
      }
    }
    f.moveTo(fixture({feed,marketAt:Date.parse(oldMarket.end)+(ticketLag?268000:delayed?275000:outage?54000:1000)}),undefined,ticketLag);
    const observation=f.state.observation;
    Object.assign(f.provider,{running:false,manualRatingsPause:{ratingsIncidentId:'old-issue',observerGeneration:'fixture',observerInstanceId:'owned-worker',
      roundKey:oldMarket.roundKey,windowStart:oldMarket.start,windowEnd:oldMarket.end,anchorStart:oldMarket.start,deadline:started.deadline,limit:5},
    safety:{state:'paused',ready:false,incidentId:'old-issue',observerGeneration:'fixture',observerInstanceId:'owned-worker',ratingsOnlyReady:true,
      reasons:['execution_uncertain'],ratingsOnlyMarket:{roundKey:observation.roundKey,start:observation.window.start,end:observation.window.end,
        exchangeContractId:observation.exchangeContractId,capturedAt:observation.acquisition.capturedAt,boundary:false}}});
    if(target){
      if(scenario==='APPROVED target delayed ticket'){
        targetSuccessor(f,'NO',oldMarket.start);
        f.broker.ticket={verified:false};
        await f.capture(generation);
        assert.equal(f.publicRequests.filter(request=>request.url.endsWith('/provider/control')).length,1);
        f.moveTo(fixture({feed,marketAt:Date.parse(oldMarket.end)+5000}));
      }
      targetSuccessor(f,'NO',oldMarket.start);
    }
    if(reconnect){
      vm.runInContext('observerSocket.onclose();connectObserver()',f.context);
      f.provider.safety.observerGeneration=generation;
      f.provider.manualRatingsPause.observerGeneration=generation;
      f.provider.autoPauseOriginGeneration=scenario==='reconnect'?'fixture':'other';
    }
    await f.capture(generation);
    const result=await f.call({type:'WORKFLOW_STATUS'});
    const controls=f.publicRequests.filter(request=>request.url.endsWith('/provider/control')).map(request=>JSON.parse(request.body));
    assert.equal(controls.filter(command=>command.action==='start').length,1);
    const refused=scenario==='foreign native review'||scenario==='unproved reconnect';
    assert.equal(controls.filter(command=>command.action==='continue_manual_ratings').length,refused?0:1,scenario);
    if(target)assert.equal(controls[1].priorOrderStart.currentEntryAudit?.schema,'auto-current-entry-audit/v1');
    if(scenario==='APPROVED target lost ticket'){
      assert.notEqual(result.automatic.state,'armed');
      assert.equal(f.clicks(),1);
      assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original.ledger.attempts);
      return;
    }
    assert.equal(result.deadline,started.deadline,scenario);
    assert.equal(result.remainingCycles,4,scenario);
    assert.equal(result.automatic.progress.spentCents,previous.progress.spentCents,scenario);
    assert.equal(result.automatic.progress.submittedOrders,previous.progress.submittedOrders,scenario);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original.ledger.attempts,scenario);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,original.contexts,scenario);
    assert.equal(f.clicks(),1,scenario);
    if(!refused&&scenario!=='late disarm'){
      assert.equal(result.state,'running');assert.equal(result.automatic.state,'armed');assert.equal(result.mode,'auto');
      if(ticketLag){
        Object.assign(f.state,{jevRunning:true,safetyState:'healthy'});
        const waiting=await vm.runInContext('autoSession.tick()',f.context);
        assert.equal(waiting.reason,'successor_ticket_pending');
        assert.equal(f.clicks(),1);
        f.moveTo(fixture({feed:true,marketAt:Date.parse(oldMarket.end)+275000}));
        f.offer('NO');
        await f.capture(generation);
        await Promise.all([1,2,3].map(()=>vm.runInContext('autoSession.tick()',f.context)));
        await vm.runInContext('autoSession.tick()',f.context);
        const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
        assert.deepEqual(attempts.map(t=>[t.roundKey,t.side]),[[oldMarket.roundKey,'YES'],[observation.roundKey,'NO']]);
        assert.equal(f.clicks(),2);assert.equal(f.events.filter(m=>m.event==='COMMIT').length,2);
        assert.equal(attempts[0].reservedCents,original.ledger.attempts[0].reservedCents);
        if(completionObserved){
          assert.equal(f.state.appOwnedEntryEnrollment.observations.length,2);
          assert.ok(attempts.every(a=>a.state==='UNKNOWN'&&a.brokerOrderId===null));
        }
        return;
      }
      const read=(await vm.runInContext('automaticContext()',f.context)).privateReply;
      assert.equal(read.executionBook.state,'ready');assert.equal(read.executionBook.activeRun.runId,original.ledger.runs[0].runId);
      assert.equal(read.executionBook.budget.reservedCents,original.ledger.attempts[0].reservedCents);
    }else{
      assert.notEqual(result.state,'running',scenario);assert.notEqual(result.automatic.state,'armed',scenario);
    }
  });

for(const archiveFault of [false,true])test('a later-market Manual Start rechecks a recovered public incident after journal persistence (archive fault: '+archiveFault+')',async()=>{
  const marketAt=T+900000,saved=await pastUnknown(T);
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  const supervisor=createSafetySupervisor({now:()=>marketAt,store:{supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}}});
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt,workflowDelay:async()=>{},
    beforeWrite:count=>{
      if(!archiveFault||count!==1)return;
      supervisor.observe({snapshot:{...snapshot,logStatus:'unavailable'},connection});
      f.provider.safety=supervisor.observe({snapshot,connection});
      assert.equal(f.provider.safety.incidentId,recovered.incidentId);assert.equal(f.provider.safety.resumeAvailable,true);
      assert.ok(f.provider.safety.reasons.includes('archive_unavailable'));
    },
    resumeSafety:(id,proof)=>{assert.equal(supervisor.resume(id,proof),true);return supervisor.status();}});
  stoppedPriorRun(f);
  const connection={connected:true,generation:'fixture',instanceId:'original-worker'};
  const snapshot=P.snapshot(f.state.observation,f.state.spot,false,'recording',marketAt);
  assert.equal(supervisor.observe({snapshot,connection}).ready,true);
  const stale=structuredClone(snapshot);stale.observedAt=iso(marketAt-6000);stale.spotContext.observedAt=stale.observedAt;
  for(const quote of Object.values(stale.quoteStatus))quote.observedAt=stale.observedAt;
  assert.equal(supervisor.observe({snapshot:stale,connection:{...connection,connected:false}}).state,'paused');
  f.provider.safety=supervisor.observe({snapshot,connection,executionUncertain:false});
  const recovered=f.provider.safety;
  assert.equal(recovered.resumeAvailable,true);assert.equal(recovered.ratingsOnlyReady,false);assert.equal(recovered.ready,false);
  assert.ok(['transport_disconnected','quotes_stale','btc_stale','event_stale'].every(reason=>recovered.reasons.includes(reason)));
  await f.capture();
  const started=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true});
  if(archiveFault){
    assert.notEqual(started.state,'running');assert.equal(f.provider.running,false);
    assert.equal(supervisor.status().incidentId,recovered.incidentId);assert.equal(supervisor.status().acknowledged,false);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start'),false);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,saved.initialState.appOwnedEntryJournal.ledger.attempts);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,saved.initialState.appOwnedEntryJournal.contexts);
    assert.equal(f.clicks(),0);return;
  }
  assert.equal(started.state,'running',JSON.stringify(started));
  assert.equal(started.automatic.state,'disarmed');assert.equal(started.deadline,iso(Date.parse(snapshot.window.start)+5*900000));
  const starts=f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body)).filter(c=>c.action==='start');
  assert.equal(starts.length,1);assert.equal(starts[0].newSession,true);assert.equal(starts[0].purpose,undefined);
  assert.equal(starts[0].acknowledgedIncidentId,recovered.incidentId);assert.ok(Number.isSafeInteger(starts[0].commandId));
  assert.deepEqual(starts[0].manualPublicFeedResume,P.publicFeedResumeProof(recovered));
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  assert.equal(supervisor.status().ready,true);
  const after=f.state.appOwnedEntryJournal,before=saved.initialState.appOwnedEntryJournal;
  assert.deepEqual(after.ledger.attempts,before.ledger.attempts);assert.deepEqual(after.contexts,before.contexts);
  assert.equal(OwnOrders.summarize(after.ledger).reservedCents,before.ledger.attempts[0].reservedCents);assert.equal(f.clicks(),0);
});
test('Manual Start can recover a missing round only on the same fresh exchange market',async()=>{
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  const marketAt=T+900000,saved=await pastUnknown(T);
  const empty=fixture();
  assert.equal((await empty.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500})).state,'ready');
  for(const fault of ['none','no round','wrong exchange','changed during save','stale during save','archive','execution','auto',
    'Edge missing','Edge stale','Edge replaced','Edge generation','Edge changed on Pause',
    'ready manual','ready auto','ready manual mismatch','ready auto mismatch',
    'conflicting sides','missing quote proof','stale quote proof','unknown source']){
    const supervisor=createSafetySupervisor({now:()=>marketAt,store:{supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}}});
    const connection={connected:true,generation:'fixture',instanceId:'original-worker'};
    const observe=(snapshot,extra={})=>supervisor.observe({snapshot,connection,executionUncertain:false,...extra});
    const initial=fault.startsWith('ready ')?{initialState:journalState(empty)}:saved;
    const f=fixture({...initial,feed:true,realWorkflow:true,marketAt,workflowDelay:async()=>{},
      beforeNativePause:()=>{if(fault==='Edge changed on Pause')f.state.observation=null;},
      beforeWrite:count=>{
        if(count!==1)return;
        if(fault==='changed during save')f.provider.safety=observe(other);
        if(fault==='stale during save')f.provider.safety=observe(stale);
        if(fault==='Edge missing')f.state.observation=null;
        if(fault==='Edge stale'){
          f.state.observation.observedAt=f.state.observation.sourceHealth.lastReadAt=iso(marketAt-6000);
        }
        if(fault==='Edge generation')f.state.observation.acquisition.generation='replacement';
        if(fault==='Edge replaced'){
          const changed=structuredClone(f.state.observation);
          changed.exchangeContractId=other.exchangeContractId;
          for(const pair of changed.pairs)pair.quoteEvidence.instrumentId=other.exchangeContractId;
          f.state.observation=changed;
        }
      },
      resumeSafety:(id,proof)=>{assert.equal(supervisor.resume(id,proof),true);return supervisor.status();}});
    stoppedPriorRun(f);
    const current=structuredClone(P.snapshot(f.state.observation,f.state.spot,false,'recording',marketAt));
    const other=structuredClone(current);
    other.exchangeContractId='33333333-3333-4333-8333-333333333333';
    for(const q of Object.values(other.quoteStatus))q.quoteEvidence.instrumentId=other.exchangeContractId;
    const stale=structuredClone(current);
    stale.observedAt=stale.spotContext.observedAt=iso(marketAt-6000);
    for(const q of Object.values(stale.quoteStatus))q.observedAt=stale.observedAt;
    stale.liveUsable=false;stale.liveMissing=['source freshness'];stale.window.end=iso(marketAt-240000);
    stale.window.start=iso(marketAt-1140000);
    assert.equal(observe(current).ready,true);
    observe(stale,{connection:{...connection,connected:false}});
    const missing=P.snapshot(null,null,false,'recording',marketAt);
    observe(missing);
    if(fault==='archive')observe({...current,logStatus:'unavailable'});
    if(fault==='execution')observe(current,{executionUncertain:true});
    if(fault==='conflicting sides')current.quoteStatus.YES.quoteEvidence.instrumentId=other.exchangeContractId;
    if(fault==='missing quote proof')current.quoteStatus.NO.quoteEvidence=null;
    if(fault==='stale quote proof')current.quoteStatus.YES.quoteEvidence.identityVerifiedAt=iso(marketAt-5000);
    if(fault==='unknown source')current.quoteStatus.NO.quoteEvidence.kind='unknown';
    f.provider.safety=observe(fault==='no round'?missing:fault==='wrong exchange'||fault.endsWith(' mismatch')?other:current);
    const prior=f.provider.safety;
    if(fault==='none'){
      assert.equal(prior.resumeAvailable,true);
      assert.equal(prior.ratingsOnlyReady,false);
      assert.equal(prior.reasons.length,11);
      assert.ok(prior.reasons.includes('round_unverified'));
      const proof=P.publicFeedResumeProof(prior);
      assert.equal(proof.market.roundKey,current.roundKey);
      assert.equal(proof.market.instrumentId,current.exchangeContractId);
      assert.equal(P.matchesPublicFeedResume(prior,{...proof,market:undefined}),false);
      for(const key of Object.keys(proof.market)){
        assert.equal(P.matchesPublicFeedResume(prior,{...proof,market:{...proof.market,[key]:'other'}}),false,key);
      }
      observe(other);
      assert.equal(supervisor.resume(prior.incidentId,proof),false);
      assert.equal(supervisor.status().acknowledged,false);
      f.provider.safety=observe(current);
    }
    await f.capture();
    const started=await f.call({type:'WORKFLOW_START',mode:fault.includes('auto')?'auto':'manual',cycleLimit:5,limits,requireStopped:true});
    const starts=f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body)).filter(c=>c.action==='start');
    if(fault==='none'||fault==='ready manual'||fault==='ready auto'){
      assert.equal(started.state,'running',started.reason);
      assert.equal(started.deadline,iso(Date.parse(current.window.start)+5*900000));
      assert.equal(starts.length,1);assert.equal(starts[0].purpose,undefined);
      assert.deepEqual(fault==='none'?starts[0].manualPublicFeedResume:starts[0].currentMarketResume,P.publicFeedResumeProof(prior));
      assert.equal(supervisor.status().ready,true);
    }else{
      assert.notEqual(started.state,'running',fault);
      assert.equal(starts.length,0,fault);assert.equal(supervisor.status().incidentId,prior.incidentId,fault);
    }
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,initial.initialState.appOwnedEntryJournal.ledger.attempts,fault);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,initial.initialState.appOwnedEntryJournal.contexts,fault);
    assert.equal(f.clicks(),0,fault);assert.equal(vm.runInContext('autoSession.status().state',f.context),fault==='ready auto'?'armed':'disarmed',fault);
  }
});
test('a recovered public incident cannot admit Auto, an unverified market, a mixed hold, or a refused provider Start',async()=>{
  const saved=await pastUnknown(T);
  const safety={state:'paused',ready:false,resumeAvailable:true,ratingsOnlyReady:false,persistence:'durable',
    incidentId:'public-gap',observerGeneration:'fixture',reasons:['transport_disconnected','event_stale']};
  const cases=[
    {name:'auto',mode:'auto'},{name:'same market',marketAt:T},{name:'no fresh exchange proof',feed:'dom-only'},
    {name:'wrong generation',change:{observerGeneration:'other'}},{name:'still stale',change:{resumeAvailable:false}},
    {name:'no incident',change:{incidentId:null}},{name:'unknown reasons',change:{reasons:[]}},
    {name:'memory only',change:{persistence:'memory'}},
    ...['execution_uncertain','archive_unavailable','round_unverified','unknown'].map(reason=>({name:reason,change:{reasons:[...safety.reasons,reason]}})),
    {name:'provider rejects acknowledgement',refused:true}
  ];
  for(const {name,mode='manual',marketAt=T+900000,feed=true,change={},refused=false} of cases){
    const f=fixture({...saved,realWorkflow:true,marketAt,feed,workflowDelay:async()=>{},
      resumeSafety:()=>({...safety,resumeAvailable:false})});
    stoppedPriorRun(f);f.provider.safety={...safety,...change};await f.capture();
    const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
    assert.notEqual(started.state,'running',name);
    const starts=f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start');
    assert.equal(starts.length,refused?1:0,name);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false,name);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,saved.initialState.appOwnedEntryJournal.ledger.attempts,name);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,saved.initialState.appOwnedEntryJournal.contexts,name);
    assert.equal(f.clicks(),0,name);assert.equal(vm.runInContext('autoSession.status().state',f.context),'disarmed',name);
  }
});
test('a deliberate funded Start admits a verified later BTC quarter after a receipt-less prior submission',async()=>{
  const oldAt=Date.parse('2027-01-01T04:59:00Z'),saved=await pastUnknown(oldAt),marketAt=Date.parse('2027-01-01T05:03:00Z');
  const journal=saved.initialState.appOwnedEntryJournal,oldAttempt=structuredClone(journal.ledger.attempts[0]),oldContext=structuredClone(journal.contexts[0]);
  assert.equal(oldContext.receipt,null);
  for(const mode of ['manual','auto'])for(const reviewFees of [2,44]){
    const f=fixture({...saved,feed:true,realWorkflow:true,marketAt,reviewFees});stoppedPriorRun(f);await f.capture();
    if(mode==='auto')vm.runInContext("manualContinuationRun='completed-manual-run'",f.context);
    assert.equal(f.state.observation.acquisition.generation,'fixture');
    assert.equal(vm.runInContext('autoSession.status().state',f.context),'disarmed');
    assert.equal(f.clicks(),0);
    const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
    assert.equal(started.state,'running',JSON.stringify(started));assert.notEqual(started.purpose,'ratings_only');
    assert.equal(started.mode,mode);assert.equal(started.automatic.state,mode==='auto'?'armed':'disarmed');
    assert.equal(started.deadline,iso(Date.parse(f.state.observation.window.start)+5*900000));
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,1);
    if(mode==='manual'){
      const result=await f.prepare({expectReady:false});
      if(reviewFees===2){assert.equal(result.order.kind,'REVIEW_READY');await f.call({type:'privateTicket',event:'COMMIT',reviewId:result.order.review.id});}
      else assert.equal(result.order.reason,'reviewed_edge_not_positive');
    }else{
      assert.equal(started.automatic.limits.minRating,limits.minRating);
      await vm.runInContext('autoSession.tick()',f.context);
    }
    const expectedClicks=reviewFees===2?1:0;
    assert.equal(f.clicks(),expectedClicks);assert.equal(f.events.filter(e=>e.event==='COMMIT').length,expectedClicks);
    const after=f.state.appOwnedEntryJournal;
    assert.equal(after.ledger.attempts.length,1+expectedClicks);
    assert.deepEqual(after.ledger.attempts[0],oldAttempt);assert.deepEqual(after.contexts[0],oldContext);
    const balance=OwnOrders.summarize(after.ledger);
    assert.equal(balance.reservedCents,oldAttempt.reservedCents);
    assert.equal(balance.debitedCents,expectedClicks*(40+reviewFees));
    assert.equal(balance.availableDeclaredCents,500-balance.reservedCents-balance.debitedCents);
  }
});

test('same-quarter, unproved market and unfunded prior exposure cannot produce a new Manual or Auto submission',async()=>{
  const saved=await pastUnknown(T);
  for(const mode of ['manual','auto'])for(const scenario of ['same-quarter','no-book','disconnected','unknown-origin','mismatch-ack','unfunded']){
    const marketAt=scenario==='same-quarter'?T:T+900000;
    const seed=structuredClone(saved);
    if(scenario==='unknown-origin'){
      const journal=seed.initialState.appOwnedEntryJournal;
      journal.ledger.attempts[0].contractFingerprint='historical-opaque-contract';
      journal.contexts[0].attempt.contractFingerprint='historical-opaque-contract';
    }
    const f=fixture({...seed,feed:scenario==='no-book'?'dom-only':true,realWorkflow:true,marketAt,priorAckGeneration:scenario==='mismatch-ack'?'old-generation':'fixture'});stoppedPriorRun(f);
    if(scenario!=='disconnected')await f.capture();
    else{const timer=f.context.setTimeout;f.context.setTimeout=(callback,ms,...args)=>ms===500?setImmediate(()=>{f.advance(5000);callback(...args);}):timer(callback,ms,...args);}
    if(mode==='auto'&&scenario==='no-book'){
      const fetch=f.context.fetch,instanceId=vm.runInContext('observerInstanceId',f.context);
      f.context.fetch=(url,options)=>url.endsWith('/snapshot')
        ?Promise.resolve(new Response(JSON.stringify({observerConnection:{
          connected:true,generation:'fixture',instanceId,disconnectSequence:0,hardDisconnectSequence:0}})))
        :fetch(url,options);
      const waiting=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
      assert.equal(waiting.state,'starting');
      assert.equal(waiting.autoStartPending,true);
      assert.equal(waiting.automatic.state,'disarmed');
      assert.equal(waiting.deadline,iso(Date.parse(f.state.observation.window.start)+5*900000));
      assert.equal(f.provider.running,false);
      await f.call({type:'WORKFLOW_STOP'});
      f.moveTo(fixture({feed:true,marketAt:marketAt+1000}));
      await f.capture();
      const stopped=await f.call({type:'WORKFLOW_STATUS'});
      assert.equal(stopped.state,'stopped');
      assert.equal(stopped.reason,'user_stopped');
      assert.equal(stopped.autoStartPending,undefined);
      assert.equal(stopped.automatic.state,'disarmed');
      assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start'),false);
      assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
      assert.equal(f.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
      assert.deepEqual(f.state.appOwnedEntryJournal,seed.initialState.appOwnedEntryJournal);
    }else if(scenario==='unfunded'){
      // Reuse the actual prior reservation and give the new run only one cent.
      const cap=1,started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits:{...limits,maxSpendCents:cap},requireStopped:true});
      assert.equal(started.state,'running',JSON.stringify(started));
      if(mode==='auto')await vm.runInContext('autoSession.tick()',f.context);
      else{
        const response=await f.prepare({expectReady:false});
        if(response.order.kind==='REVIEW_READY')await f.call({type:'privateTicket',event:'COMMIT',reviewId:response.order.review.id});
      }
    }else{
      const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
      if(scenario==='disconnected'){
        if(mode==='manual')assert.equal(started.state,'stopped');
        else{
          assert.equal(started.status,'observations_not_ready');
          assert.equal(started.reason,'observer_pair_unavailable');
          assert.equal(started.setupStatus.state,'stopped');
          assert.equal(started.setupStatus.automatic.state,'disarmed');
          assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start'),false);
          assert.equal(f.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
        }
      }else{assert.equal(started.state,'running');assert.equal(started.purpose,'ratings_only');assert.equal(started.automatic.state,'disarmed');}
      assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,scenario==='mismatch-ack'?1:0,scenario);
    }
    assert.equal(f.clicks(),0);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,seed.initialState.appOwnedEntryJournal.ledger.attempts);
  }
});


for(const change of ['same','stale','collector','instrument','generation'])test('NO read crossing quote expiry checks only the same fresh contract · '+change,async()=>{
  const saved=await pastUnknown(T,'YES'),marketAt=T+3*900000;
  let reads=0,replacement;
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt,beforeJournalRead(){
    if(reads>0&&--reads===0){
      f.advance(60);
      f.state.observation=replacement;
      if(change==='collector'){
        f.state.collectorReadyCommandId=f.state.collectorCommandId=2;
        f.state.observationBinding={...f.state.observationBinding,collectorCommandId:2};
      }
    }
  }});
  stoppedPriorRun(f);f.offer('NO');await f.capture();
  const start=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits,requireStopped:true});
  assert.equal(start.state,'running');
  const original=f.state.observation,journal=structuredClone(f.state.appOwnedEntryJournal);
  const old=structuredClone(original);
  for(const pair of old.pairs)pair.quoteEvidence.metadataReceivedAt=iso(marketAt-4990);
  f.state.observation=P.sanitizeObservation(old);
  replacement=structuredClone(change==='stale'?old:original);
  if(change==='generation')replacement.acquisition.generation='other';
  if(change==='instrument')for(const pair of replacement.pairs)pair.quoteEvidence.instrumentId='22222222-2222-4222-8222-222222222222';
  const before=f.events.length;
  reads=2;
  const reply=await f.call({type:'privateTicket',event:'READ'});
  assert.equal(reads,0);
  const book=reply.executionBook;
  assert.equal(book.reason,change==='same'?null:'current_market_unverified');
  assert.equal(book.budget.reservedCents,journal.ledger.attempts[0].reservedCents);
  assert.deepEqual(f.state.appOwnedEntryJournal,journal);
  const model=Proposals.build({forecast:f.provider.lastForecast,observation:f.state.observation,spot:f.state.spot,
    running:true,jevRunning:true,privateContext:reply.snapshot,executionBook:book,collectorCommandId:f.state.collectorCommandId,
    tabId:1,orderSizing:f.state.orderSizing,entry:{state:'none',hold:false},threshold:limits.minRating,
    runningCostEstimate:f.provider.runningCostEstimate,settlementFeeCents:0},marketAt+60);
  const no=Proposals.entryDecision(model.sides.NO.find(p=>p.action==='BUY'),limits.minRating,marketAt+60);
  assert.equal(no.blocker===null,change==='same',JSON.stringify(no.reasons));
  assert.equal(f.events.length,before+1);
  assert.equal(f.clicks(),0);
});

for(const mode of ['manual','auto'])test(mode+' waits for pairing without turning historical NO into a new submission',async()=>{
  const saved=await pastUnknown(T),marketAt=T+3*900000;
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt});
  stoppedPriorRun(f);f.offer('NO');await f.capture();
  const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:3,limits,requireStopped:true});
  assert.equal(started.state,'running');
  const read=async()=>mode==='auto'?(await vm.runInContext('automaticContext()',f.context)).privateReply
    :f.call({type:'privateTicket',event:'READ'});
  const initial=await read(),journal=structuredClone(f.state.appOwnedEntryJournal);
  assert.equal(initial.executionBook.state,'ready');
  assert.ok(initial.executionBook.budget.reservedCents>0);
  f.state.collectorReadyCommandId=0;
  const waiting=await read();
  assert.equal(waiting.executionBook.state,'blocked');
  assert.equal(waiting.executionBook.reason,'current_market_unverified');
  assert.equal(waiting.executionBook.currentRound.initialBuyBlockedReason,'current_market_unverified');
  assert.notEqual(waiting.order?.reason,'own_submission_unresolved');
  assert.deepEqual(waiting.executionBook.budget,initial.executionBook.budget);
  f.state.collectorReadyCommandId=1;
  const recovered=await read();
  assert.equal(recovered.executionBook.reason,null);
  assert.deepEqual(recovered.executionBook.budget,initial.executionBook.budget);
  assert.deepEqual(f.state.appOwnedEntryJournal,journal);
  assert.equal(f.clicks(),0);
});

test('SIMPLE a refused Auto start displays Auto and the refusal after a previous Manual Stop',async()=>{
  const f=await manualBuyCycle('NO',1,'unverified','auto');
  const previous=await f.call({type:'WORKFLOW_STOP'});
  assert.equal(previous.reason,'user_stopped');
  stoppedPriorRun(f);
  Object.assign(f.provider.safety,{observerInstanceId:'owned-worker',persistence:'durable',resumeAvailable:false,
    acknowledged:false,firstSeenAt:iso(targetStart-840000),priorExecutionWindowStart:iso(targetStart-900000),
    boundPriorExecution:true,ratingsOnlyMarket:ratingsMarket(f)});
  const result=await f.call({...targetRequest,mode:'auto'});
  assert.equal(result.status,'app_entry_blocked');
  assert.equal(result.setupStatus.mode,'auto');
  assert.equal(result.setupStatus.reason,'execution_uncertain');
  assert.equal(result.setupStatus.entryDiagnosticReason,'ticket_unverified');
  const panel=await f.call({type:'WORKFLOW_STATUS'});
  const heartbeat=vm.runInContext('observerWorkflowStatus()',f.context);
  for(const report of [panel,heartbeat]){
    assert.equal(report.mode,'auto');
    assert.equal(report.reason,'execution_uncertain');
    assert.equal(report.entry.reason,'ticket_unverified');
    assert.equal(report.cycleLimit,3);
    assert.equal(report.stopPending,false);
    assert.equal(report.deadline,null);
  }
  assert.equal(panel.automatic.state,'disarmed');
  assert.equal(f.clicks(),0);
  const explicit=await f.call({type:'WORKFLOW_STOP'});
  assert.equal(explicit.reason,'user_stopped');
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'user_stopped');
});

function targetSuccessor(f,side,start){
  const o=f.state.observation;
  f.broker.binding={tabId:1,documentId:'doc-1',collectorCommandId:1,roundKey:o.roundKey,sourceUrl:o.sourceUrl,
    contractFingerprint:P.contractFingerprint(o),mode:'BUY',side};
  f.broker.ticket={verified:true,stage:'ENTRY'};
  Object.assign(f.provider.safety,{priorExecutionWindowStart:start,persistence:'durable',acknowledged:false,
    firstSeenAt:iso(Date.parse(start)+60000),boundPriorExecution:true,ratingsOnlyMarket:ratingsMarket(f)});
}
async function manualBuyCycle(side,cycles,fault=null,auditMode='manual',{ask=6,reviewFees=2,nativeStatus='FILLED'}={}){
  const at=targetStart+60000,first=at-cycles*900000;
  const saved=cycles?await pastUnknown(first):{};
  if(cycles){
    const {ledger,contexts}=saved.initialState.appOwnedEntryJournal;
    if(!['coverage','mid-window'].includes(fault))ledger.createdAt=Date.parse(saved.priorMarket.start)-1000;
    if(fault==='funds')ledger.declaredCapCents=ledger.attempts[0].reservedCents;
    if(fault==='permit')contexts[0].attempt.expiresAt=at+1000;
  }
  const f=fixture({...saved,marketAt:at,feed:'target',auditMode,reviewFees,nativeStatus,realWorkflow:true,workflowDelay:async()=>{}});
  if(!cycles)await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  stoppedPriorRun(f);
  f.offer(side,ask);
  if(cycles)Object.assign(f.provider.safety,{observerInstanceId:'owned-worker',persistence:'durable',resumeAvailable:false,
    acknowledged:false,firstSeenAt:iso(fault==='coverage'?first-1:first),priorExecutionWindowStart:saved.priorMarket.start,boundPriorExecution:true,ratingsOnlyMarket:ratingsMarket(f)});
  else f.provider.safety={state:'healthy',ready:true,incidentId:null,observerGeneration:'fixture'};
  await f.capture();
  const {snapshot}=await f.call({type:'privateTicket',event:'READ'});
  f.broker.ticket={verified:true,stage:'ENTRY'};
  f.broker.binding={...snapshot.binding,mode:'BUY',side};
  if(fault==='ticket')f.broker.binding.contractFingerprint='wrong-contract';
  if(fault==='stale ticket')f.broker.observedAt=iso(at-5000);
  if(fault==='unverified')f.broker.ticket={verified:false,reason:'current_market_not_verified'};
  if(fault==='unbound')delete f.provider.safety.boundPriorExecution;
  if(fault==='pending')f.broker.entryObservedFor=snapshot.contractFingerprint;
  return f;
}
for(const side of ['YES','NO'])for(const cycles of [0,1,8])test('DEC25 Manual Buy on verified target / '+side+' / '+cycles,async()=>{
  const f=await manualBuyCycle(side,cycles,cycles===1?'mid-window':null),prior=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  const start=await f.call(targetRequest);
  assert.equal(start.state,'running',JSON.stringify(start));
  assert.notEqual(start.purpose,'ratings_only');
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,cycles?1:0);
  const view=await f.call({type:'privateTicket',event:'READ'});
  assert.equal(view.executionBook.currentRound.initialBuyBlockedReason,null);
  assert.equal(view.executionBook.budget.reservedCents,prior[0]?.reservedCents??0);
  assert.ok(await f.prepare({side,expectedScore:10}));
  assert.equal(f.clicks(),0);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,prior);
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).automatic.state,'disarmed');
  await f.call({type:'WORKFLOW_STOP'});
});
for(const side of ['YES','NO'])for(const filled of [false,true]){
  test('SIMPLE fresh Manual Start with full coverage and '+(filled?'prior fill':'no attempts')+' / '+side,async()=>{
    const f=await coveredManualLedger(side,filled);
    const original=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    for(let i=0;i<2;i++){
      const started=await f.call(targetRequest);
      assert.equal(started.state,'running',JSON.stringify({i,started}));
      assert.notEqual(started.purpose,'ratings_only');
      assert.equal(started.automatic.state,'disarmed');
      const view=await f.call({type:'privateTicket',event:'READ'});
      assert.equal(view.executionBook.budget.debitedCents,filled?original[0].quantity*original[0].limitCents+original[0].confirmedFeeCents:0);
      assert.equal(view.executionBook.currentRound.initialBuyBlockedReason,null);
      assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original);
      assert.equal(f.clicks(),0);
      await f.call({type:'WORKFLOW_STOP'});
    }
  });
}

test('SIMPLE a repeated Start cannot clear a current uncertain entry',async()=>{
  const f=await coveredManualLedger('YES',true);
  assert.equal((await f.call(targetRequest)).state,'running');
  const reviewId=await f.prepare({side:'YES',expectedScore:10});
  assert.equal((await f.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,'UNKNOWN');
  await f.call({type:'WORKFLOW_STOP'});
  const before=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  const started=await f.call(targetRequest);
  const reply=await f.call({type:'privateTicket',event:'READ'});
  assert.ok(reply.executionBook.reason==='own_submission_unresolved'
    ||reply.executionBook.currentRound?.initialBuyBlockedReason==='own_submission_unresolved',
    JSON.stringify({started,bookReason:reply.executionBook.reason}));
  assert.equal(reply.order.kind,'UNKNOWN');
  assert.equal(f.clicks(),1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,before);
});

for(const side of ['YES','NO'])for(const filled of [false,true]){
  test('LOSS parity Auto explicitly starts with a clean fully covered new market / '+side+' / '+filled,async()=>{
    const f=await coveredManualLedger(side,filled,'auto');
    const original=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    const start=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:10}});
    let ready=start;
    for(let i=0;i<10&&ready.recoveryPending;i++){await f.capture();ready=await f.call({type:'WORKFLOW_STATUS'});}
    assert.equal(ready.state,'running',JSON.stringify(ready));
    assert.equal(ready.automatic.state,'armed');
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original);
    assert.equal(f.clicks(),0);
  });
}
for(const fault of ['unverified ticket','insufficient funds','incomplete coverage']){
  test('LOSS parity Auto remains disarmed with '+fault,async()=>{
    const f=await coveredManualLedger('NO',true,'auto');
    const {ledger}=f.state.appOwnedEntryJournal;
    if(fault==='unverified ticket')f.broker.ticket={verified:false,reason:'current_market_not_verified'};
    if(fault==='incomplete coverage')ledger.createdAt=targetStart-900000+1;
    if(fault==='insufficient funds')ledger.declaredCapCents=ledger.attempts[0].reservedCents;
    const start=await f.call({...targetRequest,mode:'auto'});
    assert.equal(start.status,'app_entry_blocked');
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).automatic.state,'disarmed');
    assert.equal(f.clicks(),0);
  });
}

test('LOSS predelivery known no-click releases only the unsent Auto reservation',async()=>{
  for(const side of ['YES','NO']){
    const f=await manualBuyCycle(side,0,null,'auto');
    const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,maxLossCents:8,minRating:8}});
    assert.equal(started.automatic.state,'armed');
    vm.runInContext('ownExecution.confirmAutoLossPermit=async()=>false',f.context);
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    await tick();
    const current=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(current.automatic.reason,'loss_budget_unverified',JSON.stringify(current));
    const attempt=f.state.appOwnedEntryJournal.ledger.attempts[0];
    assert.equal(attempt.state,'NO_CLICK');
    assert.equal(attempt.remainingQuantity,0);
    assert.equal(attempt.brokerOrderId,null);
    const book=await f.call({type:'OWN_POOL_STATUS'});
    assert.equal(book.budget.reservedCents,0);
    await tick();await tick();
    assert.equal(f.events.filter(e=>e.event==='COMMIT').length,0);
    assert.equal(f.events.filter(e=>e.event==='PREPARE').length,1);
    assert.equal(f.clicks(),0);
  }
});

test('LOSS receipt-only form completes at the exact verified Auto cap',async()=>{
  for(const side of ['YES','NO'])for(const kind of ['FILLED','PENDING']){
    const f=await manualBuyCycle(side,1,'mid-window','auto',{nativeStatus:kind});
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,maxLossCents:8,minRating:8}});
    assert.equal(started.automatic.state,'armed');
    await tick();
    const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    assert.equal(attempts.at(-1).state,kind);
    assert.equal((await vm.runInContext('automaticContext()',f.context)).lossBudget.exposureCents,8);
    f.broker.ticket={verified:false,reason:'current_market_not_verified',identityReason:'split_action'};
    f.broker.binding={};
    const auto=await tick();
    assert.equal(auto.reason,'loss_limit_reached');
    assert.equal(auto.state,'completed');
    let current=await f.call({type:'WORKFLOW_STATUS'});
    for(let i=0;i<20&&current.stopPending;i++){
      await new Promise(setImmediate);
      current=await f.call({type:'WORKFLOW_STATUS'});
    }
    assert.equal(current.automatic.state,'completed',JSON.stringify(current));
    assert.equal(current.automatic.reason,'loss_limit_reached');
    if(current.stopPending){
      assert.equal(kind,'PENDING');
      assert.equal(current.reason,'stop_unconfirmed');
    }else{
      assert.equal(current.reason,'loss_limit_reached');
      assert.equal(current.state,'completed');
    }
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
    await tick();
    assert.equal(f.clicks(),1);
    assert.equal(f.events.filter(e=>e.event==='COMMIT').length,1);
    assert.equal(f.events.some(e=>['CANCEL','PREPARE_CANCEL'].includes(e.event)),false);
  }
});

test('LOSS worker enforces the reviewed Auto loss boundary through the actual reservation',async()=>{
  for(const side of ['YES','NO'])for(const allowed of [true,false]){
    const f=await manualBuyCycle(side,0,null,'auto',{ask:6,reviewFees:allowed?2:3});
    const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,maxLossCents:8,minRating:8}});
    let current=started;
    for(let i=0;i<10&&current.recoveryPending;i++){await f.capture();current=await f.call({type:'WORKFLOW_STATUS'});}
    assert.equal(current.automatic.state,'armed',JSON.stringify(current));
    const result=await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(f.clicks(),Number(allowed),JSON.stringify(result));
    const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
    assert.equal(attempts.length,Number(allowed));
    if(allowed){
      assert.equal(attempts[0].limitCents+attempts[0].feesCents,8);
      const ended=await vm.runInContext('autoSession.tick()',f.context);
      assert.equal(ended.reason,'loss_limit_reached');
      assert.equal(f.clicks(),1);
    }else assert.equal(result.reason,'loss_limit_reached');
  }
});


for(const nativeStatus of ['PENDING','FILLED'])for(const form of ['regular','receipt only']){
  test('LOSS without forecast stops at the verified cap / '+nativeStatus+' / '+form,async()=>{
    const f=await manualBuyCycle('YES',0,null,'auto',{nativeStatus});
    vm.runInContext('if(workflow.syncEntryAnalysis)workflow.syncEntryAnalysis=()=>{}',f.context);
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,maxLossCents:8,minRating:8}});
    assert.equal(started.automatic.state,'armed');
    const before=await vm.runInContext('automaticContext()',f.context);
    assert.equal(before.lossBudget.exposureCents,0);
    await tick();
    assert.equal(f.clicks(),1);
    const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    assert.equal(attempts[0].state,nativeStatus);
    const reserved=OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents;
    f.provider.lastForecast=null;
    f.provider.estimateValidity={forecastCurrent:false};
    if(form==='receipt only'){
      f.broker.ticket={verified:false,reason:'current_market_not_verified',identityReason:'split_action'};
      f.broker.binding={};
    }
    const missing=await vm.runInContext('automaticContext()',f.context);
    assert.equal(missing.reason,'forecast_unavailable_or_changed');
    assert.equal(missing.lossBudget.exposureCents,8);
    const result=await tick();
    assert.equal(result.reason,'loss_limit_reached');
    assert.equal(result.state,'completed');
    await tick();
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
    assert.equal(OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents,reserved);
    assert.equal(f.events.filter(e=>e.event==='COMMIT').length,1);
    assert.equal(f.events.some(e=>['PREPARE_CANCEL','CANCEL'].includes(e.event)),false);
  });
}
test('LOSS without forecast ignores a stale or mismatched loss proof',async()=>{
  const f=await manualBuyCycle('YES',0,null,'auto');
  vm.runInContext('if(workflow.syncEntryAnalysis)workflow.syncEntryAnalysis=()=>{}',f.context);
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,maxLossCents:8,minRating:8}});
  assert.equal(started.automatic.state,'armed');
  await tick();
  assert.equal(f.clicks(),1);
  f.provider.lastForecast=null;
  const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  vm.runInContext('globalThis.readValidAutoLoss=ownExecution.readAutoLoss',f.context);
  for(const altered of ['checkedAt:Date.now()-5000','revision:proof.revision+1']){
    vm.runInContext('ownExecution.readAutoLoss=async runId=>{const proof=await readValidAutoLoss(runId);return {...proof,'+altered+'};}',f.context);
    const result=await tick();
    assert.equal(result.state,'armed');
    assert.equal(result.reason,'forecast_unavailable_or_changed');
  }
  assert.equal(f.clicks(),1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
});

async function coveredManualLedger(side,filled,mode='manual'){
  const old=fixture({marketAt:targetStart-840000});
  await old.ready();old.offer(side);
  if(filled){
    const reviewId=await old.prepare({side});
    await old.call({type:'privateTicket',event:'COMMIT',reviewId});
  }
  await old.call({type:'WORKFLOW_STOP'});await new Promise(setImmediate);
  const f=await manualBuyCycle(side,1,'mid-window',mode);
  const saved=journalState(old);
  saved.appOwnedEntryJournal.ledger.createdAt=targetStart-901000;
  Object.assign(f.state,saved,{manualRatingsOrderHold:true,safetyState:'paused'});
  return f;
}

test('SIMPLE Manual recheck reports the ticket and promotes a previously filled ledger',async()=>{
  const {f,start,controls,forecast}=await manualRecheck('NO','unverified',await coveredManualLedger('NO',true));
  assert.equal(start.entryDiagnosticReason,'ticket_unverified');
  await f.capture();
  for(let i=0;i<30;i++)await new Promise(setImmediate);
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).entryDiagnosticReason,'ticket_unverified');
  f.broker.ticket={verified:true,stage:'ENTRY'};
  await f.capture();
  for(let i=0;i<30&&!controls.length;i++)await new Promise(setImmediate);
  assert.equal(controls.length,1);
  assert.equal(controls[0].priorOrderStart.roundKey,f.state.observation.roundKey);
  Object.assign(f.provider,{forecastRefreshPending:false,lastForecast:forecast,contextStatus:{status:'ready'},estimateValidity:{forecastCurrent:true}});
  const resumed=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(resumed.state,'running');
  assert.equal(resumed.deadline,start.deadline);
  assert.equal(resumed.entryDiagnosticReason,undefined);
  assert.equal(f.clicks(),0);
});

test('SIMPLE Manual shows the current proof refusal and clears it at Stop or a market boundary',async()=>{
  for(const clear of ['stop','boundary']){
    const {f,start}=await manualRecheck('YES','coverage');
    assert.equal(start.entryDiagnosticReason,'coverage_unverified');
    await f.capture();
    for(let i=0;i<30;i++)await new Promise(setImmediate);
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).entryDiagnosticReason,'coverage_unverified');
    if(clear==='stop')await f.call({type:'WORKFLOW_STOP'});
    else f.advance(Date.parse(f.state.observation.window.end)-Date.parse(f.state.observation.acquisition.capturedAt));
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).entryDiagnosticReason,undefined);
    assert.equal(f.clicks(),0);
  }
});

for(const scenario of ['read timeout','late read','socket reconnect','changed collector','unproved generation','worker changed','changed market','provider stopped','Stop','deadline','clock']){
  test('SIMPLE Manual status recovery / '+scenario,async()=>{
    const {f,start}=await manualRecheck();
    let read='offline';const request=f.context.fetch;
    f.context.fetch=async(url,options)=>{
      if(url.endsWith('/provider/status')){
        if(read==='offline')throw Error('synthetic fetch timeout');
        if(read==='late')f.advance(3000);
      }
      return request(url,options);
    };
    const status=()=>f.call({type:'WORKFLOW_STATUS'});
    const wait=await status();
    assert.equal(wait.state,'paused');assert.equal(wait.recoveryPending,true);
    assert.equal(wait.deadline,start.deadline);
    read=scenario==='late read'?'late':'offline';f.advance(6500);
    const delayed=await status();
    assert.equal(delayed.recoveryPending,true);
    assert.equal(delayed.stopPending,false);
    read='ok';
    if(scenario==='Stop')await f.call({type:'WORKFLOW_STOP'});
    if(scenario==='deadline')f.advance(Date.parse(start.deadline)-Date.parse(f.state.observation.observedAt));
    if(scenario==='clock')f.advance(-12000);
    if(scenario==='provider stopped')Object.assign(f.provider,{running:false,purpose:null});
    if(scenario==='worker changed')f.provider.safety.observerInstanceId='other-instance';
    if(scenario==='unproved generation')f.provider.safety.observerGeneration='unproved';
    if(['read timeout','late read','socket reconnect','changed collector','changed market'].includes(scenario)){
      const at=Date.parse(f.state.observation.observedAt)+6500+(scenario==='late read'?3000:0);
      f.moveTo(fixture({feed:'target',marketAt:at}));
      const socketReconnect=['socket reconnect','changed collector'].includes(scenario);
      if(socketReconnect){
        f.reconnect();
        f.provider.state='waiting_for_current_data';f.provider.lastForecast=null;f.provider.manualRatingsReconnectPending=true;
        f.provider.safety.observerGeneration=null;f.provider.safety.ratingsOnlyReady=false;
        const pending=await status();
        assert.equal(pending.recoveryPending,true,JSON.stringify(pending));
        assert.equal(pending.deadline,start.deadline);
        await f.capture('resumed');
        if(scenario==='changed collector')f.state.spotTabId=4;
        delete f.provider.manualRatingsReconnectPending;
        f.provider.manualRatingsReconnectFromGeneration='fixture';
        f.provider.safety.observerGeneration='resumed';f.provider.safety.ratingsOnlyReady=true;
        f.provider.state='running';
      }else{
        f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);
        if(scenario==='changed market')f.provider.safety.ratingsOnlyMarket.exchangeContractId='unrelated-contract';
        await f.capture();
      }
      if(socketReconnect)f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);
    }
    const current=await status();
    if(['read timeout','late read','socket reconnect'].includes(scenario)){
      assert.equal(current.state,'running',JSON.stringify(current));
      assert.equal(current.recoveryPending,false);
      const generation=scenario==='socket reconnect'?'resumed':'fixture';
      assert.equal(current.ratingsBinding.observerGeneration,generation);
    }else{
      assert.notEqual(current.state,'running',JSON.stringify(current));
      if(['changed market','changed collector'].includes(scenario))assert.equal(current.recoveryPending,true);
    }
    assert.equal(current.deadline,start.deadline);
    assert.equal(current.automatic.state,'disarmed');
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,1);
    assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
    assert.equal(f.clicks(),0);
  });
}

async function manualRecheck(side='YES',fault='unverified',covered=null){
  const f=covered??await manualBuyCycle(side,8,fault);
  if(covered||fault==='mid-window')f.broker.ticket={verified:false};
  const start=await f.call(targetRequest),send=f.context.fetch,controls=[];
  assert.equal(start.purpose,'ratings_only');
  assert.match(start.manualEntryCheckId,/^[0-9a-f-]{36}$/);
  assert.doesNotMatch(JSON.stringify(vm.runInContext('workflow.publicStatus()',f.context)),new RegExp(start.manualEntryCheckId));
  const message={type:'WORKFLOW_RECHECK_BUY',checkId:start.manualEntryCheckId,roundKey:f.state.observation.roundKey};
  const forecast=f.provider.lastForecast;
  f.context.fetch=async(url,options={})=>{
    if(!url.endsWith('/provider/control'))return send(url,options);
    const body=JSON.parse(options.body);
    if(body.action!=='recheck_manual_entry')return send(url,options);
    controls.push(body);
    if(f.onCheck)await f.onCheck();
    if(f.refusal)return new Response(JSON.stringify({...f.provider,promotionRefusal:f.refusal}));
    Object.assign(f.provider,{purpose:null,forecastRefreshPending:true,lastForecast:null,state:'running',
      estimateValidity:{forecastCurrent:false},safety:{state:'healthy',ready:true,incidentId:null,reasons:[],
        observerInstanceId:'owned-worker',observerGeneration:'fixture'}});
    return new Response(JSON.stringify(f.provider));
  };
  return {f,start,message,forecast,controls};
}
for(const side of ['YES','NO']){
  test('APPROVED Manual new paired evidence rechecks once without restarting / '+side,async()=>{
    const {f,start,controls,forecast}=await manualRecheck(side,side==='YES'?'mid-window':'unverified');
    await f.capture();
    assert.equal(controls.length,0);
    f.broker.ticket={verified:true,stage:'ENTRY'};
    await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(controls.length,0);
    await f.capture();
    for(let i=0;i<20&&!controls.length;i++)await new Promise(setImmediate);
    assert.equal(controls.length,1);
    assert.equal(controls[0].deadline,start.deadline);
    assert.equal(controls[0].mode,'manual');
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'paused');
    Object.assign(f.provider,{forecastRefreshPending:false,lastForecast:forecast,contextStatus:{status:'ready'},estimateValidity:{forecastCurrent:true}});
    const resumed=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(resumed.state,'running',JSON.stringify(resumed));
    assert.equal(resumed.deadline,start.deadline);
    assert.equal(resumed.automatic.state,'disarmed');
    await f.capture();
    assert.equal(controls.length,1);
    assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
    assert.ok(await f.prepare({side,expectedScore:10}));
    assert.equal(f.clicks(),0);
    await f.call({type:'WORKFLOW_STOP'});
  });
  for(const cycles of [0,1,8])test('APPROVED Auto independent verified target / '+side+' / '+cycles,async()=>{
    const f=await manualBuyCycle(side,cycles,cycles===1?'mid-window':null,'auto');
    const prior=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts[0]);
    const result=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:9}});
    assert.equal(result.automatic?.state,'armed',JSON.stringify(result));
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,cycles?1:0);
    const triggered=await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(triggered.entryEvaluation.sides[side].score,10);
    await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(f.clicks(),1,JSON.stringify(vm.runInContext('autoSession.status()',f.context)));
    if(cycles)assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts[0],prior);
    for(const event of ['PREPARE','COMMIT']){
      const commands=f.events.filter(e=>e.event===event);
      assert.equal(commands.length,1);
      const book=commands[0].executionBook;
      assert.deepEqual({...book.autoEntry},{mode:'auto',runId:book.activeRun.runId,minRating:9});
    }
    await f.call({type:'WORKFLOW_STOP'});
  });
}
for(const side of ['YES','NO']){
  for(const page of ['sidepanel','popup'])test('EDGE Manual '+page+' positive one cent below minimum / '+side,async()=>{
    const f=await manualBuyCycle(side,1,'mid-window','manual',{ask:45});
    const started=await f.call({...targetRequest,limits:{...targetRequest.limits,minRating:6}});
    assert.equal(started.state,'running');
    const panel=await manualPanel(f,page),key=side.toLowerCase();
    assert.equal(panel.get(key+'ActionStrength').textContent,'5');
    assert.match(panel.get(key+'Candidate').textContent,/Not recommended/);
    const button=panel.get(key+'SelectBUY');
    assert.equal(button.disabled,true,panel.get(key+'ActionReason').textContent);
    assert.match(panel.get(key+'EntryValue').textContent,/Net edge \+1/);
    assert.equal(f.clicks(),0);
    await button.click();
    assert.equal(panel.messages.some(row=>row.message.event==='PREPARE'),false);
    assert.equal(f.clicks(),0);
  });
  for(const [ask,reviewFees,expected] of [[37,2,0],[36,2,1],[36,3,0],[36,1,1],[45,2,0],[46,2,0]])
    test('EDGE armed Auto EV6 / '+side+' ask '+ask+' fee '+reviewFees,async()=>{
      const f=await manualBuyCycle(side,1,'mid-window','auto',{ask,reviewFees});
      const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:6}});
      assert.equal(started.automatic.state,'armed');
      const status=await vm.runInContext('autoSession.tick()',f.context);
      assert.equal(status.entryEvaluation.sides[side].score,ask===36?6:5);
      if(reviewFees===3)assert.equal(status.reason,'strength_below_entry_threshold');
      await vm.runInContext('autoSession.tick()',f.context);
      assert.equal(f.events.filter(e=>e.event==='PREPARE').length,ask===36?1:0);
      assert.equal(f.events.filter(e=>e.event==='COMMIT').length,expected);
      assert.equal(f.clicks(),expected);
      await f.call({type:'WORKFLOW_STOP'});
    });
}
for(const side of ['YES','NO'])for(const reviewFees of [2,3]){
  test('EV35 verified Manual '+side+' enforces EV10 with Review fee '+reviewFees,async()=>{
    const f=await manualBuyCycle(side,1,'mid-window','manual',{ask:11,reviewFees});
    const started=await f.call({...targetRequest,limits:{...targetRequest.limits,minRating:10}});
    assert.equal(started.state,'running');
    assert.equal(started.automatic.state,'disarmed');
    const reviewId=await f.prepare({side,expectedScore:10});
    const receipt=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    if(reviewFees===2){
      assert.equal(receipt.order.kind,'FILLED');
      const attempt=f.state.appOwnedEntryJournal.ledger.attempts.at(-1);
      assert.equal(attempt.side,side);
      assert.equal(attempt.confirmedFeeCents,reviewFees);
    }else{
      assert.equal(receipt.order.reason,'strength_below_entry_threshold');
      assert.equal(receipt.order.noClickConfirmed,true);
    }
    assert.equal(f.clicks(),reviewFees===2?1:0);
    await f.call({type:'WORKFLOW_STOP'});
  });
  test('EV35 verified Auto '+side+' enforces EV10 with Review fee '+reviewFees,async()=>{
    const f=await manualBuyCycle(side,1,'mid-window','auto',{ask:11,reviewFees});
    const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:10}});
    assert.equal(started.automatic.state,'armed');
    const status=await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(status.entryEvaluation.sides[side].score,10);
    assert.equal(f.events.filter(e=>e.event==='PREPARE').length,1);
    const expected=reviewFees===2?1:0;
    if(!expected)assert.equal(status.reason,'strength_below_entry_threshold');
    assert.equal(f.events.filter(e=>e.event==='COMMIT').length,expected);
    assert.equal(f.clicks(),expected);
    await f.call({type:'WORKFLOW_STOP'});
  });
}
for(const side of ['YES','NO'])for(const reviewFees of [2,3])test('LIVE EV armed Auto applies saved levels and actual Review fees / '+side+' / '+reviewFees,async()=>{
  const f=await manualBuyCycle(side,1,'mid-window','auto',{ask:16,reviewFees});
  const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:10}});
  assert.equal(started.automatic.state,'armed');
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  assert.equal((await tick()).entryEvaluation.sides[side].blocker,'strength_below_entry_threshold');
  await saveLiveAutoLevel(f,9);
  await saveLiveAutoLevel(f,10,6);
  assert.equal((await tick()).entryEvaluation.minRating,10);
  assert.equal(f.clicks(),0);
  await saveLiveAutoLevel(f,9,10);
  const evaluated=await tick();
  assert.equal(evaluated.entryEvaluation.minRating,9);
  assert.equal(evaluated.entryEvaluation.sides[side].score,9);
  assert.equal(evaluated.entryEvaluation.selectedSide,side);
  assert.equal(f.events.filter(e=>e.event==='PREPARE').at(-1)?.executionBook.autoEntry.minRating,9);
  assert.equal(f.clicks(),reviewFees===2?1:0);
  if(reviewFees===3)assert.equal(evaluated.reason,'strength_below_entry_threshold');
  await tick();
  assert.equal(f.clicks(),reviewFees===2?1:0);
  const status=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(status.automatic.limits.minRating,9);
  assert.equal(status.deadline,started.deadline);
  assert.equal(status.limits.maxSpendCents,started.limits.maxSpendCents);
  assert.equal(status.automatic.limits.maxLossCents,started.automatic.limits.maxLossCents);
  await f.call({type:'WORKFLOW_STOP'});
});

async function saveLiveAutoLevel(f,autoMinRating,minRating=7){
  const newValue={mode:'auto',limits:{minRating},autoMinRating},oldValue=f.state.workflowPreferences;
  await f.context.chrome.storage.local.set({workflowPreferences:newValue});
  f.changes({workflowPreferences:{oldValue,newValue}});
}
for(const phase of ['Review','routing','reservation','Stop'])test('LIVE EV Auto raises during '+phase,async()=>{
  const f=await manualBuyCycle('YES',1,'mid-window','auto',{ask:11,reviewFees:3});
  const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:9}});
  assert.equal(started.automatic.state,'armed');
  const priorAttempts=f.state.appOwnedEntryJournal.ledger.attempts.length;
  let changed=false,readingLevel=0;
  if(phase==='routing'||phase==='reservation'){
    const storage=f.context.chrome.storage.local,get=storage.get.bind(storage);
    storage.get=async keys=>{
      if(!changed&&keys==='workflowPreferences'&&vm.runInContext('autoSession.status().state',f.context)==='submitting'
        &&++readingLevel===(phase==='routing'?1:2)){
        changed=true;
        await saveLiveAutoLevel(f,10);
      }
      return get(keys);
    };
  }else{
    const tabs=f.context.chrome.tabs,send=tabs.sendMessage.bind(tabs);
    tabs.sendMessage=async(tab,message,...args)=>{
      const result=await send(tab,message,...args);
      if(message.event==='PREPARE'){
        changed=true;
        await saveLiveAutoLevel(f,10);
        if(phase==='Stop')await f.call({type:'WORKFLOW_STOP'});
      }
      return result;
    };
  }
  await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(changed,true);
  assert.equal(f.events.filter(e=>e.event==='PREPARE').length,1);
  assert.equal(f.clicks(),0);
  const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
  assert.equal(attempts.length,priorAttempts+(phase==='reservation'?1:0));
  if(phase==='reservation')assert.equal(attempts.at(-1).state,'NO_CLICK');
  const status=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(status.automatic.state,phase==='Stop'?'disarmed':'armed');
  if(phase==='routing'||phase==='reservation'){
    await saveLiveAutoLevel(f,9);
    await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(f.clicks(),1);
    await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(f.clicks(),1);
  }
  if(phase!=='Stop')await f.call({type:'WORKFLOW_STOP'});
});

async function setManualMinimum(f,minRating){
  const oldValue=f.state.workflowPreferences;
  const newValue={mode:'manual',limits:{minRating},autoMinRating:8};
  await f.context.chrome.storage.local.set({workflowPreferences:newValue});
  f.changes({workflowPreferences:{oldValue,newValue}});
}
for(const side of ['YES','NO'])test('MANUAL MINIMUM worker rejects forged high EV / '+side,async()=>{
  const f=await manualBuyCycle(side,1,'mid-window','manual',{ask:17});
  await setManualMinimum(f,9);
  assert.equal((await f.call(targetRequest)).state,'running');
  const result=await f.prepare({side,expectedScore:8,expectReady:false,override:{strength:10,threshold:1}});
  assert.equal(result.order.kind,'PAUSED');
  assert.equal(result.order.reason,'strength_below_entry_threshold');
  assert.equal(f.events.some(e=>e.event==='PREPARE'),false);
  assert.equal(f.clicks(),0);
  await f.call({type:'WORKFLOW_STOP'});
});
for(const side of ['YES','NO'])for(const change of ['fee','saved level'])test('MANUAL MINIMUM rechecks '+change+' before dispatch / '+side,async()=>{
  const f=await manualBuyCycle(side,1,'mid-window','manual',{ask:16,reviewFees:change==='fee'?3:2});
  await setManualMinimum(f,9);
  const started=await f.call(targetRequest);
  assert.equal(started.state,'running');
  const reviewId=await f.prepare({side,expectedScore:9});
  if(change==='saved level')await setManualMinimum(f,10);
  const previous=f.state.appOwnedEntryJournal.ledger.attempts.length;
  const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(result.order.kind,'PAUSED');
  assert.equal(result.order.reason,'strength_below_entry_threshold');
  assert.equal(result.order.noClickConfirmed,true);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,previous);
  assert.equal(f.clicks(),0);
  await setManualMinimum(f,8);
  await f.call({type:'WORKFLOW_STATUS'});
  const replay=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(replay.order.kind,'PAUSED');
  assert.equal(f.clicks(),0);
  await f.call({type:'WORKFLOW_STOP'});
});

test('MANUAL MINIMUM a raise during reservation preserves verified no-click',async()=>{
  const f=await manualBuyCycle('YES',1,'mid-window','manual',{ask:16});
  await setManualMinimum(f,9);
  assert.equal((await f.call(targetRequest)).state,'running');
  const reviewId=await f.prepare({side:'YES',expectedScore:9});
  const storage=f.context.chrome.storage.local,get=storage.get.bind(storage);
  const before=f.state.appOwnedEntryJournal.ledger.attempts.length;
  storage.get=async keys=>{
    if(Array.isArray(keys)&&keys.includes('workflowPreferences')&&f.state.appOwnedEntryJournal.ledger.attempts.length>before
      &&f.state.workflowPreferences.limits.minRating===9)await setManualMinimum(f,10);
    return get(keys);
  };
  const response=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(response.order.reason,'strength_below_entry_threshold');
  assert.equal(response.order.noClickConfirmed,true);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.at(-1).state,'NO_CLICK');
  assert.equal(f.clicks(),0);
  await f.call({type:'WORKFLOW_STOP'});
});

function withPassiveSync(f){
  const sync=require('../extension/live-sync.js').create({read:()=>f.broker,write:()=>assert.fail('unexpected sync write')});
  const tabs=f.context.chrome.tabs,send=tabs.sendMessage;
  sync.setEnabled(true);
  tabs.sendMessage=async(tab,message,...rest)=>{
    const reply=await send(tab,message,...rest);
    if(message.type!=='privateTicket')return reply;
    sync.setEnabled(true);
    if(message.event==='PAUSE')sync.pause('user_pause');
    if(['PREPARE','COMMIT'].includes(message.event))sync.pause('manual_order_review');
    return {...reply,status:sync.status()};
  };
  return sync;
}
for(const [side,fault] of [['YES','none'],['NO','none'],['YES','Stop'],['YES','disarm'],['YES','socket'],['YES','conflicting form']]){
  test('FORM authenticated source recovery and redraw / '+side+' / '+fault,async()=>{
    const f=await manualBuyCycle(side,1,'mid-window','auto');
    const fetch=f.context.fetch;
    f.context.fetch=async(url,options)=>{
      const response=await fetch(url,options);
      if(!url.endsWith('/safety/prior-order-start')||!response.ok)return response;
      f.provider.safety.observerInstanceId='owned-worker';
      return new Response(JSON.stringify({...await response.json(),observerInstanceId:'owned-worker'}));
    };
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:8}});
    assert.equal(started.automatic.state,'armed');
    const healthy=structuredClone(f.provider.safety);
    const original=structuredClone(f.broker);
    const prior=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    Object.assign(f.provider.safety,{state:'syncing',ready:false,acquisitionGrace:true,
      recoveryDeadline:iso(Date.parse(f.state.observation.observedAt)+4000)});
    await f.capture();
    const waiting=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(waiting.automatic.recoveryPending,true);
    assert.equal(waiting.deadline,started.deadline);

    if(fault==='socket')f.reconnect();
    f.broker.ticket={verified:false,reason:'current_market_not_verified',identityReason:fault==='conflicting form'?'split_target':'split_form'};
    f.broker.binding={};
    f.provider.safety=healthy;
    if(fault==='socket')f.provider.safety.observerGeneration='changed';
    await f.capture(fault==='socket'?'changed':'fixture');
    const blank=await tick();
    assert.equal(f.clicks(),0);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,prior);
    assert.equal(blank.recoveryPending,!['socket','conflicting form'].includes(fault),JSON.stringify(blank));
    if(fault==='Stop')await f.call({type:'WORKFLOW_STOP'});
    if(fault==='disarm')await f.call({type:'AUTO_DISARM'});

    Object.assign(f.broker,original);
    await f.capture(fault==='socket'?'changed':'fixture');
    await f.call({type:'WORKFLOW_STATUS'});
    await f.capture(fault==='socket'?'changed':'fixture');
    const final=await tick();
    assert.equal(f.clicks(),fault==='none'?1:0,JSON.stringify(final));
    assert.equal(f.events.filter(m=>m.event==='COMMIT').length,fault==='none'?1:0);
    if(fault==='none'){
      const after=await f.call({type:'WORKFLOW_STATUS'});
      assert.equal(after.deadline,started.deadline);
      assert.equal(after.automatic.limits.minRating,8);
    }
  });
}

for(const enabled of [false,true])for(const side of ['YES','NO'])for(const state of ['before','FILLED','PENDING'])
test('FORM armed Auto waits without replay / '+side+' / '+state+(enabled?' / Live Sync':''),async()=>{
  const f=await manualBuyCycle(side,1,'mid-window','auto',{nativeStatus:state==='PENDING'?'PENDING':'FILLED'});
  const sync=enabled&&withPassiveSync(f);
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:8}});
  assert.equal(started.automatic.state,'armed');
  const original=structuredClone(f.broker);
  if(state!=='before'){
    await tick();
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.at(-1).state,state);
  }
  if(enabled){
    assert.equal(sync.status().kind,'PAUSED');
    assert.equal(sync.status().reason,state==='before'?'user_pause':'manual_order_review');
  }
  const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  f.broker.ticket={verified:false,reason:'current_market_not_verified',identityReason:'split_form'};
  f.broker.binding={};
  for(let i=0;i<2;i++){
    if((enabled||i)&&state!=='before')f.broker.ticket.identityReason='split_action';
    const inactive=await tick();
    assert.equal(inactive.state,'armed',inactive.reason);
    assert.equal(inactive.entryEvaluation,undefined);
    assert.equal(f.clicks(),state==='before'?0:1);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
  }
  Object.assign(f.broker,original);
  await Promise.all([tick(),tick()]);
  await tick();
  assert.equal(f.clicks(),1);
  assert.equal(f.events.filter(m=>m.event==='COMMIT').length,1);
  assert.equal(f.events.filter(m=>m.event==='PREPARE').length,1);
  const current=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(current.automatic.state,'armed');
  assert.equal(current.deadline,started.deadline);
  assert.equal(current.automatic.limits.minRating,8);
  if(state!=='before')assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
  await f.call({type:'WORKFLOW_STOP'});
});
for(const enabled of [false,true])
for(const fault of ['Stop','disarm','conflict','partial','manual edit','stale','document','generation','session','unverified',
  ...(enabled?['SYNCING','ARMED','unknown reason','bad generation']:[])])
test('FORM missing ticket never grants authority after '+fault+(enabled?' / Live Sync':''),async()=>{
  const f=await manualBuyCycle('YES',1,'mid-window','auto');
  const sync=enabled&&withPassiveSync(f);
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:8}});
  assert.equal(started.automatic.state,'armed');
  const original=structuredClone(f.broker),attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  f.broker.ticket={verified:false,reason:'current_market_not_verified',identityReason:fault==='conflict'?'split_target':'split_form'};
  f.broker.binding=fault==='partial'?{roundKey:'conflict'}:{};
  if(sync&&fault==='unknown reason')sync.pause('unknown_reason');
  if(['manual edit','SYNCING','ARMED','bad generation'].includes(fault)){
    const tabs=f.context.chrome.tabs,send=tabs.sendMessage;
    tabs.sendMessage=async(...args)=>{
      const reply=await send(...args);
      if(args[1].event==='READ'){
        if(fault==='manual edit')reply.status.reason='manual_edit';
        else if(fault==='bad generation')delete reply.status.generation;
        else reply.status.kind=fault;
      }
      return reply;
    };
  }
  await tick();
  if(fault==='Stop')await f.call({type:'WORKFLOW_STOP'});
  if(fault==='disarm')await f.call({type:'AUTO_DISARM'});
  if(fault==='document')original.binding.documentId='changed';
  if(fault==='generation')f.provider.safety.observerGeneration='other';
  if(fault==='session')f.provider.analysisSession.anchorStart=iso(targetStart-900000);
  if(fault==='stale')f.advance(5001);
  if(fault==='unverified')original.ticket={verified:false,reason:'ticket_not_open'};
  Object.assign(f.broker,original);
  await tick();await tick();
  assert.equal(f.clicks(),0);
  assert.equal(f.events.filter(e=>e.event==='PREPARE'||e.event==='COMMIT').length,0);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
});
test('APPROVED Manual check coalesces incoming pairs and Stop wins over a late refusal',async()=>{
  const {f,controls}=await manualRecheck();
  const wait=Promise.withResolvers(),entered=Promise.withResolvers();
  f.broker.ticket={verified:true,stage:'ENTRY'};
  f.refusal='promotion_scope_history';
  f.onCheck=async()=>{entered.resolve();await wait.promise;};
  const prior=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  await f.capture();
  await entered.promise;
  await f.capture();
  assert.equal(controls.length,1);
  const stopping=f.call({type:'WORKFLOW_STOP'});
  wait.resolve();
  await stopping;
  await f.capture();
  const status=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(status.reason,'user_stopped');
  assert.equal(status.automatic.state,'disarmed');
  assert.equal(status.manualEntryCheckId,undefined);
  assert.equal(controls.length,1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,prior);
  assert.equal(f.clicks(),0);
});
for(const side of ['YES','NO'])test('APPROVED armed Auto retains threshold in a new target / '+side,async()=>{
  const f=await manualBuyCycle(side,1,'mid-window','auto',{ask:12});
  const result=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:10}});
  assert.equal(result.automatic.state,'armed');
  const status=await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(status.entryEvaluation.sides[side].score,9);
  assert.equal(status.entryEvaluation.sides[side].blocker,'strength_below_entry_threshold');
  assert.equal(status.entryEvaluation.minRating,10);
  assert.equal(f.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
  assert.equal(f.clicks(),0);
  await f.call({type:'WORKFLOW_STOP'});
});
for(const side of ['YES','NO'])test('DEC25 explicit Manual recheck consumes one request and preserves the countdown / '+side,async()=>{
  const {f,start,message,forecast,controls}=await manualRecheck(side);
  const prior=structuredClone(f.state.appOwnedEntryJournal);
  const denied=await f.call(message);
  assert.equal(denied.reason,'ticket_unverified');
  assert.equal(denied.workflow.purpose,'ratings_only');
  assert.notEqual(denied.workflow.manualEntryCheckId,message.checkId);
  f.broker.ticket={verified:true,stage:'ENTRY'};
  await f.call(targetRequest);await f.call({type:'WORKFLOW_STATUS'});
  assert.equal((await f.call(message)).reason,'private_identity_unverified');
  assert.equal(controls.length,0);assert.deepEqual(f.state.appOwnedEntryJournal,prior);
  const fresh={...message,checkId:denied.workflow.manualEntryCheckId};
  const [checked,duplicate]=await Promise.all([f.call(fresh),f.call(fresh)]);
  assert.equal(checked.reason,null,JSON.stringify(checked));assert.deepEqual(duplicate,checked);
  assert.equal(controls.length,1);
  const control=controls[0];
  assert.equal(control.mode,'manual');assert.equal(control.limit,3);assert.equal(control.deadline,start.deadline);
  assert.equal(control.anchorStart,iso(targetStart));assert.equal(control.priorOrderStart.currentEntryAudit.schema,'manual-current-entry-audit/v1');
  assert.equal(checked.workflow.state,'paused');assert.equal(checked.workflow.recoveryPending,true);
  assert.equal(checked.workflow.manualEntryCheckId,undefined);
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'paused');
  Object.assign(f.provider,{forecastRefreshPending:false,lastForecast:{...forecast,inputAsOf:iso(targetStart)},contextStatus:{status:'ready'},estimateValidity:{forecastCurrent:true}});
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'paused');
  f.provider.lastForecast=forecast;
  const done=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(done.state,'running',JSON.stringify(done));assert.equal(done.purpose,undefined);
  assert.equal(done.deadline,start.deadline);assert.equal(done.remainingCycles,3);assert.deepEqual(done.limits,start.limits);
  assert.equal(done.automatic.state,'disarmed');assert.equal(done.manualEntryCheckId,undefined);
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,prior.ledger.attempts);
  assert.equal(f.clicks(),0);assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
  await f.capture();
  assert.equal(f.state.safetyState,'healthy');
  assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
  assert.ok(await f.prepare({side,expectedScore:10}));assert.equal(f.clicks(),0);
});

test('DEC25 explicit Manual rejects unsolicited messages, busy, stale and incomplete proofs without automatic retries',async()=>{
  for(const [fault,expected] of [['coverage','coverage_unverified'],['funds','spending_limit_reached'],['busy','provider_busy'],
    ['round','current_market_unverified'],['generation','private_identity_unverified'],['replay','private_identity_unverified'],
    ['refusal','promotion_scope_history'],['ticket','ticket_unverified'],['stale','current_market_unverified']]){
    const {f,message,start,controls}=await manualRecheck('NO',['funds','coverage'].includes(fault)?fault:'unverified');
    await assert.rejects(f.call(message,{id:'fixture',url:'chrome-extension://fixture/settings.html'}),/unsupported/);
    const prior=structuredClone(f.state.appOwnedEntryJournal);
    f.broker.ticket={verified:true,stage:'ENTRY'};
    if(fault==='busy')f.provider.requestInFlight=true;
    if(fault==='generation')f.provider.safety.observerGeneration='new';
    if(fault==='round')message.roundKey='stale';
    if(fault==='replay')message.checkId='stale';
    if(fault==='refusal')f.refusal=expected;
    if(fault==='ticket')f.broker.entryObservedFor=f.broker.binding.contractFingerprint;
    if(fault==='stale')f.advance(5000);
    const result=await f.call(message,{id:'fixture',url:'chrome-extension://fixture/popup.html'});
    assert.equal(result.reason,expected,fault);
    assert.equal(result.workflow.purpose,'ratings_only');
    assert.equal(result.workflow.deadline,start.deadline);
    if(fault!=='replay')assert.notEqual(result.workflow.manualEntryCheckId,message.checkId,fault);
    if(fault==='refusal'){
      f.refusal=null;f.advance(2100);await f.call({type:'WORKFLOW_STATUS'});
      assert.equal((await f.call({type:'WORKFLOW_STATUS'})).purpose,'ratings_only');
    }
    assert.equal(controls.length,fault==='refusal'?1:0,fault);
    assert.deepEqual(f.state.appOwnedEntryJournal,prior);assert.equal(f.clicks(),0);
  }
});
test('DEC25 explicit Manual fences changed evidence and Stop across a provider transition',async()=>{
  for(const fault of ['ticket','ledger','side','document','Stop','expired','settings','collector','generation']){
    const {f,message,controls}=await manualRecheck();
    f.broker.ticket={verified:true,stage:'ENTRY'};
    const prior=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    f.onCheck=async()=>{
      const during=await f.call({type:'WORKFLOW_STATUS'});
      assert.equal(during.manualEntryCheckId,undefined);
      if(fault==='ticket')f.broker.ticket={verified:false,reason:'current_market_not_verified'};
      if(fault==='ledger')f.state.appOwnedEntryJournal.ledger.revision++;
      if(fault==='document')f.broker.binding={...f.broker.binding,documentId:'new'};
      if(fault==='side')f.broker.binding={...f.broker.binding,side:'NO'};
      if(fault==='Stop')await f.call({type:'WORKFLOW_STOP'});
      if(fault==='expired')f.advance(5000);
      if(fault==='settings')f.changes({orderSizing:{newValue:{}}});
      if(fault==='collector')f.changes({eventTabId:{newValue:5}});
      if(fault==='generation')f.state.observation.acquisition.generation='replaced';
    };
    const result=await f.call(message).catch(error=>assert.fail(fault+' '+error.message));
    assert.equal(result.reason,'private_identity_unverified',fault);
    assert.notEqual(result.workflow.state,'running',fault);
    assert.equal(controls.length,1,fault);
    assert.equal(f.state.appOwnedEntryJournal.ledger.runs.some(r=>r.closedAt===null),false,fault);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,prior);
    assert.equal(f.clicks(),0);
  }
});
for(const fault of ['lost','invalid JSON','empty','false refusal','mixed success','Stop'])
test('DEC25 explicit Manual stops on uncertain recheck delivery / '+fault,async()=>{
  const {f,message,controls}=await manualRecheck(fault==='lost'?'YES':'NO');
  f.broker.ticket={verified:true,stage:'ENTRY'};
  const prior=structuredClone(f.state.appOwnedEntryJournal),send=f.context.fetch;
  f.context.fetch=async(url,options)=>{
    const response=await send(url,options);
    if(!url.endsWith('/provider/control')||JSON.parse(options.body).action!=='recheck_manual_entry')return response;
    assert.equal(f.provider.purpose,null);assert.equal(f.provider.safety.ready,true);
    if(fault==='empty')return new Response('null');
    if(fault==='invalid JSON')return new Response('{');
    if(fault==='false refusal')return new Response(JSON.stringify({...f.provider,purpose:'ratings_only',promotionRefusal:'promotion_busy'}));
    if(fault==='mixed success')return new Response(JSON.stringify({...f.provider,promotionRefusal:'promotion_busy'}));
    if(fault==='Stop')await f.call({type:'WORKFLOW_STOP'});
    throw Error('synthetic reply lost after provider change');
  };
  const result=await f.call(message);
  assert.equal(f.provider.running,false,'Stop must complete before the worker replies, without polling');
  assert.equal(result.workflow.manualEntryCheckId,undefined);
  assert.equal(result.workflow.stopPending,false);
  assert.equal(result.workflow.diagnostic.providerStop,'off');
  if(fault==='Stop')assert.equal(result.workflow.reason,'user_stopped');
  assert.equal((await f.call(message)).reason,'private_identity_unverified');
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='stop').length,1);
  assert.equal(controls.length,1);assert.deepEqual(f.state.appOwnedEntryJournal,prior);assert.equal(f.clicks(),0);
});

test('DEC25 explicit Manual drains a prior status poll and never repeats a held proof',async()=>{
  const {f,message,controls}=await manualRecheck();
  f.broker.ticket={verified:true,stage:'ENTRY'};
  const send=f.context.fetch;
  let startRead,finishRead;
  const began=new Promise(resolve=>{startRead=resolve;});
  const release=new Promise(resolve=>{finishRead=resolve;});
  f.context.fetch=async(url,options)=>{
    const reply=await send(url,options);
    if(url.endsWith('/provider/status')){startRead();await release;}
    return reply;
  };
  const poll=f.call({type:'WORKFLOW_STATUS'});
  await began;
  const check=f.call(message);
  await new Promise(setImmediate);
  assert.equal(controls.length,0);
  finishRead();
  assert.equal((await poll).manualEntryCheckId,undefined);
  assert.equal((await check).reason,null);
  assert.equal(controls.length,1);
  assert.equal((await f.call(message)).reason,'private_identity_unverified');
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'paused');
  assert.equal(controls.length,1);
});

test('DEC25 explicit Manual remains locked after deadline and cannot arm Auto',async()=>{
  const {f,message,controls}=await manualRecheck();
  f.broker.ticket={verified:true,stage:'ENTRY'};
  assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
  f.advance(3*900000);
  const result=await f.call(message);
  assert.equal(result.reason,'private_identity_unverified');assert.equal(result.workflow.manualEntryCheckId,undefined);
  assert.equal(controls.length,0);
});

for(const mode of ['manual','auto'])test('APPROVED '+mode+' worker and companion agree on the same expired incident without changing past orders',async()=>{
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  for(const [side,cycles] of [['YES',1],['NO',8]]){
    const currentAt=targetStart+60000,priorAt=currentAt-cycles*900000;
    const f=await manualBuyCycle(side,cycles,'mid-window',mode),old=fixture({marketAt:priorAt});
    const journal=f.state.appOwnedEntryJournal.ledger;
    const previous=structuredClone(journal.attempts);
    const connection={connected:true,generation:'fixture',instanceId:'owned-worker'};
    let now=priorAt,store={version:1,activeId:null,incidents:[]};
    const supervisor=createSafetySupervisor({now:()=>now,store:{supported:true,load:()=>store,save:value=>{store=structuredClone(value);}}});
    const snapshot=state=>P.snapshot(state.observation,state.spot,false,'recording',now);
    const original=supervisor.observe({snapshot:snapshot(old.state),connection,executionUncertain:true,
      executionIssueRound:old.state.observation.roundKey});
    now=currentAt;
    const current={snapshot:snapshot(f.state),connection,executionUncertain:null};
    f.provider.safety=supervisor.observe(current);
    assert.equal(f.provider.safety.boundPriorExecution,true);
    const send=f.context.fetch;
    let posts=0;
    f.context.fetch=async(url,options)=>{
      if(!url.endsWith('/safety/prior-order-start'))return send(url,options);
      posts++;
      const body=JSON.parse(options.body);
      assert.equal(body.incidentId,original.incidentId);
      assert.equal(body.currentEntryAudit.schema,mode+'-current-entry-audit/v1');
      assert.equal(supervisor.scopePriorOrderStart(body,f.state.observation,true),true);
      f.provider.safety=supervisor.observe(current);
      return new Response(JSON.stringify(f.provider.safety));
    };
    const run=await f.call({...targetRequest,mode});
    assert.equal(posts,1);
    assert.equal(run.state,'running');
    assert.notEqual(run.purpose,'ratings_only');
    assert.equal(supervisor.status().incidentId,null);
    assert.equal(store.incidents[0].executionRoundKey,old.state.observation.roundKey);
    assert.equal(store.incidents[0].acknowledged,false);
    if(mode==='manual')assert.ok(await f.prepare({side,expectedScore:10}));
    else assert.equal(run.automatic.state,'armed');
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,previous);
    assert.equal(f.clicks(),0);
    await f.call({type:'WORKFLOW_STOP'});
  }
});

for(const mode of ['manual','auto'])test('APPROVED '+mode+' Buy requires a verified ticket, unused market, expired permit, coverage and funds',async()=>{
  for(const fault of ['ticket','unverified','stale ticket','pending','permit','coverage','funds','unbound','late attempt','missing row']){
    const f=await manualBuyCycle('YES',8,['late attempt','missing row'].includes(fault)?'mid-window':fault,mode);
    if(fault==='late attempt'){
      f.state.appOwnedEntryJournal.ledger.createdAt-=1000;
      f.provider.safety.firstSeenAt=iso(f.state.appOwnedEntryJournal.ledger.createdAt+500);
    }
    if(fault==='missing row'){
      const {ledger,contexts}=f.state.appOwnedEntryJournal;
      ledger.attempts[0].contractFingerprint=contexts[0].attempt.contractFingerprint='unattributed-historical';
    }
    const original=structuredClone(f.state.appOwnedEntryJournal);
    const start=await f.call({...targetRequest,mode});
    if(mode==='auto')assert.equal(start.status,'app_entry_blocked',fault);
    assert.ok(start.purpose==='ratings_only'||start.status==='app_entry_blocked',fault+JSON.stringify(start));
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false,fault);
    assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
  }
});

test('DEC25 Manual Buy checks the scope again after the companion reply',async()=>{
  for(const fault of ['Stop','generation','ledger','market','refusal']){
    const f=await manualBuyCycle('NO',8),send=f.context.fetch;
    let posts=0;
    f.context.fetch=async(url,options)=>{
      if(!url.endsWith('/safety/prior-order-start'))return send(url,options);
      posts++;
      if(fault==='refusal')return new Response(JSON.stringify({entryRefusal:'promotion_scope_market'}),{status:409});
      const reply=await send(url,options);
      if(fault==='Stop')await f.call({type:'WORKFLOW_STOP'});
      if(fault==='generation')return new Response(JSON.stringify({...f.provider.safety,observerGeneration:'replaced'}));
      if(fault==='ledger')f.state.appOwnedEntryJournal.ledger.revision++;
      if(fault==='market')f.moveTo(fixture({feed:'target',marketAt:targetStart+960000}));
      return reply;
    };
    const result=await f.call(targetRequest);
    assert.equal(posts,1,fault);
    if(fault==='refusal')assert.equal(result.purpose,'ratings_only');
    else assert.notEqual(result.state,'running',fault);
    assert.equal(f.state.appOwnedEntryJournal.ledger.runs.some(r=>r.closedAt===null),false,fault);
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,1);assert.equal(f.clicks(),0);
    if(['Stop','generation','ledger'].includes(fault)){
      f.broker.ticket={verified:false,reason:'current_market_not_verified'};
      const retry=await f.call(targetRequest);
      assert.notEqual(retry.state,'running',fault);
      assert.equal(posts,1,fault);
      assert.equal(f.state.appOwnedEntryJournal.ledger.runs.some(r=>r.closedAt===null),false,fault);
    }
  }
});

for(const fault of ['unverified','observed','held','side','mode','document','collector','read failure','Stop during read'])
for(const mode of ['manual','auto'])test('APPROVED '+mode+' Buy revalidates the native ticket after authorization / '+fault,async()=>{
  const f=await manualBuyCycle('NO',8,null,mode),send=f.context.fetch,original=structuredClone(f.state.appOwnedEntryJournal);
  let checks=0;
  f.context.fetch=async(url,options)=>{
    const reply=await send(url,options);
    if(!url.endsWith('/safety/prior-order-start'))return reply;
    checks++;
    const b=f.broker;
    if(fault==='unverified')b.ticket={verified:false,reason:'current_market_not_verified'};
    if(fault==='observed')b.entryObservedFor=b.binding.contractFingerprint;
    if(fault==='held')b.position={state:'held',side:'YES',quantity:1};
    if(fault==='side')b.binding={...b.binding,side:'YES'};
    if(fault==='mode')b.binding={...b.binding,mode:'CLOSE'};
    if(fault==='document')b.binding={...b.binding,documentId:'new-document'};
    if(fault==='collector')b.binding={...b.binding,collectorCommandId:2};
    if(fault==='read failure'||fault==='Stop during read'){
      const tabs=f.context.chrome.tabs,route=tabs.sendMessage;
      tabs.sendMessage=async(tab,message,...rest)=>{
        if(message.event==='READ'){
          if(fault==='read failure')throw Error('read failed');
          await f.call({type:'WORKFLOW_STOP'});
        }
        return route(tab,message,...rest);
      };
    }
    return reply;
  };
  const result=await f.call({...targetRequest,mode});
  assert.equal(checks,1);
  assert.notEqual(result.state,'running');
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start'),false);
});

for(const state of ['UNKNOWN','DISPATCHED'])for(const mode of ['manual','auto'])
test('DEC25 Manual Buy clearance cannot be reused by '+mode+' / '+state,async()=>{
  const f=await manualBuyCycle('NO',8);
  f.state.appOwnedEntryJournal.ledger.attempts[0].state=state;
  const first=await f.call(targetRequest);
  assert.equal(first.state,'running');assert.notEqual(first.purpose,'ratings_only');
  await f.call({type:'WORKFLOW_STOP'});
  assert.equal(f.provider.safety.ready,true);
  const prior=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  f.broker.ticket={verified:false,reason:'current_market_not_verified'};
  const retry=await f.call({...targetRequest,mode});
  assert.notEqual(retry.state,'running',JSON.stringify(retry));
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).automatic.state,'disarmed');
  f.broker.ticket={verified:true,stage:'ENTRY'};
  const verified=await f.call({...targetRequest,mode});
  if(mode==='manual'){
    assert.equal(verified.state,'running',JSON.stringify(verified));
    assert.ok(await f.prepare({side:'NO',expectedScore:10}));
  }else assert.equal(verified.automatic.state,'armed',JSON.stringify(verified));
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,prior);
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,1);
  assert.equal(f.clicks(),0);
});

test('PMAI-12 unattributed historical reservations allow only a funded fresh Manual review',async()=>{
  const original=await pastUnknown(T);
  for(const {side,cycles,scenario} of [
    {side:'YES',cycles:2,scenario:'funded'},
    {side:'NO',cycles:3,scenario:'funded'},
    {side:'YES',cycles:2,scenario:'unfunded'},
    {side:'NO',cycles:2,scenario:'in-flight'},
    {side:'YES',cycles:0,scenario:'current'},
    {side:'NO',cycles:2,scenario:'execution-incident'}
  ]){
    const saved=structuredClone(original),journal=saved.initialState.appOwnedEntryJournal;
    const attempt=journal.ledger.attempts[0],context=journal.contexts[0];
    if(scenario!=='current'){
      attempt.contractFingerprint='unattributed-historical';
      context.attempt.contractFingerprint=attempt.contractFingerprint;
    }
    if(scenario==='unfunded')journal.ledger.declaredCapCents=attempt.reservedCents;
    if(scenario==='in-flight'){
      attempt.state='DISPATCHED';
      context.attempt.expiresAt=T+cycles*900000+3000;
    }
    const f=fixture({...saved,feed:true,realWorkflow:true,marketAt:T+cycles*900000});
    stoppedPriorRun(f);
    if(!['execution-incident','current'].includes(scenario))f.provider.safety={state:'healthy',ready:true,incidentId:null,observerGeneration:'fixture'};
    if(side==='NO')f.offer('NO');
    await f.capture();
    if(scenario==='funded'){
      const scoped=await vm.runInContext('chrome.storage.local.get(entryMarketKeys).then(entryMarketProof).then(proof=>ownExecution.readBook(proof.binding,{...proof,mode:"manual"}))',f.context);
      assert.equal(scoped.state,'ready',scoped.reason);
    }
    const start=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true});
    if(scenario==='funded'){
      assert.equal(start.state,'running',JSON.stringify(start));
      assert.notEqual(start.purpose,'ratings_only');
      const before=await f.call({type:'privateTicket',event:'READ'});
      assert.equal(before.executionBook.budget.reservedCents,attempt.reservedCents);
      assert.equal(before.executionBook.historicalAwaitingVerification,1);
      const reviewId=await f.prepare({side});
      assert.equal(f.clicks(),0,'preparing a review must not submit it');
      const reply=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
      assert.equal(reply.order.kind,'FILLED',JSON.stringify(reply));
      assert.equal(f.clicks(),1);
    }else if(scenario==='unfunded'){
      const before=await f.call({type:'privateTicket',event:'READ'});
      assert.equal(before.executionBook.budget.availableDeclaredCents,0);
      const proposal=Proposals.build({forecast:f.provider.lastForecast,observation:f.state.observation,spot:f.state.spot,running:true,jevRunning:true,
        privateContext:before.snapshot,executionBook:before.executionBook,collectorCommandId:1,tabId:1,orderSizing:f.state.orderSizing,
        entry:{state:'none',hold:false},threshold:limits.minRating,runningCostEstimate:f.provider.runningCostEstimate,settlementFeeCents:0},T+cycles*900000).sides[side].find(p=>p.action==='BUY');
      assert.equal(proposal.eligible,false);
      assert.ok(proposal.reasons.includes('declared_cap_exceeded'));
    }else{
      assert.ok(start.state!=='running'||start.purpose==='ratings_only',JSON.stringify(start));
      assert.equal(f.clicks(),0);
    }
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,0,scenario);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts[0],attempt);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts[0],context);
    assert.notEqual(start.automatic?.state,'armed');
  }
});

for(const side of ['YES','NO'])test('Auto waits on a pending native target without consuming the '+side+' opportunity',async()=>{
  const f=fixture({feed:true,realWorkflow:true});
  f.provider.estimateValidity={forecastCurrent:true};
  if(side==='NO')f.offer('NO');
  f.broker.ticket={verified:false,reason:'ticket_target_pending'};
  await f.capture();await f.ready('auto');
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  for(let i=0;i<4;i++){
    const status=await tick();
    assert.equal(status.state,'armed');
    assert.equal(status.entryEvaluation.sides[side].blocker,'ticket_target_pending');
    assert.equal(f.events.filter(e=>e.event==='PREPARE').length,0);
    assert.equal(f.clicks(),0);
  }
  f.broker.ticket={verified:true,stage:'ENTRY'};
  await tick();await tick();
  assert.equal(f.clicks(),1);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.at(-1).side,side);
});

test('past market permission requires deliberate Auto rearm and honors the selected entry rating',async()=>{
  const saved=await pastUnknown(T),f=fixture({...saved,feed:true,realWorkflow:true,marketAt:T+900000});
  const selectedLimits={...limits,minRating:6};
  stoppedPriorRun(f);await f.capture();
  assert.equal((await f.call({type:'AUTO_ARM',limits:selectedLimits})).canArm,false);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  f.offer('YES',37);await f.capture();
  const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits:selectedLimits,requireStopped:true});
  assert.equal(started.state,'running',JSON.stringify(started));
  assert.equal(started.automatic.state,'armed');assert.equal(started.automatic.limits.minRating,6);
  await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(f.clicks(),0,'score 5 must wait at the configured threshold of 6');
  f.offer('YES',36);await f.capture();
  await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(f.clicks(),1);assert.equal(f.events.filter(e=>e.event==='COMMIT').length,1);
  const restored=fixture({...saved,initialState:{...journalState(f),manualRatingsOrderHold:true},feed:true,realWorkflow:true,marketAt:T+900000});
  stoppedPriorRun(restored);await restored.capture();
  assert.equal((await restored.call({type:'WORKFLOW_STATUS'})).state,'stopped');
  assert.equal((await restored.call({type:'AUTO_ARM',limits:selectedLimits})).canArm,false);
  assert.equal(restored.clicks(),0);assert.equal(restored.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  assert.deepEqual(restored.state.appOwnedEntryJournal,f.state.appOwnedEntryJournal);
});
test('known owned reads reconcile after restart while missing current and prior rows preserve original liabilities',async()=>{
  const f=fixture({nativeStatus:'PENDING'});await f.ready();const id=await f.prepare();const initial=await f.call({type:'privateTicket',event:'COMMIT',reviewId:id});assert.equal(initial.order.kind,'PENDING');
  const restart=fixture({initialState:journalState(f)}),original=JSON.stringify(restart.state.appOwnedEntryJournal);
  const absent=await restart.call({type:'privateTicket',event:'READ'});assert.equal(absent.executionBook.currentRound.ownOrders.pendingEntryQuantity,1);
  assert.equal(JSON.stringify(restart.state.appOwnedEntryJournal),original);assert.equal(restart.clicks(),0);
  restart.advance(1);restart.readReceipt({brokerOrderId:'own-broker-1',status:'FILLED',side:'YES',quantity:1,limitCents:f.state.appOwnedEntryJournal.ledger.attempts[0].limitCents,
    filledQuantity:1,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+1});
  const filled=await restart.call({type:'privateTicket',event:'READ'});assert.equal(filled.executionBook.currentRound.ownPosition.state,'held');
  assert.equal(restart.state.appOwnedEntryJournal.ledger.attempts[0].state,'FILLED');assert.equal(restart.clicks(),0);
  const wrong=fixture({initialState:journalState(f)});wrong.advance(1);wrong.readReceipt({brokerOrderId:'own-broker-1',status:'FILLED',side:'YES',quantity:1,
    limitCents:f.state.appOwnedEntryJournal.ledger.attempts[0].limitCents+1,filledQuantity:1,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+1});
  const rejected=await wrong.call({type:'privateTicket',event:'READ'});assert.equal(rejected.executionBook.reason,'own_submission_unresolved');
  assert.equal(wrong.state.appOwnedEntryJournal.ledger.attempts[0].filledQuantity,0);assert.equal(wrong.clicks(),0);
  const next=fixture({initialState:journalState(f),offset:900000});const pending=JSON.stringify(next.state.appOwnedEntryJournal.ledger.attempts[0]);
  const nextRead=await next.call({type:'privateTicket',event:'READ'});assert.equal(nextRead.executionBook.priorOwnedRounds[0].state,'PENDING');
  assert.equal(JSON.stringify(next.state.appOwnedEntryJournal.ledger.attempts[0]),pending);assert.deepEqual(next.events.at(-1).ownReadTargets,[]);
  const started=await next.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits});assert.equal(started.state,'running');
  const nextReview=await next.prepare();await next.call({type:'privateTicket',event:'COMMIT',reviewId:nextReview});assert.equal(next.clicks(),1);
  assert.equal(next.state.appOwnedEntryJournal.ledger.attempts[0].state,'PENDING');assert.equal(next.state.appOwnedEntryJournal.ledger.attempts.length,2);
});
test('durable own uncertainty survives restart, stale public data and an idle native controller without automatic recovery',async()=>{
  const f=fixture({lostReply:true});await f.ready();const id=await f.prepare();await f.call({type:'privateTicket',event:'COMMIT',reviewId:id});
  const restart=fixture({initialState:journalState(f)});restart.state.spot.sourceStatus='stale';
  const context=await vm.runInContext('automaticContext()',restart.context);assert.equal(context.ready,false);assert.equal(context.privateReply.executionBook.reason,'own_submission_unresolved');
  const armed=await vm.runInContext('autoSession.arm('+JSON.stringify(limits)+')',restart.context);assert.equal(armed.reason,'execution_uncertain');
  restart.state.spot.sourceStatus='fresh';await vm.runInContext('autoSession.tick()',restart.context);
  assert.equal(vm.runInContext('autoSession.status().state',restart.context),'paused');assert.equal(restart.clicks(),0);
  for(const mode of ['manual','auto']){const blocked=await restart.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits});assert.equal(blocked.status,'app_entry_blocked');assert.equal(blocked.reason,'execution_uncertain');}
  const clean=fixture();await clean.ready('auto');clean.state.spot.sourceStatus='stale';await vm.runInContext('autoSession.tick()',clean.context);
  assert.equal(clean.clicks(),0);assert.equal(vm.runInContext('autoSession.status().state',clean.context),'armed');
  clean.state.spot.sourceStatus='fresh';await vm.runInContext('autoSession.tick()',clean.context);assert.equal(clean.clicks(),1);
});
test('missing pool Auto Start is a typed preflight rejection without starting the workflow',async()=>{
  for(const mode of ['auto']){const f=fixture();const result=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits});
    assert.equal(result.status,'app_entry_blocked');assert.equal(result.reason,'declared_pool_required');assert.equal(vm.runInContext('workflow.status().state',f.context),'stopped');
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')),false);assert.equal(f.events.some(e=>e.event==='COMMIT'),false);}
});
test('first-use Manual five starts research without enrolling a pool or authorizing app orders',async()=>{
  const f=fixture({realWorkflow:true}),result=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits});
  assert.equal(result.state,'running');assert.equal(result.mode,'manual');assert.equal(result.cycleLimit,5);assert.equal(result.automatic.state,'disarmed');
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,1);
  assert.equal(f.state.appOwnedEntryJournal,undefined);assert.equal(f.state.appOwnedEntryEnrollment,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.events.some(e=>e.event==='PREPARE'||e.event==='COMMIT'),false);assert.equal(f.clicks(),0);
  const view=await f.call({type:'privateTicket',event:'READ'});assert.equal(view.executionBook.reason,'declared_pool_required');assert.equal(view.snapshot.orders.state,'unknown');
  const broken=fixture({realWorkflow:true,initialState:{appOwnedEntryEnrollment:{schema:'app-owned-enrollment/v1',ledgerId:'lost',profileScope:'lost'}}});
  const held=await broken.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits});assert.equal(held.status,'app_entry_blocked');assert.equal(held.reason,'own_ledger_unavailable');
  assert.equal(broken.publicRequests.some(r=>r.url.endsWith('/provider/control')),false);assert.equal(broken.state.appOwnedEntryJournal,undefined);
});
test('public observation is activated before ledger rejection for both modes and countdown choices',async()=>{
  for(const mode of ['manual','auto'])for(const cycleLimit of [5,0]){
    const initialState={enabled:false,appOwnedEntryEnrollment:{schema:'app-owned-enrollment/v1',ledgerId:'missing',profileScope:'missing'}};
    const f=fixture({realWorkflow:true,initialState});
    const send=f.context.chrome.tabs.sendMessage;
    f.context.chrome.tabs.sendMessage=async(tab,message,...args)=>{
      if(message.type==='observerStartupStatus'&&tab===2){
        assert.equal(f.state.enabled,true);
        f.state.collectorReadyCommandId=f.state.collectorCommandId;
        f.state.observationBinding={eventTabId:1,collectorCommandId:f.state.collectorCommandId,
          sourceUrl:f.state.observation.sourceUrl,roundKey:f.state.observation.roundKey};
      }
      return send(tab,message,...args);
    };
    const result=await f.call({type:'WORKFLOW_START',mode,cycleLimit,limits:{...limits,roundLimit:cycleLimit},requireStopped:true});
    assert.equal(f.state.enabled,true);assert.ok(f.state.collectorCommandId>1);
    assert.equal(result.status,'app_entry_blocked');assert.equal(result.reason,'own_ledger_unavailable');
    assert.equal(result.observations,'active');assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/collector')).length,1);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')),false);
    assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
  }
});
test('a late ledger read cannot resume a timed-out Manual Start',async()=>{
  let resume,expire;
  const f=fixture({realWorkflow:true,beforeJournalRead:()=>new Promise(resolve=>{resume=resolve;})});
  f.context.setTimeout=(callback,ms)=>{if(ms===5000){expire=callback;return 0;}return setTimeout(callback,ms);};
  const starting=f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits});
  for(let n=0;n<20&&!resume;n++)await new Promise(setImmediate);
  assert.equal(typeof resume,'function');assert.equal(typeof expire,'function');expire();
  const result=await starting;assert.equal(result.reason,'own_ledger_unavailable');assert.equal(result.observations,'active');
  resume();await new Promise(setImmediate);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')),false);assert.equal(f.writes.length,0);
});
for(const next of ['none','stop','new_start'])test('R1 delayed beginRun save loses only its expired admission, successor='+next,async()=>{
  let release,expire;
  const f=fixture({realWorkflow:true,beforeWrite:count=>count===2?new Promise(resolve=>{release=resolve;}):null});
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  f.context.setTimeout=(callback,ms)=>{if(ms===5000){expire=callback;return 0;}return setTimeout(callback,ms);};
  const start={type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits};
  const first=f.call(start);
  for(let n=0;n<30&&!release;n++)await new Promise(setImmediate);
  assert.equal(typeof release,'function');expire();assert.equal((await first).reason,'own_ledger_unavailable');
  const later=next==='new_start'?f.call(start):next==='stop'?f.call({type:'WORKFLOW_STOP'}):null;
  await new Promise(setImmediate);release();if(later)await later;
  const book=await f.call({type:'OWN_POOL_STATUS'}),runs=f.state.appOwnedEntryJournal.ledger.runs;
  assert.notEqual(runs[0].closedAt,null);assert.equal(runs.length,next==='new_start'?2:1);
  assert.equal(book.activeRun?.runId??null,next==='new_start'?runs[1].runId:null);
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,next==='new_start'?1:0);
  assert.equal(f.clicks(),0);assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,[]);
});
test('R1 discarding a failed startup preserves previous orders, fees and a newer active run',async()=>{
  const f=fixture({nativeStatus:'PENDING'});await f.ready();const reviewId=await f.prepare();
  await f.call({type:'privateTicket',event:'COMMIT',reviewId});await f.call({type:'WORKFLOW_STOP'});
  await f.call({type:'OWN_POOL_STATUS'});
  const prior=journalState(f),previous=structuredClone(prior.appOwnedEntryJournal.ledger.attempts);
  assert.equal(previous[0].state,'PENDING');
  const next=fixture({initialState:prior,offset:900000});
  await next.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits});
  const oldRunId=previous[0].runId,before=await next.call({type:'OWN_POOL_STATUS'});
  assert.ok(before.activeRun);assert.notEqual(before.activeRun.runId,oldRunId);
  next.context.oldRunId=oldRunId;
  await vm.runInContext('ownExecution.discardProvisionalRun(oldRunId)',next.context);
  const after=await next.call({type:'OWN_POOL_STATUS'});
  assert.deepEqual(after,before);assert.deepEqual(next.state.appOwnedEntryJournal.ledger.attempts,previous);assert.equal(next.clicks(),0);
});

test('actual public publication and export discard private journal, order and declared-budget canaries',async()=>{
  const f=fixture();await f.ready();const id=await f.prepare();await f.call({type:'privateTicket',event:'COMMIT',reviewId:id});
  const marker='PRIVATE-POOL-CANARY',injected={...f.state.observation,privateJournal:f.state.appOwnedEntryJournal,brokerOrderId:'own-broker-1',workingBudget:marker};
  const result=await f.call({type:'observation',collectorCommandId:1,observation:injected},{id:'fixture',frameId:0,tab:{id:1,url:f.state.observation.sourceUrl}});
  assert.equal(result.status,'received');const sent=f.publicRequests.filter(r=>r.url.endsWith('/records')).map(r=>JSON.parse(r.body));assert.equal(sent.length,2);
  const exported=require('../extension/export-data.js').fallback(f.state.history,f.state.observation,iso(T));
  const history=require('../companion/market-context.cjs').createHistory();for(const r of sent)history.ingest(r);
  const packet=history.packet(f.state.observation,f.state.spot,T,{});
  for(const value of [sent,exported,packet])assert.doesNotMatch(JSON.stringify(value),/PRIVATE-POOL-CANARY|own-broker-1|appOwnedEntryJournal|declaredCapCents|accountScope|reviewFingerprint/);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].brokerOrderId,'own-broker-1');
});
test('journal IO cannot delay native PAUSE/OFF or strict workflow Stop acknowledgement and publication',async()=>{
  for(const boundary of ['read','write','post-dispatch'])for(const event of ['PAUSE','OFF','WORKFLOW_STOP']){
    let release,entered=false,enabled=boundary==='read',pending=null,f;
    const gate=new Promise(resolve=>{release=resolve;});
    const block=async()=>{if(enabled){entered=true;await gate;}};
    f=fixture({realWorkflow:true,beforeJournalRead:block,beforeWrite:boundary==='write'?async()=>{entered=true;await gate;}:null,
      pauseHook:boundary==='post-dispatch'?()=>{if(!enabled){enabled=true;pending=f.call({type:'OWN_POOL_STATUS'});}}:null});
    if(boundary!=='post-dispatch')pending=boundary==='write'
      ?f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500}):f.call({type:'OWN_POOL_STATUS'});
    try{
      for(let n=0;boundary!=='post-dispatch'&&!entered&&n<50;n++)await new Promise(resolve=>setImmediate(resolve));
      if(boundary!=='post-dispatch')assert.equal(entered,true,'actual Store IO reached '+boundary);
      const stopping=f.call(event==='WORKFLOW_STOP'?{type:event}:{type:'privateTicket',event});
      const result=await Promise.race([stopping,new Promise(resolve=>setTimeout(()=>resolve(null),100))]);
      assert.notEqual(result,null,event+' must acknowledge with '+boundary+' journal IO still held');assert.equal(entered,true);
      if(event==='WORKFLOW_STOP'){assert.equal(result.state,'stopped');assert.equal(result.reason,'user_stopped');assert.equal(result.stopPending,false);}
      else {assert.equal(result.status.reason,'user_pause');assert.equal(result.status.kind,'OFF');}
      assert.equal(vm.runInContext('[...privateRequests].some(r=>r.event==="PAUSE"||r.event==="OFF")',f.context),false,'control read barrier removed');
      assert.equal(f.events.some(e=>e.event==='CANCEL'||e.event==='COMMIT'),false);assert.equal(f.clicks(),0);
      const nativeCount=f.events.length;release();await pending;await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.events.length,nativeCount,'late journal completion cannot dispatch native work');assert.equal(f.clicks(),0);
      assert.notEqual(vm.runInContext('workflow.status().state',f.context),'running');
    }finally{release();if(pending)await pending;}
  }
});
test('journal-independent Stop still rejects an UNKNOWN native pause receipt',async()=>{
  let release,entered=false;const gate=new Promise(resolve=>{release=resolve;});
  const f=fixture({realWorkflow:true,pauseUnknown:true,beforeJournalRead:async()=>{entered=true;await gate;}});
  const pending=f.call({type:'OWN_POOL_STATUS'});try{
    for(let n=0;!entered&&n<50;n++)await new Promise(resolve=>setImmediate(resolve));assert.equal(entered,true);
    const result=await Promise.race([f.call({type:'WORKFLOW_STOP'}),new Promise(resolve=>setTimeout(()=>resolve(null),100))]);
    assert.notEqual(result,null);assert.equal(result.state,'paused');assert.equal(result.reason,'stop_unconfirmed');assert.equal(result.stopPending,true);
    assert.equal(f.provider.running,false);assert.equal(f.events.some(e=>e.event==='COMMIT'||e.event==='CANCEL'),false);
  }finally{release();await pending;}
});
test('a changed native BUY review proves no click only for the original dispatched permit',async()=>{
  const proof=(key,value)=>response=>({...response,preClickRefusal:{...response.preClickRefusal,[key]:value(response.preClickRefusal[key])}});
  for(const [mode,refusalTransform] of [
    ['matched',response=>response],['missing',response=>({...response,preClickRefusal:undefined})],
    ['wrong attempt',proof('attemptId',()=> 'other-attempt')],
    ['wrong command',proof('generation',n=>n+1)],
    ['wrong request',proof('submitRequestId',()=> 'other-request')],
    ['wrong review',proof('reviewId',()=> 'other-review')],
    ['late proof',proof('observedAt',n=>n+5000)],['early proof',proof('observedAt',n=>n-1)],
    ['wrong document',response=>({...response,snapshot:{...response.snapshot,binding:{...response.snapshot.binding,documentId:'other-doc'}}})]
  ]){
    const f=fixture({reviewChange:{expiration:'Changed synthetic cutoff'},refusalTransform});await f.ready();
    const reviewId=await f.prepare();
    const reply=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(f.clicks(),0,mode);
    assert.equal(f.events.filter(event=>event.event==='COMMIT').length,1,mode);
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,mode==='matched'?'NO_CLICK':'UNKNOWN',mode);
    assert.equal(reply.order.kind,mode==='matched'?'PAUSED':'UNKNOWN',mode);
    assert.equal(reply.order.reason,mode==='matched'?'review_changed':'own_submission_unresolved',mode);
    assert.equal(reply.order.noClickConfirmed,mode==='matched'?true:undefined,mode);
    assert.equal(Object.hasOwn(reply,'preClickRefusal'),false,mode);
    const passive=await f.call({type:'privateTicket',event:'READ'});
    assert.equal(Object.hasOwn(passive,'preClickRefusal'),false,mode);
    assert.equal(f.events.filter(event=>event.event==='COMMIT').length,1,mode);
  }
});

test('actual native opening fees enforce the same positive reviewed trading value for Manual and Auto initial BUY',async()=>{
  const A=require('../extension/auto-policy.js');
  for(const [reviewFees,expectedNet]of [[2,42],[44,0],[45,-1]])for(const mode of ['manual','auto']){
    const net=A.marginalValue({action:'BUY',quantity:1,priceCents:39,probability:.85,feesCents:reviewFees+A.planningExitFeeCents(0)});assert.equal(net,expectedNet);
    const f=fixture({reviewFees});await f.ready(mode);
    if(mode==='manual'){
      const result=await f.prepare({expectReady:false});
      if(net>0){assert.equal(result.order.kind,'REVIEW_READY');await f.call({type:'privateTicket',event:'COMMIT',reviewId:result.order.review.id});}
      else{assert.equal(result.order.kind,'PAUSED',mode+' opening fee '+reviewFees);assert.equal(result.order.reason,'reviewed_edge_not_positive');}
    }else await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(f.clicks(),net>0?1:0,mode+' opening fee '+reviewFees);assert.equal(f.events.filter(e=>e.event==='COMMIT').length,net>0?1:0);
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,net>0?1:0,'rejected Review cannot reserve or submit');
  }
});

for(const mode of ['manual','auto'])for(const side of ['YES','NO']){
  test(`no-submit worker keeps the fourth ${mode} ${side} available after matched refusals`,async()=>{
    const reviewChange={expiration:'Changed synthetic cutoff'};
    const f=fixture({feed:true,realWorkflow:true,reviewChange});
    f.provider.estimateValidity={forecastCurrent:true};
    f.offer(side);await f.capture();await f.ready(mode);
    const before=await f.call({type:'WORKFLOW_STATUS'});
    const attempts=()=>f.state.appOwnedEntryJournal.ledger.attempts;
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    async function buy(){
      if(mode==='auto')return tick();
      const reviewId=await f.prepare({side});
      return f.call({type:'privateTicket',event:'COMMIT',reviewId});
    }
    for(let n=0;n<3;n++){
      if(n){f.moveTo(fixture({feed:true,marketAt:T+n*1000}));f.offer(side);}
      const previousAttempts=attempts().length;
      const result=await buy();
      assert.equal(attempts().length,previousAttempts+1,result.reason??result.order?.reason);
      assert.equal(attempts().at(-1).state,'NO_CLICK');
      assert.equal(attempts().at(-1).brokerOrderId,null);
      assert.equal(f.clicks(),0);
    }

    const refusals=structuredClone(attempts()),commitCount=f.events.filter(e=>e.event==='COMMIT').length;
    delete reviewChange.expiration;
    await tick();
    assert.equal(f.events.filter(e=>e.event==='COMMIT').length,commitCount,'unchanged evidence cannot repeat COMMIT');
    f.moveTo(fixture({feed:true,marketAt:T+3000}));f.offer(side);
    if(mode==='manual'){
      await tick();await f.call({type:'WORKFLOW_STATUS'});
      assert.equal(f.events.filter(e=>e.event==='COMMIT').length,commitCount,'Manual still waits for a fresh click');
    }
    await buy();
    assert.equal(f.clicks(),1);
    assert.equal(attempts().at(-1).state,'FILLED');
    assert.equal(attempts().at(-1).side,side);
    assert.deepEqual(attempts().slice(0,-1),refusals);
    const after=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(after.deadline,before.deadline);
    assert.equal(after.remainingCycles,before.remainingCycles);
  });
}


for(const mode of ['manual','auto'])test('DEC08 '+mode+' first paired later market remains inside the original admission',async()=>{
  const oldAt=Date.parse('2027-01-01T04:49:00Z'),marketAt=Date.parse('2027-01-01T05:31:00Z');
  const saved=await pastUnknown(oldAt);
  for(const previousPair of [false,true]){
    const f=fixture({...saved,feed:true,realWorkflow:true,marketAt:previousPair?oldAt:marketAt});
    stoppedPriorRun(f);if(previousPair){await f.capture();f.advance(marketAt-oldAt);}
    const send=f.context.fetch;
    f.context.fetch=(url,options={})=>{
      if(url.endsWith('/provider/control')&&JSON.parse(options.body).newSession===true){
        const anchorStart=f.state.observation.window.start,limit=f.provider.settings.roundLimit;
        Object.assign(f.provider.analysisSession,{anchorStart,limit,deadline:iso(Date.parse(anchorStart)+limit*900000)});
      }
      return send(url,options);
    };
    const original=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    const waits=[],nativeTimer=f.context.setTimeout;
    f.context.setTimeout=(callback,ms,...args)=>ms===500?(waits.push(callback),{}):nativeTimer(callback,ms,...args);
    const flush=async()=>{for(let n=0;n<30;n++)await new Promise(setImmediate);};
    const pending=f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
    await flush();assert.equal(waits.length,1);
    for(let n=0;n<2;n++){f.advance(500);waits.shift()();await flush();}
    const starts=()=>f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start');
    assert.equal(starts().length,0,'missing first paired proof must not start a permanently ratings-only run after 1000ms');
    assert.equal(waits.length,1);
    const oldObservation=structuredClone(f.state.observation);
    f.moveTo(fixture({feed:true,marketAt:marketAt+1500}));await f.capture();
    f.changes({observation:{oldValue:oldObservation,newValue:structuredClone(f.state.observation)},
      jevRunning:{oldValue:true,newValue:false},safetyState:{oldValue:'healthy',newValue:'paused'}});
    waits.shift()();
    const started=await pending;
    assert.equal(started.state,'running',JSON.stringify(started));assert.notEqual(started.purpose,'ratings_only',JSON.stringify({previousPair,started}));
    assert.equal(started.deadline,iso(Date.parse(f.state.observation.window.start)+5*900000));
    assert.equal(started.remainingCycles,5);assert.equal(started.automatic.state,mode==='auto'?'armed':'disarmed');
    const book=await f.call({type:'OWN_POOL_STATUS'});
    assert.equal(book.state,'ready');assert.equal(book.reason,null);assert.equal(book.priorMarketSubmissionHeld,true);
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,1);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original);
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,1);assert.equal(f.clicks(),0);
    assert.equal(f.events.some(e=>e.event==='PREPARE'||e.event==='COMMIT'),false);
  }
});

for(const mode of ['manual','auto'])test('DEC08 '+mode+' Stop wins during the first pair wait',async()=>{
  const saved=await pastUnknown(Date.parse('2027-01-01T04:49:00Z'));
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt:Date.parse('2027-01-01T05:31:00Z')});
  stoppedPriorRun(f);const original=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  const waits=[],nativeTimer=f.context.setTimeout;
  f.context.setTimeout=(callback,ms,...args)=>ms===500?(waits.push(callback),{}):nativeTimer(callback,ms,...args);
  const pending=f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
  for(let n=0;n<30;n++)await new Promise(setImmediate);
  assert.equal(waits.length,1);
  const stopped=await f.call({type:'WORKFLOW_STOP'});assert.equal(stopped.state,'stopped');assert.equal(stopped.reason,'user_stopped');
  await f.capture();f.advance(500);waits.shift()();await pending;
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'stopped');
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,0);
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,0);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original);assert.equal(f.clicks(),0);
});


test('DEC08 manual the admission deadline retains the old reservation',async()=>{
  const saved=await pastUnknown(Date.parse('2027-01-01T04:49:00Z')),marketAt=Date.parse('2027-01-01T05:31:00Z');
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt});stoppedPriorRun(f);
  const original=structuredClone(f.state.appOwnedEntryJournal),waits=[],nativeTimer=f.context.setTimeout;
  f.context.setTimeout=(callback,ms,...args)=>ms===500?(waits.push(callback),{}):nativeTimer(callback,ms,...args);
  const pending=f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true});
  for(let n=0;n<30;n++)await new Promise(setImmediate);
  assert.equal(waits.length,1);f.moveTo(fixture({feed:true,marketAt:marketAt+5000}));await f.capture();waits.shift()();
  const result=await pending;assert.equal(result.state,'stopped');
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,0);
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,0);
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
});


const autoAdmissionAt=Date.parse('2027-01-01T05:31:00Z');
const autoAdmissionWindow={requestedAt:autoAdmissionAt,anchorStart:'2027-01-01T05:30:00.000Z',
  deadline:'2027-01-01T06:45:00.000Z',limit:5};
async function autoFirstPairAt(pairAt){
  const priorAt=Date.parse('2027-01-01T04:49:00Z');
  const saved=await pastUnknown(priorAt);
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt:priorAt});
  stoppedPriorRun(f);
  // The existing socket is known, but its last paired market has already expired.
  await f.capture();
  f.advance(autoAdmissionAt-priorAt);
  const instanceId=vm.runInContext('observerInstanceId',f.context);
  const original=structuredClone(f.state.appOwnedEntryJournal);
  const waits=[],timer=f.context.setTimeout,send=f.context.fetch;
  f.context.setTimeout=(callback,ms,...args)=>ms===500?(waits.push(callback),{}):timer(callback,ms,...args);
  f.context.fetch=(url,options={})=>{
    if(url.endsWith('/snapshot'))return new Response(JSON.stringify({observerConnection:{
      connected:true,generation:'fixture',instanceId,disconnectSequence:0,hardDisconnectSequence:0}}));
    if(url.endsWith('/provider/control')){
      const body=JSON.parse(options.body);
      if(body.action==='start'&&body.autoStartWindow){
        const {anchorStart,deadline,limit}=body.autoStartWindow;
        const elapsedWindows=1+Math.floor((pairAt-Date.parse(anchorStart))/900000);
        Object.assign(f.provider.analysisSession,{anchorStart,deadline,limit,elapsedWindows});
      }
    }
    return send(url,options);
  };
  const starts=()=>f.publicRequests.filter(r=>r.url.endsWith('/provider/control'))
    .map(r=>JSON.parse(r.body)).filter(body=>body.action==='start');
  const admissions=()=>f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start'));
  const pending=f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits:{...limits,minRating:10},requireStopped:true});
  for(let n=0;n<30;n++)await new Promise(setImmediate);
  assert.equal(waits.length,1);
  const confirmed=await pending;
  assert.equal(confirmed.autoStartPending,true);
  assert.equal(confirmed.deadline,autoAdmissionWindow.deadline);
  f.advance(5001);
  const waiting=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(waiting.state,'starting');
  assert.equal(waiting.autoStartPending,true);
  assert.equal(waiting.automatic.state,'disarmed');
  assert.equal(waiting.deadline,autoAdmissionWindow.deadline);
  assert.equal(starts().length,0);
  assert.equal(admissions().length,0);
  assert.deepEqual(f.state.appOwnedEntryJournal,original);

  f.moveTo(fixture({feed:true,marketAt:pairAt}));
  await f.capture();
  waits.shift()();
  let status=await f.call({type:'WORKFLOW_STATUS'});
  for(let n=0;n<30&&status.state==='starting';n++){
    await new Promise(setImmediate);
    status=await f.call({type:'WORKFLOW_STATUS'});
  }
  assert.equal(f.clicks(),0);
  assert.equal(f.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
  return {status,starts:starts(),admissions:admissions(),original,current:f.state.appOwnedEntryJournal};
}

for(const [label,pairAt,remaining] of [['after five seconds',autoAdmissionAt+5500,5],
  ['after a rollover',Date.parse('2027-01-01T05:46:00Z'),4]]){
  test('DEC08 auto first pair '+label+' uses the original countdown and retains the old reservation',async()=>{
    const {status,starts,admissions,original,current}=await autoFirstPairAt(pairAt);
    assert.equal(status.state,'running',JSON.stringify(status));
    assert.equal(status.automatic.state,'armed');
    assert.equal(status.deadline,autoAdmissionWindow.deadline);
    assert.equal(status.remainingCycles,remaining);
    assert.equal(starts.length,1);
    assert.deepEqual(starts[0].autoStartWindow,autoAdmissionWindow);
    assert.equal(admissions.length,1);
    assert.deepEqual(current.ledger.attempts,original.ledger.attempts);
    assert.deepEqual(current.contexts,original.contexts);
    assert.ok(current.ledger.attempts[0].reservedCents>0);
  });
}

test('DEC08 auto first pair at the original cutoff cannot admit the run',async()=>{
  const {status,starts,admissions,original,current}=await autoFirstPairAt(Date.parse(autoAdmissionWindow.deadline));
  assert.equal(status.state,'completed',JSON.stringify(status));
  assert.equal(status.mode,'auto');
  assert.equal(status.reason,'countdown_complete');
  assert.equal(status.automatic.state,'disarmed');
  assert.equal(status.remainingCycles,0);
  assert.equal(status.deadline,autoAdmissionWindow.deadline);
  assert.equal(starts.length,0);
  assert.equal(admissions.length,0);
  assert.deepEqual(current,original);
});

for(const mode of ['manual','auto'])test('DEC08 '+mode+' a post-proof collector change cannot reacquire an epoch',async()=>{
  const saved=await pastUnknown(Date.parse('2027-01-01T04:49:00Z'));
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt:Date.parse('2027-01-01T05:31:00Z')});
  stoppedPriorRun(f);await f.capture();const original=structuredClone(f.state.appOwnedEntryJournal);
  const send=f.context.fetch;let changed=false;
  f.context.fetch=async(url,options)=>{
    const response=await send(url,options);
    if(url.endsWith('/safety/prior-order-start')){
      changed=true;f.state.collectorCommandId=2;
      f.changes({collectorCommandId:{oldValue:1,newValue:2}});
    }
    return response;
  };
  const result=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
  assert.equal(changed,true);assert.equal(result.state,'stopped');
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,0);
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
});


for(const scenario of ['transient-409','http-503','repeated-409','slow-409','mismatched-ack','Stop','collector-change','deadline'])test('DEC08 Auto prior-market retry '+scenario,async()=>{
  const saved=await pastUnknown(Date.parse('2027-01-01T04:09:00Z'));
  const f=fixture({...saved,feed:true,realWorkflow:true,marketAt:Date.parse('2027-01-01T07:31:00Z'),priorAckGeneration:scenario==='mismatched-ack'?'old-generation':'fixture'});
  stoppedPriorRun(f);await f.capture();
  const original=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts),send=f.context.fetch,timer=f.context.setTimeout;
  let posts=0;
  f.context.fetch=async(url,options)=>{
    if(url.endsWith('/safety/prior-order-start')){
      posts++;
      if(posts===1||scenario==='repeated-409'){
        if(scenario==='slow-409')f.advance(1000);
        return new Response('{}',{status:scenario==='http-503'?503:409});
      }
    }
    return send(url,options);
  };
  f.context.setTimeout=(callback,ms,...args)=>ms===500?setImmediate(async()=>{
    if(scenario==='Stop')await f.call({type:'WORKFLOW_STOP'});
    if(scenario==='collector-change'){f.state.collectorCommandId=2;f.changes({collectorCommandId:{oldValue:1,newValue:2}});}
    f.moveTo(fixture({feed:true,marketAt:Date.parse('2027-01-01T07:31:00Z')+(scenario==='deadline'?5000:500)}));callback(...args);
  }):timer(callback,ms,...args);
  const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits,requireStopped:true});
  if(scenario==='transient-409'){
    assert.equal(started.state,'running',JSON.stringify(started));assert.equal(started.purpose,undefined);
    assert.equal(started.automatic.state,'armed');assert.equal(started.remainingCycles,5);
    assert.equal(started.deadline,'2027-01-01T08:45:00.000Z');
  }else if(['http-503','repeated-409','slow-409','mismatched-ack'].includes(scenario)){
    assert.equal(started.state,'running');assert.equal(started.purpose,'ratings_only');assert.equal(started.automatic.state,'disarmed');
    assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
    assert.equal((await f.call({type:'privateTicket',event:'PREPARE'})).order.reason,'own_submission_unresolved');
    await vm.runInContext('autoSession.tick()',f.context);
  }else{
    assert.notEqual(started.state,'running',scenario);
    assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'stopped');
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,0);
  }
  assert.equal(posts,['transient-409','repeated-409','mismatched-ack'].includes(scenario)?2:1,scenario);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original);
  assert.equal(f.clicks(),0);assert.equal(f.events.some(e=>e.event==='PREPARE'||e.event==='COMMIT'),false);
});


function ratingsMarket(f){const o=f.state.observation;return {roundKey:o.roundKey,start:o.window.start,end:o.window.end,
  exchangeContractId:o.exchangeContractId,capturedAt:o.acquisition.capturedAt,boundary:false};}
async function ratingsEntryWorker(mode,options={}){
  const saved=options.savedHistory??await pastUnknown(T,'YES');let promotions=0;
  if(options.opaqueHistory){
    const journal=saved.initialState.appOwnedEntryJournal;
    journal.ledger.createdAt=Date.parse(saved.priorMarket.start)-1000;
    journal.ledger.attempts[0].contractFingerprint=journal.contexts[0].attempt.contractFingerprint='legacy-entry-identity';
  }
  const f=fixture({...saved,feed:true,realWorkflow:true,pauseOrder:{kind:'UNKNOWN',reason:'user_pause',paused:true,review:saved.priorReview},
    ...options,promoteRatings:async(control,provider)=>{
      promotions++;assert.equal(control.mode,mode);assert.equal(control.limit,5);assert.equal(control.observerInstanceId,'owned-worker');
      assert.equal(control.priorOrderStart.roundKey,f.state.observation.roundKey);
      assert.deepEqual(control.priorOrderStart.priorOrderMarkets,options.opaqueHistory?[]:[saved.priorMarket]);
      assert.equal(control.priorOrderStart.currentEntryAudit.schema,'current-entry-audit/v1');
      await options.onPromote?.(f);
      const next={...provider,purpose:null,running:true,lastForecast:null,forecastRefreshPending:true,
        safety:{state:'healthy',ready:true,incidentId:null,observerGeneration:'fixture',observerInstanceId:'owned-worker'}};
      if(!options.detachedReply)Object.assign(provider,next);
      return next;
    }});
  stoppedPriorRun(f);Object.assign(f.provider.safety,{observerInstanceId:'owned-worker',ratingsOnlyMarket:ratingsMarket(f)});
  if(options.savedHistory)f.provider.safety.priorExecutionWindowStart=saved.priorMarket.start;
  const selectedLimits=mode==='auto'?{...limits,minRating:6}:limits;
  await f.capture();const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits:selectedLimits,requireStopped:true});
  assert.equal(started.state,'running');assert.equal(started.purpose,'ratings_only');assert.equal(started.automatic.state,'disarmed');
  return {f,saved,started,promotions:()=>promotions};
}
async function ratingsNext(f,at=T+900000,ask){
  const old=f.state.observation;f.moveTo(fixture({feed:true,marketAt:at}));
  if(ask!==undefined)f.offer('YES',ask);
  f.changes({observation:{oldValue:old,newValue:f.state.observation}});
  Object.assign(f.provider.safety,{ratingsOnlyMarket:ratingsMarket(f)});
  await f.capture();
}

for(const mode of ['manual','auto'])for(const pause of ['idle','exact review','foreign review'])
  test('ENTRY worker '+mode+' handles '+pause+' after a verified earlier fill leaves its incident latched',async()=>{
  const old=fixture();await old.ready();
  const reviewId=await old.prepare();
  assert.equal((await old.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,'FILLED');
  const review=old.controller.status().review;assert.ok(review);
  await old.call({type:'WORKFLOW_STOP'});
  const priorMarket={roundKey:old.state.observation.roundKey,...old.state.observation.window};
  const initialState=journalState(old),previous=structuredClone(initialState.appOwnedEntryJournal);
  const pauseOrder=pause==='idle'?undefined:{kind:'UNKNOWN',reason:'user_pause',paused:true,
    review:pause==='exact review'?review:{...review,id:'foreign-review'}};
  const f=fixture({initialState,priorMarket,feed:true,realWorkflow:true,offset:900000,pauseOrder,
    resumeSafety:()=>f.provider.safety,workflowDelay:async()=>f.advance(1000)});
  stoppedPriorRun(f);await f.capture();
  const started=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start')).length,1);
  if(pause==='foreign review'){
    assert.notEqual(started.state,'running');assert.equal(started.automatic.state,'disarmed');assert.equal(f.clicks(),0);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,previous.ledger.attempts);return;
  }
  assert.equal(started.state,'running',JSON.stringify(started));
  assert.equal(started.purpose,undefined);
  assert.equal(started.automatic.state,mode==='auto'?'armed':'disarmed');
  let newReview;
  if(mode==='auto')await vm.runInContext('autoSession.tick()',f.context);
  else{
    f.offer('NO');
    newReview=await f.prepare({side:'NO'});
    assert.equal((await f.call({type:'privateTicket',event:'COMMIT',reviewId:newReview})).order.kind,'FILLED');
  }
  assert.equal(f.clicks(),1);
  if(mode==='auto')await vm.runInContext('autoSession.tick()',f.context);
  else await f.call({type:'privateTicket',event:'COMMIT',reviewId:newReview});
  assert.equal(f.clicks(),1);
  const journal=f.state.appOwnedEntryJournal;
  assert.deepEqual(journal.ledger.attempts[0],previous.ledger.attempts[0]);
  assert.deepEqual(journal.contexts[0],previous.contexts[0]);
});

for(const mode of ['manual','auto'])test('ENTRY worker '+mode+' promotes the original explicit ratings intent and submits once in each verified successor',async()=>{
  const {f,saved,started,promotions}=await ratingsEntryWorker(mode);
  const old=structuredClone(f.state.appOwnedEntryJournal);
  await ratingsNext(f);
  const waiting=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(promotions(),1);assert.equal(waiting.purpose,undefined);assert.equal(waiting.recoveryPending,true);
  assert.equal(waiting.deadline,started.deadline);assert.equal(waiting.remainingCycles,4);assert.equal(f.clicks(),0);
  assert.equal(f.state.appOwnedEntryJournal.ledger.runs.length,old.ledger.runs.length+1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,old.ledger.attempts);
  assert.deepEqual(f.state.appOwnedEntryJournal.contexts,old.contexts);
  f.provider.forecastRefreshPending=false;
  await ratingsNext(f,T+900500,mode==='auto'?37:undefined);
  const ordinary=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(ordinary.state,'running',JSON.stringify(ordinary));assert.equal(ordinary.recoveryPending,false);
  assert.equal(ordinary.automatic.state,mode==='auto'?'armed':'disarmed');
  for(let index=0;index<2;index++){
    if(index){await ratingsNext(f,T+1800500,mode==='auto'?36:undefined);await f.call({type:'WORKFLOW_STATUS'});}
    if(mode==='manual')assert.equal(f.clicks(),index);
    if(mode==='auto'){
      if(index===0){
        const waiting=await vm.runInContext('autoSession.tick()',f.context);
        assert.ok(waiting.entryEvaluation,JSON.stringify({state:waiting.state,reason:waiting.reason,clicks:f.clicks()}));
        assert.equal(waiting.entryEvaluation.minRating,6);
        assert.equal(waiting.entryEvaluation.sides.YES.score,5);
        assert.equal(waiting.entryEvaluation.sides.YES.blocker,'strength_below_entry_threshold');
        assert.equal(f.clicks(),0);
        f.offer('YES',36);await f.capture();
      }
      await vm.runInContext('autoSession.tick()',f.context);
    }else{const id=await f.prepare();assert.equal((await f.call({type:'privateTicket',event:'COMMIT',reviewId:id})).order.kind,'FILLED');}
    assert.equal(f.clicks(),index+1);
    assert.equal(f.provider.state,'entry_analysis_paused');
    assert.equal(f.provider.lastForecast,null);
    if(mode==='auto')await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(f.clicks(),index+1,'same quarter never repeats the owned submit');
  }
  const after=f.state.appOwnedEntryJournal;
  assert.equal(after.ledger.runs.length,old.ledger.runs.length+1);assert.equal(promotions(),1);
  assert.equal(f.events.filter(e=>e.event==='COMMIT').length,2);
  assert.deepEqual(after.ledger.attempts[0],saved.initialState.appOwnedEntryJournal.ledger.attempts[0]);
  assert.deepEqual(after.contexts[0],saved.initialState.appOwnedEntryJournal.contexts[0]);
  assert.equal(OwnOrders.summarize(after.ledger).reservedCents,old.ledger.attempts[0].reservedCents);
  const fillCents=mode==='auto'?36:40;
  assert.deepEqual(after.ledger.attempts.slice(-2).map(a=>a.limitCents),[fillCents,fillCents]);
  assert.equal(OwnOrders.summarize(after.ledger).debitedCents,2*(fillCents+2));
  const controls=f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body));
  assert.equal(controls.filter(c=>c.action==='start').length,1);assert.equal(controls.filter(c=>c.action==='promote_ratings_entry').length,1);
  assert.equal(controls.filter(c=>c.action==='pause_entry_analysis').length,2);
});

test('ENTRY worker promotion holds on same market, absent proof, native uncertainty and Stop without journal writes',async()=>{
  for(const fault of ['same-market','no-proof','unknown-native','Stop','post-proof-round','journal-failure','write-time-Stop']){
    let transition=false,interrupted=false;
    const pauseOrder={kind:'PAUSED',reason:'user_pause'};
    const {f,promotions}=await ratingsEntryWorker('auto',{pauseOrder,
      beforeNativePause:async()=>{if(transition&&fault==='unknown-native')Object.assign(pauseOrder,{kind:'UNKNOWN'});},
      beforeWrite:async()=>{
        if(transition&&fault==='journal-failure')throw Error('synthetic journal failure');
        if(transition&&fault==='write-time-Stop'&&!interrupted){interrupted=true;await f.call({type:'WORKFLOW_STOP'});}
      },
      detachedReply:fault==='Stop',onPromote:async current=>{
        if(fault==='Stop')await current.call({type:'WORKFLOW_STOP'});
        if(fault==='post-proof-round')await ratingsNext(current,T+1800000);
      }});
    const original=structuredClone(f.state.appOwnedEntryJournal);transition=true;
    f.provider.requestInFlight=true;
    if(fault!=='same-market')await ratingsNext(f);
    if(fault==='no-proof')f.state.observation={...f.state.observation,acquisition:null};
    f.provider.requestInFlight=false;
    const status=await f.call({type:'WORKFLOW_STATUS'});
    assert.notEqual(status.automatic.state,'armed',fault);assert.equal(f.clicks(),0,fault);
    if(fault==='write-time-Stop'){
      const after=f.state.appOwnedEntryJournal;assert.equal(interrupted,true);
      assert.deepEqual(after.ledger.attempts,original.ledger.attempts);assert.deepEqual(after.contexts,original.contexts);
      assert.equal(after.ledger.runs.length,original.ledger.runs.length+1);assert.notEqual(after.ledger.runs.at(-1).closedAt,null);
      assert.equal(f.provider.running,false);
    }else assert.deepEqual(f.state.appOwnedEntryJournal,original,fault);
    assert.equal(promotions(),['Stop','post-proof-round','journal-failure','write-time-Stop'].includes(fault)?1:0,fault);
    assert.equal(f.events.some(e=>e.event==='COMMIT'),false,fault);
  }
});

for(const completionObserved of [true,false])test('an expanded history match without a broker ID never releases costs after reload, completion observed '+completionObserved,async()=>{
  const f=fixture({completionObserved,lostReply:!completionObserved});await f.ready();
  const reviewId=await f.prepare();
  const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(f.clicks(),1);assert.equal(result.order.kind,'UNKNOWN');
  const saved=journalState(f),order=saved.appOwnedEntryJournal.ledger.attempts[0];
  assert.equal(order.state,'UNKNOWN');assert.equal(order.brokerOrderId,null);
  if(completionObserved)assert.equal(saved.appOwnedEntryEnrollment.observations[0].attemptId,order.attemptId);
  else assert.equal(saved.appOwnedEntryEnrollment.observations,undefined);
  assert.equal(saved.appOwnedEntryJournal.contexts[0].completion,undefined);
  let seen=0;
  const reopened=fixture({initialState:saved,historyRead:(ids,hints)=>{
    seen++;assert.equal(ids.length,0);assert.equal(hints.length,1);
    assert.equal(hints[0].side,order.side);assert.equal(hints[0].limit,order.limitCents);
    assert.equal(hints[0].attemptId,undefined);
    assert.equal(hints[0].price,completionObserved?order.limitCents:null);
    return {rows:[],corroborated:1};
  }});
  for(let i=0;i<3;i++){
    reopened.advance(900000);
    const read=await reopened.call({type:'OWN_HISTORY_READ'});
    assert.equal(read.status,'history_checked');assert.equal(read.corroborated,1);assert.equal(read.updated,0);
    assert.deepEqual(journalState(reopened),saved);
  }
  assert.equal(seen,3);assert.equal(reopened.clicks(),0);
});

for(const active of [true,false])test('observer alarm compares a delayed fill once without dispatch or editing the journal, active tab '+active,async()=>{
  const f=fixture({completionObserved:true});await f.ready();
  const reviewId=await f.prepare();await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  const saved=journalState(f),calls=[];
  const historyRead=(ids,hints,expand)=>{
    calls.push({ids,hints,expand});
    const matches=calls.length<3?[]:[{index:0,priceCents:hints[0].limit-1,feeCents:2}];
    return {rows:[],corroborated:matches.length,matches};
  };
  historyRead.active=active;
  const reopened=fixture({initialState:saved,historyRead});
  for(let i=1;i<=4;i++){
    reopened.advance(30000);historyRead.tick();historyRead.tick();
    for(let j=0;j<8;j++)await new Promise(setImmediate);
    const status=await reopened.call({type:'OWN_POOL_STATUS'});
    assert.equal(status.historyFills?.length||0,i<3?0:1);
    assert.deepEqual(journalState(reopened),saved);
  }
  assert.equal(calls.length,3);
  for(const call of calls){
    assert.equal(call.expand,undefined);
    assert.equal(call.hints[0].attemptId,undefined);
  }
  const again=fixture({initialState:structuredClone(reopened.state),offset:4*30000});
  assert.equal((await again.call({type:'OWN_POOL_STATUS'})).historyFills[0].completionSeen,true);
  assert.equal(reopened.clicks()+again.clicks(),0);
});

test('Predict history panel reads the open authorized tab and reconciles the exact app order without dispatch',async()=>{
  let next=[];
  const f=fixture({historyRead:orderIds=>{assert.equal(orderIds.length,1);return next;}});
  await f.ready();
  const reviewId=await f.prepare();
  const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(result.order.kind,'FILLED');
  assert.equal(f.clicks(),1);
  const order=f.state.appOwnedEntryJournal.ledger.attempts[0];
  for(let cycle=0;cycle<3;cycle++){
    f.advance(900000);
    const revision=f.state.appOwnedEntryJournal.ledger.revision;
    const checked=await f.call({type:'OWN_HISTORY_READ'});
    assert.equal(checked.status,'history_checked');
    assert.equal(checked.updated,0);
    assert.equal(f.state.appOwnedEntryJournal.ledger.revision,revision);
  }
  next=[{brokerOrderId:order.brokerOrderId,sourceUrl:order.sourceUrl,side:order.side,quantity:order.quantity,limitCents:order.limitCents,
    status:'SETTLED',filledQuantity:1,remainingQuantity:0,feeCents:order.confirmedFeeCents,feeUnit:'cents',sourceUpdatedAt:order.sourceUpdatedAt+1}];
  const settled=await f.call({type:'OWN_HISTORY_READ'});
  assert.equal(settled.status,'history_checked');
  assert.equal(settled.updated,1);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'SETTLED');
  const journal=structuredClone(f.state.appOwnedEntryJournal);
  for(const rows of [next,[],next]){
    next=rows;
    const repeat=await f.call({type:'OWN_HISTORY_READ'});
    assert.equal(repeat.status,'history_checked');
    assert.equal(repeat.updated,0);
    assert.deepEqual(f.state.appOwnedEntryJournal,journal);
    assert.equal(f.state.appOwnedSettledCosts,undefined);
  }
  assert.equal(f.clicks(),1,'only the explicit synthetic commit reached the order adapter');
  await assert.rejects(f.call({type:'OWN_HISTORY_READ'},{id:'fixture',url:historyUrl}),/unsupported handler|handler timeout/);
});

test('working budget edit requires an existing stopped pool and persists across worker restart',async()=>{
  const change=declaredCapCents=>({type:'OWN_POOL_UPDATE',declaredCapCents});
  const f=fixture();
  assert.equal((await f.call(change(200))).reason,'declared_pool_required');
  await f.ready();
  const before=structuredClone(f.state.appOwnedEntryJournal);
  assert.equal((await f.call(change(200))).reason,'working_budget_not_stopped');
  assert.deepEqual(f.state.appOwnedEntryJournal,before);
  await f.call({type:'WORKFLOW_STOP'});
  for(let i=0;i<20&&f.state.appOwnedEntryJournal.ledger.runs[0].closedAt===null;i++)await new Promise(setImmediate);
  const stopped=structuredClone(f.state.appOwnedEntryJournal);
  assert.notEqual(stopped.ledger.runs[0].closedAt,null);
  f.events.length=0;
  const saved=await f.call(change(250));
  assert.equal(saved.saved,true);
  assert.equal(saved.book.budget.declaredCapCents,250);
  const {ledger,contexts}=f.state.appOwnedEntryJournal;
  assert.deepEqual({...ledger,declaredCapCents:stopped.ledger.declaredCapCents,revision:stopped.ledger.revision,updatedAt:stopped.ledger.updatedAt},stopped.ledger);
  assert.deepEqual(contexts,stopped.contexts);
  assert.deepEqual(f.events,[]);
  assert.equal(f.clicks(),0);
  const restarted=fixture({initialState:f.state});
  assert.equal((await restarted.call({type:'OWN_POOL_STATUS'})).budget.declaredCapCents,250);
});

test('confirmed Stop after a worker restart retires the orphan run and permits a budget edit',async()=>{
  const original=fixture({feed:true,realWorkflow:true});await original.capture();await original.ready();
  const initialState=structuredClone(original.state);initialState.manualRatingsOrderHold=true;
  const fresh=fixture({initialState,feed:true,realWorkflow:true});await fresh.capture();
  const edit={type:'OWN_POOL_UPDATE',declaredCapCents:300},runId=initialState.appOwnedEntryJournal.ledger.runs[0].runId;
  assert.equal((await fresh.call(edit)).saved,false,'cold worker alone cannot retire an open run');
  const confirmed=await fresh.call({type:'WORKFLOW_STOP'});
  assert.equal(confirmed.state,'stopped');assert.equal(confirmed.stopPending,false);
  const result=await fresh.call(edit);
  assert.equal(result.saved,true,result.reason);
  assert.equal(result.book.budget.declaredCapCents,300);
  const {ledger,contexts}=fresh.state.appOwnedEntryJournal;
  assert.ok(Number.isSafeInteger(ledger.runs.find(r=>r.runId===runId).closedAt));
  assert.deepEqual(ledger.attempts,initialState.appOwnedEntryJournal.ledger.attempts);
  assert.deepEqual(contexts,initialState.appOwnedEntryJournal.contexts);
  const reopened=fixture({initialState:fresh.state});
  assert.equal((await reopened.call({type:'OWN_POOL_STATUS'})).budget.declaredCapCents,300);
  assert.equal(fresh.clicks(),0);
});

test('budget edit sees an outstanding dispatch in the journal after a worker restart',async()=>{
  let sent,finish;
  const dispatched=new Promise(resolve=>{sent=resolve;}),nativeReply=new Promise(resolve=>{finish=resolve;});
  const original=fixture({afterMockNativeClick:async()=>{sent();await nativeReply;}});
  await original.ready();const reviewId=await original.prepare();
  const command=original.call({type:'privateTicket',event:'COMMIT',reviewId});
  await Promise.race([dispatched,command.then(()=>{throw Error('fixture did not reach synthetic dispatch');})]);
  try{
    const fresh=fixture({initialState:structuredClone(original.state),feed:true,realWorkflow:true});await fresh.capture();
    const confirmed=await fresh.call({type:'WORKFLOW_STOP'});
    assert.equal(confirmed.state,'stopped');assert.equal(confirmed.stopPending,false);
    const before=structuredClone(fresh.state.appOwnedEntryJournal);
    assert.equal(before.ledger.attempts[0].state,'DISPATCHED');
    assert.ok(Date.parse(fresh.state.observation.observedAt)<before.contexts[0].attempt.expiresAt);
    const result=await fresh.call({type:'OWN_POOL_UPDATE',declaredCapCents:300});
    assert.equal(result.saved,false);
    assert.equal(result.reason,'working_budget_submission_pending');
    const {ledger,contexts}=fresh.state.appOwnedEntryJournal;
    assert.equal(ledger.declaredCapCents,before.ledger.declaredCapCents);
    assert.deepEqual(ledger.attempts,before.ledger.attempts);assert.deepEqual(contexts,before.contexts);
    fresh.advance(3000);
    assert.equal((await fresh.call({type:'OWN_POOL_UPDATE',declaredCapCents:300})).reason,'working_budget_submission_pending',
      'permit expiry alone cannot recall a dispatched request');
    finish();await command;
    fresh.advance(2*900000);
    const later=await fresh.call({type:'OWN_POOL_UPDATE',declaredCapCents:20});
    assert.equal(later.saved,true,later.reason);
    assert.equal(later.book.budget.reservedCents,before.ledger.attempts[0].reservedCents);
    assert.equal(later.book.budget.availableDeclaredCents,0);
    assert.deepEqual(fresh.state.appOwnedEntryJournal.ledger.attempts,before.ledger.attempts);
    assert.deepEqual(fresh.state.appOwnedEntryJournal.contexts,contexts);
    assert.equal(fresh.clicks(),0);
  }finally{finish();await command;}
});

test('working budget serializes with Start and preserves the old cap on storage failure',async()=>{
  let entered,release;
  const writing=new Promise(resolve=>{entered=resolve;}),blocked=new Promise(resolve=>{release=resolve;});
  const f=fixture({async beforeWrite(count){if(count===2){entered();await blocked;}}});
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const pending=f.call({type:'OWN_POOL_UPDATE',declaredCapCents:200});
  await Promise.race([writing,pending.then(()=>{throw Error('save did not reach storage');})]);
  try{
    const starting=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits});
    assert.equal(starting.reason,'working_budget_save_pending');
  }finally{release();}
  assert.equal((await pending).saved,true);
  const failing=fixture({async beforeWrite(count){if(count===2)throw Error('synthetic cap save storage failure');}});
  await failing.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const failed=await failing.call({type:'OWN_POOL_UPDATE',declaredCapCents:200});
  assert.equal(failed.saved,false);
  assert.equal(failed.reason,'own_ledger_unavailable');
  assert.equal(failing.state.appOwnedEntryJournal.ledger.declaredCapCents,500);
  assert.equal(failing.clicks(),0);
});

test('working budget refuses an in-flight submission even after Stop starts',async()=>{
  let sent,release;
  const submitted=new Promise(resolve=>{sent=resolve;}),nativeReply=new Promise(resolve=>{release=resolve;});
  const f=fixture({afterMockNativeClick:async()=>{sent();await nativeReply;}});
  await f.ready();
  const id=await f.prepare();
  const pending=f.call({type:'privateTicket',event:'COMMIT',reviewId:id});
  await Promise.race([submitted,pending.then(()=>{throw Error('submission did not reach adapter');})]);
  try{
    await f.call({type:'WORKFLOW_STOP'});
    const saved=await f.call({type:'OWN_POOL_UPDATE',declaredCapCents:400});
    assert.equal(saved.saved,false);
    assert.equal(saved.reason,'working_budget_not_stopped');
    assert.equal(f.state.appOwnedEntryJournal.ledger.declaredCapCents,500);
  }finally{release();await pending;}
  assert.equal(f.clicks(),1);
});

for (const [firstSide, nextSide, firstReceipt] of [
  ['YES', 'NO', 'PENDING'],
  ['NO', 'YES', 'FILLED']
]) test(`DEC10 ordinary Manual ${firstSide} then ${nextSide} can submit once per cycle while the first receipt is unsettled`, async () => {
  const f = fixture({feed:true, realWorkflow:true, nativeStatus: n => n === 1 ? firstReceipt : 'FILLED'});
  await f.capture();
  await f.ready('manual');
  const started = await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(started.state, 'running');
  assert.equal(started.automatic.state, 'disarmed');
  const firstMarket = f.state.observation;
  const selectSide = side => f.offer(side);
  const commit = reviewId => f.call({type:'privateTicket', event:'COMMIT', reviewId});
  const read = () => f.call({type:'privateTicket', event:'READ'});
  const journal = () => f.state.appOwnedEntryJournal;
  selectSide(firstSide);
  const firstReview = await f.prepare({side:firstSide});
  assert.equal(f.clicks(), 0);
  const first = await commit(firstReview);
  assert.equal(first.order.kind, firstReceipt);
  const originalAttempt = structuredClone(journal().ledger.attempts[0]);
  assert.equal(originalAttempt.side, firstSide);
  assert.equal(originalAttempt.state, firstReceipt);
  assert.equal(originalAttempt.roundKey, firstMarket.roundKey);
  assert.ok(originalAttempt.brokerOrderId);
  assert.equal(journal().ledger.runs.length, 1);
  const firstBudget = first.executionBook.budget;
  assert.ok(firstBudget.availableDeclaredCents < firstBudget.declaredCapCents);
  const same = await read();
  assert.equal(same.executionBook.currentRound.initialBuyBlockedReason,
    firstReceipt === 'PENDING' ? 'own_order_pending' : 'own_cycle_entry_consumed');
  await commit(firstReview);
  assert.equal(f.clicks(), 1, 'a repeated click in the first cycle cannot dispatch again');

  f.moveTo(fixture({feed:true, marketAt:Date.parse(firstMarket.window.end) + 1000}));
  const successor = f.state.observation;
  selectSide(nextSide);
  f.changes({observation:{oldValue:firstMarket, newValue:successor}});
  await f.capture();
  const resumed = await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(resumed.state, 'running', JSON.stringify(resumed));
  assert.equal(resumed.remainingCycles, started.remainingCycles - 1);
  assert.equal(resumed.deadline, started.deadline);
  assert.equal(resumed.automatic.state, 'disarmed');
  assert.equal(f.provider.running, true);
  assert.equal(f.provider.lastForecast.roundKey, successor.roundKey);
  assert.equal(Date.parse(successor.window.start), Date.parse(firstMarket.window.end));
  const fresh = await read();
  assert.equal(fresh.executionBook.state, 'ready');
  assert.equal(fresh.executionBook.currentRound.initialBuyBlockedReason, null);
  assert.deepEqual(fresh.executionBook.budget, firstBudget);
  assert.equal(fresh.executionBook.priorOwnedRounds.find(x => x.attemptId === originalAttempt.attemptId)?.state, firstReceipt);
  assert.deepEqual(journal().ledger.attempts[0], originalAttempt);
  assert.equal(f.clicks(), 1, 'fresh observations alone do not submit in Manual');
  const obsolete = await commit(firstReview);
  assert.notEqual(obsolete.order?.kind, 'FILLED');
  assert.equal(f.clicks(), 1, 'the first-cycle review cannot be reused on the successor');

  const nextReview = await f.prepare({side:nextSide});
  assert.notEqual(nextReview, firstReview);
  assert.equal(f.clicks(), 1, 'native Review is still only preparation');
  const second = await commit(nextReview);
  assert.equal(second.order.kind, 'FILLED', JSON.stringify(second.order));
  assert.equal(f.clicks(), 2);
  const [previous, current] = journal().ledger.attempts;
  assert.deepEqual(previous, originalAttempt);
  assert.equal(current.side, nextSide);
  assert.equal(current.roundKey, successor.roundKey);
  assert.equal(current.state, 'FILLED');
  assert.ok(current.brokerOrderId);
  assert.notEqual(current.brokerOrderId, previous.brokerOrderId);
  assert.equal(current.runId, previous.runId);
  assert.equal(journal().ledger.runs.length, 1);
  assert.equal(current.filledQuantity, 1);
  await commit(nextReview);
  assert.equal(f.clicks(), 2);
  assert.equal(journal().ledger.attempts.length, 2);
  assert.equal(f.events.filter(x => x.event === 'COMMIT').length, 2);
  const controls=f.publicRequests.filter(x=>x.url.endsWith('/provider/control')).map(x=>JSON.parse(x.body));
  assert.deepEqual(controls.map(x=>x.action),['start','pause_entry_analysis','pause_entry_analysis']);
  assert.deepEqual(controls.slice(1).map(x=>x.market.roundKey),[firstMarket.roundKey,successor.roundKey]);
});

for(const mode of ['manual','auto'])test('explicit '+mode+' Start audits the verified current entry before an old incident history row is available',async()=>{
  const saved=await pastUnknown(T,'YES'),journal=saved.initialState.appOwnedEntryJournal;
  journal.ledger.createdAt=Date.parse(saved.priorMarket.start)-1000;
    journal.ledger.attempts[0].contractFingerprint=journal.contexts[0].attempt.contractFingerprint='legacy-entry-identity';
  const retained=structuredClone(journal),f=fixture({...saved,priorMarket:null,feed:true,realWorkflow:true,offset:2*86400000});
  stoppedPriorRun(f);f.provider.safety.boundPriorExecution=true;await f.capture();
  const start=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
  assert.equal(start.state,'running');assert.notEqual(start.purpose,'ratings_only');
  assert.equal(start.automatic.state,mode==='auto'?'armed':'disarmed');
  const requests=f.publicRequests.filter(r=>r.url.endsWith('/safety/prior-order-start'));
  assert.equal(requests.length,1);const proof=JSON.parse(requests[0].body);
  assert.deepEqual(proof.priorOrderMarkets,[]);
  assert.deepEqual(proof.currentEntryAudit,{schema:'current-entry-audit/v1',roundKey:f.state.observation.roundKey,
    contractFingerprint:P.contractFingerprint(f.state.observation),coverageStartedAt:retained.ledger.createdAt,validatedAt:T+2*86400000});
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,retained.ledger.attempts);
  assert.deepEqual(f.state.appOwnedEntryJournal.contexts,retained.contexts);
  assert.deepEqual(OwnOrders.summarize(f.state.appOwnedEntryJournal.ledger).reservedCents,OwnOrders.summarize(retained.ledger).reservedCents);
  assert.equal(f.clicks(),0);
});

for(const mode of ['manual','auto'])test(mode+' promotes the original ratings-only countdown with delayed identity history and a verified current-entry audit',async()=>{
  const {f,started,promotions}=await ratingsEntryWorker(mode,{opaqueHistory:true,pauseOrder:{kind:'PAUSED',reason:'user_pause'}});
  const retained=structuredClone(f.state.appOwnedEntryJournal);
  await ratingsNext(f);const next=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(promotions(),1);assert.equal(next.purpose,undefined);assert.equal(next.remainingCycles,4);
  assert.equal(next.deadline,started.deadline);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,retained.ledger.attempts);
  assert.deepEqual(f.state.appOwnedEntryJournal.contexts,retained.contexts);
  assert.equal(f.clicks(),0);
});

test('stopped Start and ratings promotion send the selected incident window with 52 retained markets',async()=>{
  const saved=await pastUnknown(T,'YES'),journal=saved.initialState.appOwnedEntryJournal;
  const {ledger,contexts}=journal,original=ledger.attempts[0],originalContext=contexts[0];
  ledger.createdAt=T-52*900000;ledger.declaredCapCents=10000;
  ledger.runs[0].openedAt=ledger.createdAt;ledger.runs[0].maxSpendCents=10000;
  for(let i=1;i<=51;i++){
    const at=T-i*900000,o=fixture({marketAt:at}).state.observation;
    const shared={attemptId:'historical-'+i,createdAt:at,contractFingerprint:P.contractFingerprint(o),reviewFingerprint:'reviewed-'+i};
    const a={...original,...shared,reviewId:'review-'+i,updatedAt:at,roundKey:o.roundKey};
    const context={...originalContext,marketWindow:o.window,attempt:{...originalContext.attempt,...shared,expiresAt:at+2000,submitRequestId:'request-'+i}};
    if(i%2){ledger.attempts.unshift(a);contexts.unshift(context);}else{ledger.attempts.push(a);contexts.push(context);}
  }
  const retained=structuredClone(journal);
  function assertWire(f,url,field){
    const request=f.publicRequests.find(r=>r.url.endsWith(url)&&(!field||JSON.parse(r.body).action==='promote_ratings_entry'));
    assert.ok(request,'production worker emitted '+url);
    const body=JSON.parse(request.body),proof=field?body[field]:body;
    const all=ledger.attempts.map((a,i)=>({roundKey:a.roundKey,...contexts[i].marketWindow}));
    const expanded={...proof,priorOrderMarkets:all};
    assert.ok(Buffer.byteLength(JSON.stringify(field?{...body,[field]:expanded}:expanded))>8192);
    assert.ok(Buffer.byteLength(request.body)<=8192);
    assert.deepEqual(proof.priorOrderMarkets,[saved.priorMarket]);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,retained.ledger.attempts);
    assert.deepEqual(f.state.appOwnedEntryJournal.contexts,retained.contexts);
    assert.equal(f.clicks(),0);
  }
  const stopped=fixture({...saved,feed:true,realWorkflow:true,offset:900000});
  stoppedPriorRun(stopped);stopped.provider.safety.priorExecutionWindowStart=saved.priorMarket.start;
  await stopped.capture();
  const scoped=await vm.runInContext('chrome.storage.local.get(entryMarketKeys).then(entryMarketProof).then(proof=>ownExecution.readBook(proof.binding,{...proof,mode:"manual"}))',stopped.context);
  assert.equal(scoped.priorOrderMarkets.length,52,'the durable history projects every verified prior market');
  const capture=await vm.runInContext('chrome.storage.local.get(entryMarketKeys).then(entryMarketProof)',stopped.context);
  const build=vm.runInContext('priorOrderStartProof',stopped.context),paused=scoped.priorOrderMarkets[0];
  assert.notEqual(paused.start,saved.priorMarket.start);
  const continuation=build(capture,scoped,'held-original',null,saved.priorMarket.start,paused.start);
  assert.deepEqual(structuredClone(continuation.priorOrderMarkets),[structuredClone(paused),saved.priorMarket]);
  assert.deepEqual(structuredClone(build(capture,scoped,'held-original',null,paused.start,paused.start).priorOrderMarkets),[structuredClone(paused)]);
  const started=await stopped.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true});
  assert.equal(started.state,'running');assert.notEqual(started.purpose,'ratings_only');
  assertWire(stopped,'/safety/prior-order-start');
  const {f,promotions}=await ratingsEntryWorker('manual',{savedHistory:saved,pauseOrder:{kind:'PAUSED',reason:'user_pause'}});
  await ratingsNext(f);const next=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(promotions(),1);assert.equal(next.purpose,undefined);
  assertWire(f,'/provider/control','priorOrderStart');
});

test('a bound old incident cannot produce an audit across exhausted budget, current duplicate or still-live permit',async()=>{
  for(const mode of ['manual','auto'])for(const block of ['no room','current duplicate','live permit']){
    const seed=await pastUnknown(T,'YES'),ledger=seed.initialState.appOwnedEntryJournal.ledger,context=seed.initialState.appOwnedEntryJournal.contexts[0];
    if(block==='no room')ledger.declaredCapCents=ledger.attempts[0].reservedCents;
    if(block==='live permit'){ledger.attempts[0].state='DISPATCHED';context.attempt.expiresAt=T+1800000+1000;}
    const f=fixture({...seed,feed:true,realWorkflow:true,offset:block==='current duplicate'?0:1800000});
    stoppedPriorRun(f);f.provider.safety.boundPriorExecution=true;await f.capture();
    const result=await f.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
    assert.ok(result.state!=='running'||result.purpose==='ratings_only',block);
    assert.equal(vm.runInContext('autoSession.status().state',f.context),'disarmed',block);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false,block);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,ledger.attempts,block);assert.equal(f.clicks(),0);
  }
});

test('Auto preserves the original admitted run when a late first forecast arrives next quarter',async()=>{
  const f=fixture({feed:true,realWorkflow:true,workflowDelay:async()=>f.advance(250)});
  Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker',incidentId:null,reasons:[]});
  Object.assign(f.provider,{estimateValidity:{forecastCurrent:false},contextStatus:{status:'ready'},state:'requesting',purpose:null});
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const result=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits,requireStopped:true});
  assert.equal(result.reason,'startup_waiting_for_forecast');assert.equal(result.recoveryPending,true);
  assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
  assert.equal(vm.runInContext('autoSession.status().state',f.context),'disarmed');
  assert.equal(f.clicks(),0);
  const runId=vm.runInContext('entryEvidenceRun?.runId',f.context);
  assert.ok(runId);assert.equal(f.state.appOwnedEntryJournal.ledger.runs.at(-1).runId,runId);
  f.moveTo(fixture({feed:true,offset:900000}),'doc-2');
  f.provider.estimateValidity.forecastCurrent=true;f.provider.state='running';
  await f.capture();
  const next=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(next.state,'running',next.reason);
  assert.equal(next.remainingCycles,4);assert.equal(next.deadline,result.deadline);
  assert.equal(vm.runInContext('entryEvidenceRun?.runId',f.context),runId);
  assert.equal(vm.runInContext('autoSession.status().state',f.context),'armed');
  await f.capture();await f.capture();
  assert.equal(f.clicks(),1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts.map(a=>a.roundKey),[f.state.observation.roundKey]);
});

for(const scenario of ['late fill','older dispatch','unexpired dispatch','foreign review','three binding misses'])
test('Auto preserves exact attempt and original deadline across '+scenario,async()=>{
  const worker={observerGeneration:'fixture',observerInstanceId:'owned-worker'};
  const pauseOrder={kind:'PAUSED',reason:'user_pause'};
  const late=scenario==='late fill'||scenario==='foreign review';
  const f=fixture({feed:true,realWorkflow:true,pauseOrder,lostReply:!late,nativeStatus:'ACKNOWLEDGED',
    continueManual(control,provider){
      assert.equal(control.autoContinuation,true);
      assert.ok(control.priorOrderStart);
      delete provider.manualRatingsPause;
      Object.assign(provider,{running:true,purpose:null,safety:{...worker,state:'healthy',ready:true,incidentId:null}});
      return {...provider,autoEntryContinuation:control.successor};
    }});
  Object.assign(f.provider.safety,worker);
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:5,limits,requireStopped:true});
  assert.equal(started.state,'running');
  const old=f.state.observation,end=Date.parse(old.window.end);
  if(!late){
    const {ledger,contexts}=f.state.appOwnedEntryJournal;
    const older=(await pastUnknown(T-900000,'NO')).initialState.appOwnedEntryJournal;
    const row=older.ledger.attempts[0],context=older.contexts[0];
    ledger.createdAt=ledger.runs[0].openedAt=older.ledger.createdAt;
    row.runId=ledger.runs[0].runId;
    row.accountScope=context.attempt.accountScope=ledger.accountScope;
    row.state='DISPATCHED';
    if(scenario==='unexpired dispatch')context.attempt.expiresAt=end+26000;
    ledger.attempts.unshift(row);contexts.unshift(context);
    assert.equal(OwnOrders.validate(ledger),true);
  }
  const previous=await vm.runInContext('autoSession.tick()',f.context);
  if(scenario==='unexpired dispatch'){
    assert.equal(f.clicks(),0);
    assert.equal(vm.runInContext('autoSession.ownedRolloverHold()',f.context),null);
    return;
  }
  assert.equal(f.clicks(),1);
  assert.equal(previous.reason,'execution_uncertain');
  const status=()=>f.call({type:'WORKFLOW_STATUS'});
  const safety={...worker,state:'paused',ready:false,incidentId:'held',priorExecutionWindowStart:old.window.start,
    reasons:['execution_uncertain'],ratingsOnlyReady:true,ratingsOnlyMarket:ratingsMarket(f)};
  Object.assign(f.provider,{running:false,safety,manualRatingsPause:{...worker,ratingsIncidentId:'held',roundKey:old.roundKey,
    windowStart:old.window.start,windowEnd:old.window.end,anchorStart:old.window.start,deadline:started.deadline,limit:5}});
  assert.equal((await status()).reason,'pending_next_cycle');
  if(late){
    const a=f.state.appOwnedEntryJournal.ledger.attempts[0];
    f.advance(50);
    f.readReceipt({brokerOrderId:a.brokerOrderId,status:'FILLED',side:a.side,quantity:a.quantity,limitCents:a.limitCents,
      filledQuantity:a.quantity,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+50});
    assert.equal((await f.call({type:'privateTicket',event:'READ'})).order.kind,'FILLED');
    f.readReceipt(null);
    const diagnostics=vm.runInContext('workflow.publicStatus().entry',f.context);
    assert.equal(diagnostics.lastSubmission,'execution_uncertain');
    assert.equal(diagnostics.lastReceipt,'filled_receipt');
    assert.equal((await status()).automatic.lastReceipt,'filled_receipt');
    assert.equal(f.clicks(),1);
  }
  const original=structuredClone(f.state.appOwnedEntryJournal);
  const review=f.controller.status().review;
  Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review:scenario==='foreign review'?{...review,id:'foreign'}:review});
  if(scenario==='three binding misses'){
    const pauses=f.events.filter(e=>e.event==='PAUSE').length;
    for(const offset of [6000,7500,9000]){
      f.moveTo(fixture({feed:true,marketAt:end+offset}));
      f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);
      f.state.observationBinding.collectorCommandId++;
      assert.equal((await status()).reason,'pending_next_cycle');
    }
    assert.equal(f.events.filter(e=>e.event==='PAUSE').length,pauses);
  }
  f.moveTo(fixture({feed:true,marketAt:end+(scenario==='three binding misses'?22000:1000)}));
  f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);
  await f.capture();
  const result=await status();
  assert.equal(result.deadline,started.deadline);
  assert.equal(result.remainingCycles,4);
  assert.equal(result.automatic.progress.spentCents,previous.progress.spentCents);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,original.ledger.attempts);
  assert.deepEqual(f.state.appOwnedEntryJournal.contexts,original.contexts);
  assert.equal(f.clicks(),1);
  if(scenario==='foreign review'){
    assert.notEqual(result.automatic.state,'armed');
    assert.notEqual(result.state,'running');
  }else{
    assert.equal(result.state,'running');
    assert.equal(result.automatic.state,'armed');
    const read=(await vm.runInContext('automaticContext()',f.context)).privateReply;
    assert.equal(read.executionBook.activeRun.runId,original.ledger.runs[0].runId);
    assert.equal(read.executionBook.budget.reservedCents,OwnOrders.summarize(original.ledger).reservedCents);
  }
});

for(const fault of ['matching review','different worker','wrong review id','different deadline','missing successor proof','stop']){
  test('Manual deadline confirms only the recovered run after successful continuation: '+fault,async()=>{
    const pauseOrder={kind:'PAUSED',reason:'user_pause'};
    const worker={observerGeneration:'fixture',observerInstanceId:'owned-worker'};
    const f=fixture({feed:true,realWorkflow:true,completionObserved:true,pauseOrder,
      continueManual(control,provider){
        if(!control.priorOrderStart)return Object.assign(provider,{running:true,purpose:'ratings_only'});
        delete provider.manualRatingsPause;
        Object.assign(provider,{running:true,purpose:null,safety:{...worker,state:'healthy',ready:true,incidentId:null}});
        return {...provider,manualEntryContinuation:control.successor};
      }});
    Object.assign(f.provider.safety,worker);
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const start=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true});
    assert.equal(start.state,'running');
    const anchorStart=f.state.observation.window.start,status=()=>f.call({type:'WORKFLOW_STATUS'});
    f.advance(1500);
    Object.assign(f.provider,{running:false,analysisResumePending:true});
    Object.assign(f.provider.safety,{ready:false,state:'paused',incidentId:'capture',dataRecoveryEligible:true,observerGeneration:null});
    assert.equal((await status()).reason,'source_recovery_wait');
    vm.runInContext("observerSocket.readyState=3;connectObserver()",f.context);
    worker.observerGeneration='reconnected';
    Object.assign(f.provider,{running:true,analysisResumePending:false});
    Object.assign(f.provider.safety,{...worker,ready:true,state:'healthy',incidentId:null,dataRecoveryEligible:false});
    f.moveTo(fixture({feed:true,marketAt:Date.parse(anchorStart)+922000}));
    f.state.observation.acquisition.generation='reconnected';
    await f.capture('reconnected');
    assert.equal((await status()).state,'running');
    const reviewId=await f.prepare();
    const reply=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(reply.order.kind,'UNKNOWN');
    assert.equal(reply.executionBook.observedCompletions.length,1);
    const old=f.state.observation,end=Date.parse(old.window.end);
    const safety={...worker,state:'paused',ready:false,incidentId:'held',priorExecutionWindowStart:old.window.start,
      reasons:['execution_uncertain'],ratingsOnlyReady:true,ratingsOnlyMarket:ratingsMarket(f)};
    Object.assign(f.provider,{running:false,safety,manualPauseOriginGeneration:'fixture',manualRatingsPause:{...worker,
      ratingsIncidentId:'held',roundKey:old.roundKey,windowStart:old.window.start,windowEnd:old.window.end,
      anchorStart,deadline:start.deadline,limit:3}});
    assert.equal((await status()).reason,'pending_next_cycle');
    const review=f.controller.status().review;
    Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review});
    f.moveTo(fixture({feed:true,marketAt:end+22000}));
    f.state.observation.acquisition.generation='reconnected';
    safety.ratingsOnlyMarket=ratingsMarket(f);
    const resumed=await status();
    assert.equal(resumed.state,'running');
    assert.equal(resumed.deadline,start.deadline);
    if(fault==='stop')await f.call({type:'WORKFLOW_STOP'});
    if(fault!=='matching review'&&fault!=='wrong review id'){pauseOrder.kind='PAUSED';delete pauseOrder.review;}
    if(fault==='different worker')f.provider.safety.observerInstanceId='other';
    if(fault==='wrong review id')pauseOrder.review={...review,id:'foreign'};
    if(fault==='different deadline')f.provider.analysisSession.deadline=iso(end+1800000);
    f.moveTo(fixture({feed:fault==='missing successor proof'?'dom-only':true,marketAt:Date.parse(start.deadline)+35000}));
    f.provider.running=false;
    Object.assign(f.provider.analysisSession,{phase:'completed',elapsedWindows:3,running:false});
    f.state.observation.acquisition.generation='reconnected';
    await f.capture('reconnected');await status();await new Promise(setImmediate);
    const final=await status();
    assert.equal(f.clicks(),1);
    assert.equal(final.deadline,start.deadline);
    assert.equal(final.automatic.state,'disarmed');
    if(fault==='matching review')assert.equal(final.state,'completed');
    else if(fault==='stop')assert.equal(final.reason,'user_stopped');
    else assert.equal(final.stopPending,true);
  });
}

for(const scenario of ['final','earlier','unrelated review','explicit Stop','different observer','unverified market']){
  test('Manual deadline confirms only this countdown’s recorded completion: '+scenario,async()=>{
    const pauseOrder={kind:'PAUSED',reason:'user_pause'};
    const f=fixture({feed:true,realWorkflow:true,completionObserved:true,pauseOrder});
    const worker={observerGeneration:'fixture',observerInstanceId:'original-manual'};
    Object.assign(f.provider.safety,worker);
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const cycleLimit=scenario==='earlier'?3:1;
    const started=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit,limits:{...limits,roundLimit:cycleLimit},requireStopped:true});
    assert.equal(started.state,'running');
    const reviewId=await f.prepare();
    const result=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(result.order.kind,'UNKNOWN');
    assert.equal(result.executionBook.observedCompletions.length,1);
    const journal=structuredClone(f.state.appOwnedEntryJournal);
    const review=f.controller.status().review;
    Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review:scenario==='unrelated review'?{...review,fingerprint:'wrong'}:review});
    Object.assign(f.provider,{running:false,state:'safety_paused'});
    Object.assign(f.provider.safety,{state:'paused',ready:false,incidentId:'execution',reasons:['execution_uncertain']});
    const status=()=>f.call({type:'WORKFLOW_STATUS'});
    for(const delay of [0,1000,1000,1000,1000,60000]){
      f.advance(delay);await status();await new Promise(setImmediate);
    }
    assert.equal((await status()).stopPending,true);
    if(scenario==='explicit Stop')await f.call({type:'WORKFLOW_STOP'});
    const at=Date.parse(started.deadline)+35000;
    if(scenario==='different observer')f.provider.safety.observerInstanceId='other';
    f.moveTo(fixture({feed:scenario==='unverified market'?'dom-only':true,marketAt:at}));
    Object.assign(f.provider.analysisSession,{phase:'completed',elapsedWindows:cycleLimit});
    await f.capture();await status();await new Promise(setImmediate);
    const final=await status();
    assert.equal(final.remainingCycles,0);assert.equal(final.deadline,started.deadline);
    assert.equal(final.automatic.state,'disarmed');
    if(['final','earlier'].includes(scenario)){
      assert.equal(final.state,'completed',JSON.stringify(final.diagnostic));
      assert.equal(final.reason,'countdown_complete');assert.equal(final.stopPending,false);
    }else if(scenario==='explicit Stop'){
      assert.notEqual(final.reason,'countdown_complete');
    }else assert.equal(final.stopPending,true);
    assert.equal(f.clicks(),1);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,journal.ledger.attempts);
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,1);
  });
}

for(const scenario of ['lost reply','observed completion','late fill','stale successor','pair unavailable','foreign review','disconnected',
  'late pause','wrong session','in flight','explicit Stop','timeout','unpaused','submitting','changed collector']){
  test('Manual final shutdown on the expired ticket: '+scenario,async()=>{
    const pauseOrder={kind:'PAUSED',reason:'user_pause'};
    let finalProbe=false;
    const f=fixture({feed:true,realWorkflow:true,pauseOrder:scenario==='lost reply'?undefined:pauseOrder,lostReply:!['observed completion','late fill'].includes(scenario),
      completionObserved:scenario==='observed completion',nativeStatus:'ACKNOWLEDGED',
      beforeNativePause(){
        if(!finalProbe)return;
        if(scenario==='late pause')f.advance(2000);
        if(scenario==='disconnected')vm.runInContext('observerSocket.readyState=3',f.context);
        if(scenario==='in flight')f.provider.requestInFlight=true;
      }});
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'original-manual'});
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const started=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:1,limits:{...limits,roundLimit:1},requireStopped:true});
    assert.equal(started.state,'running');
    const reviewId=await f.prepare(),reply=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(reply.order.kind,'UNKNOWN');
    const review=f.controller.status().review;
    Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review:scenario==='foreign review'?{...review,id:'other'}:review});
    if(scenario==='unpaused')pauseOrder.paused=false;
    if(scenario==='submitting')pauseOrder.kind='SUBMITTING';
    if(scenario==='late fill'){
      const a=f.state.appOwnedEntryJournal.ledger.attempts[0];
      f.advance(50);
      f.readReceipt({brokerOrderId:a.brokerOrderId,status:'FILLED',side:a.side,quantity:a.quantity,limitCents:a.limitCents,
        filledQuantity:a.quantity,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+50});
      assert.equal((await f.call({type:'privateTicket',event:'READ'})).order.kind,'FILLED');
    }
    const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    assert.equal(attempts[0].state,scenario==='late fill'?'FILLED':'UNKNOWN');
    Object.assign(f.provider,{running:false,state:'safety_paused'});
    Object.assign(f.provider.safety,{state:'paused',ready:false,incidentId:'execution',reasons:['execution_uncertain']});
    const status=()=>f.call({type:'WORKFLOW_STATUS'});
    for(const delay of [0,1000,1000,1000,60000]){
      f.advance(delay);await status();await new Promise(setImmediate);
    }
    assert.equal((await status()).stopPending,true);
    if(scenario==='explicit Stop')await f.call({type:'WORKFLOW_STOP'});
    finalProbe=true;
    if(scenario==='pair unavailable')f.state.collectorReadyCommandId=null;
    if(scenario==='changed collector')f.state.collectorCommandId++;
    if(scenario==='stale successor'){
      f.moveTo(fixture({feed:true,marketAt:Date.parse(started.deadline)+1000}));
      f.advance(35000);
    }else f.advance(Date.parse(started.deadline)-vm.runInContext('Date.now()',f.context)+(scenario==='timeout'?120000:1000));
    Object.assign(f.provider.analysisSession,{phase:'completed',elapsedWindows:1});
    if(scenario==='wrong session')f.provider.analysisSession.limit=2;
    await status();await new Promise(setImmediate);
    const result=await status();
    assert.equal(result.remainingCycles,0);
    assert.equal(result.automatic.state,'disarmed');
    if(['lost reply','observed completion','late fill','stale successor','pair unavailable'].includes(scenario)){
      assert.deepEqual([result.state,result.reason,result.stopPending,result.diagnostic.nativePause],
        ['completed','countdown_complete',false,'acknowledged']);
    }else assert.deepEqual([result.state,result.reason,result.stopPending],['paused','stop_unconfirmed',true]);
    assert.equal(f.clicks(),1);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start').length,1);
  });
}

test('Manual deadline waits for an outstanding COMMIT and never replays the click',async()=>{
  let release,entered;
  const pending=new Promise(resolve=>{release=resolve;}),clicked=new Promise(resolve=>{entered=resolve;});
  const pauseOrder={kind:'PAUSED',reason:'user_pause'};
  const f=fixture({feed:true,realWorkflow:true,pauseOrder,lostReply:true,afterMockNativeClick:()=>{entered();return pending;}});
  Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'original-manual'});
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const started=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:1,limits:{...limits,roundLimit:1},requireStopped:true});
  const reviewId=await f.prepare(),command=f.call({type:'privateTicket',event:'COMMIT',reviewId});
  const status=()=>f.call({type:'WORKFLOW_STATUS'}),pauses=()=>f.events.filter(event=>event.event==='PAUSE').length;
  try{
    await Promise.race([clicked,command]);
    assert.equal(f.clicks(),1);
    const initial=pauses();
    f.advance(Date.parse(started.deadline)-T+1000);
    Object.assign(f.provider.analysisSession,{phase:'completed',elapsedWindows:1});
    assert.equal((await status()).stopPending,true);
    assert.equal(pauses(),initial);
  }finally{release();await command;}
  f.advance(1000);await status();await new Promise(setImmediate);
  const result=await status();
  assert.equal(result.state,'completed');
  assert.equal(result.diagnostic.nativePause,'acknowledged');
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'UNKNOWN');
  assert.equal(f.clicks(),1);
});

async function finalUnknown(options={}){
  const f=fixture({feed:true,realWorkflow:true,completionObserved:true,...options});
  Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:1,limits:{...limits,roundLimit:1},requireStopped:true});
  assert.equal(started.automatic.state,'armed');
  const paused=await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(paused.reason,'execution_uncertain');
  assert.equal(paused.lastSubmissionStage,'execution_uncertain');
  assert.equal(paused.lastReceipt,'completion_unlinked');
  assert.equal(f.clicks(),1);
  const journal=structuredClone(f.state.appOwnedEntryJournal);
  assert.equal(journal.ledger.attempts[0].state,'UNKNOWN');
  assert.equal(f.state.appOwnedEntryEnrollment.observations.length,1);
  Object.assign(f.provider,{running:false,state:'safety_paused'});
  Object.assign(f.provider.safety,{state:'paused',ready:false,incidentId:'final',reasons:['execution_uncertain']});
  const status=()=>f.call({type:'WORKFLOW_STATUS'});
  for(const delay of [0,1000,1000,1000,1000,60000]){
    f.advance(delay);
    const before=await status();
    assert.equal(before.remainingCycles,1);
    assert.notEqual(before.state,'completed');
    await new Promise(setImmediate);
  }
  const end=Date.parse(started.deadline);
  f.advance(end-T-64000);
  Object.assign(f.provider.analysisSession,{phase:'completed'});
  const pauses=()=>f.events.filter(message=>message.event==='PAUSE').length;
  const move=async(offset=1000)=>{
    f.moveTo(fixture({feed:true,marketAt:end+offset}));
    f.provider.analysisSession.elapsedWindows=1;
    await f.capture();
    await status();await new Promise(setImmediate);
    return status();
  };
  return {f,started,paused,journal,pauses,move,status};
}

test('Auto final UNKNOWN stops at the original deadline with fresh containment and no successor entry',async()=>{
  const {f,started,paused,journal,pauses,move}=await finalUnknown();
  const count=pauses();
  const final=await move();
  assert.deepEqual([final.state,final.reason,final.stopPending,final.diagnostic.nativePause],
    ['completed','countdown_complete',false,'acknowledged']);
  assert.equal(pauses(),count+1);
  await f.capture();
  assert.equal(pauses(),count+1);
  assert.equal(final.remainingCycles,0);
  assert.equal(final.deadline,started.deadline);
  assert.equal(final.automatic.state,'disarmed');
  assert.equal(final.automatic.lastSubmissionStage,'execution_uncertain');
  assert.equal(final.automatic.progress.spentCents,paused.progress.spentCents);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,journal.ledger.attempts);
  assert.deepEqual(f.state.appOwnedEntryJournal.contexts,journal.contexts);
  assert.equal(f.clicks(),1);
});

test('Auto final UNKNOWN waits for a delayed successor even after the ledger run closes',async()=>{
  const {f,status,move,journal,pauses}=await finalUnknown({pauseOrder:{kind:'PAUSED',reason:'user_pause'}});
  await vm.runInContext('ownExecution.stopRun({runId:entryEvidenceRun.runId})',f.context);
  assert.ok(f.state.appOwnedEntryJournal.ledger.runs[0].closedAt);
  const count=pauses();
  for(const delay of [0,1000,1000,1000,35000,56000]){
    f.advance(delay);
    const waiting=await status();
    assert.equal(waiting.stopPending,true);
    assert.equal(waiting.remainingCycles,0);
    await new Promise(setImmediate);
  }
  assert.equal(pauses(),count);
  const final=await move(96000);
  assert.equal(final.state,'completed');
  assert.equal(final.stopPending,false);
  assert.equal(pauses(),count+1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,journal.ledger.attempts);
  assert.equal(f.clicks(),1);
});

test('Auto final UNKNOWN keeps a superseding explicit Stop and cannot spend its deadline retry',async()=>{
  const {f,move,pauses}=await finalUnknown();
  const stopped=await f.call({type:'WORKFLOW_STOP'});
  assert.equal(stopped.stopPending,true);
  const count=pauses();
  const final=await move();
  assert.equal(final.state,'stopped');
  assert.equal(final.reason,'user_stopped');
  assert.equal(pauses(),count+1);
  assert.equal(f.clicks(),1);
});

for(const fault of ['review','document','unpaused','submitting','missing','stale','in flight','countdown','collector','late change','timeout']){
  test('Auto final UNKNOWN rejects '+fault+' containment proof',async()=>{
    const pauseOrder={kind:'PAUSED',reason:'user_pause'};
    let checking=false,paused=false;
    const {f,move,pauses,journal}=await finalUnknown({pauseOrder,beforeNativePause(){
      if(!checking)return;
      paused=true;
      if(fault==='stale')f.advance(2000);
      if(fault==='in flight')f.provider.requestInFlight=true;
    },beforeProviderStatus(){
      if(paused&&fault==='late change')f.changes({collectorCommandId:{newValue:2}});
    }});
    const review=f.controller.status().review;
    Object.assign(pauseOrder,{kind:'UNKNOWN',paused:true,review});
    if(fault==='review')pauseOrder.review={...review,id:'foreign'};
    if(fault==='document')pauseOrder.review={...review,binding:{...review.binding,documentId:'foreign'}};
    if(fault==='unpaused')pauseOrder.paused=false;
    if(fault==='submitting')pauseOrder.kind='SUBMITTING';
    if(fault==='missing')delete pauseOrder.review;
    if(fault==='countdown')f.provider.analysisSession.limit=2;
    if(fault==='collector')f.state.collectorCommandId++;
    const count=pauses();
    checking=true;
    const final=await move(fault==='timeout'?120000:1000);
    assert.deepEqual([final.state,final.reason,final.stopPending],['paused','stop_unconfirmed',true]);
    assert.equal(final.automatic.state,'disarmed');
    const attempts=fault==='stale'?3:['countdown','collector','timeout'].includes(fault)?0:1;
    assert.equal(pauses(),count+attempts);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,journal.ledger.attempts);
    assert.equal(f.clicks(),1);
  });
}

test('Auto final UNKNOWN preserves both earlier recoveries through Countdown 3',async()=>{
  const observer={observerGeneration:'fixture',observerInstanceId:'owned-worker'};
  const f=fixture({feed:true,realWorkflow:true,completionObserved:true,continueManual:async(control,provider)=>{
    assert.equal(control.autoContinuation,true);
    return Object.assign(provider,{running:true,purpose:null,autoEntryContinuation:control.successor,
      safety:{...observer,state:'healthy',ready:true,incidentId:null}});
  }});
  Object.assign(f.provider.safety,observer);
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const started=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true});
  const status=()=>f.call({type:'WORKFLOW_STATUS'});
  const anchorStart=f.state.observation.window.start;
  for(let cycle=1;cycle<=3;cycle++){
    const old=f.state.observation;
    const previous=await vm.runInContext('autoSession.tick()',f.context);
    assert.equal(previous.reason,'execution_uncertain');
    assert.equal(f.clicks(),cycle);
    const incidentId='incident-'+cycle;
    const safety={...observer,state:'paused',ready:false,incidentId,reasons:['execution_uncertain'],ratingsOnlyReady:true};
    const pause={...observer,ratingsIncidentId:incidentId,roundKey:old.roundKey,windowStart:old.window.start,
      windowEnd:old.window.end,anchorStart,deadline:started.deadline,limit:3};
    Object.assign(f.provider,{running:false,safety,manualRatingsPause:pause});
    await f.call({type:'privateTicket',event:'PAUSE',origin:'execution_incident',pausedRoundKey:old.roundKey,
      pausedDeadline:started.deadline,expiresAt:Date.parse(old.observedAt)+2000});
    const waiting=await status();
    if(cycle<3)assert.equal(waiting.reason,'pending_next_cycle');
    else {
      assert.equal(waiting.automatic.state,'disarmed');
      assert.equal(waiting.stopPending,true);
      f.provider.analysisSession.phase='completed';
      delete f.provider.manualRatingsPause;
    }
    f.moveTo(fixture({feed:true,marketAt:Date.parse(old.window.end)+35000}));
    f.provider.analysisSession.elapsedWindows=Math.min(3,cycle+1);
    safety.ratingsOnlyMarket=ratingsMarket(f);
    await f.capture();
    const next=await status();
    assert.equal(next.deadline,started.deadline);
    assert.equal(next.remainingCycles,3-cycle);
    assert.equal(next.automatic.state,cycle<3?'armed':'disarmed');
    assert.equal(next.state,cycle<3?'running':'completed');
    assert.equal(next.stopPending,false);
    assert.equal(f.clicks(),cycle);
    if(cycle<3)Object.assign(f.state,{jevRunning:true,safetyState:'healthy'});
  }
  const controls=f.publicRequests.filter(request=>request.url.endsWith('/provider/control')).map(request=>JSON.parse(request.body));
  assert.equal(controls.filter(command=>command.action==='start').length,1);
  assert.equal(controls.filter(command=>command.action==='continue_manual_ratings').length,2);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts.map(attempt=>attempt.state),['UNKNOWN','UNKNOWN','UNKNOWN']);
  assert.equal(f.state.appOwnedEntryEnrollment.observations.length,3);
});

test('concurrent and repeated Observer starts preserve existing Account History and its filter',async()=>{
  const f=fixture({completionObserved:true});await f.ready();
  await f.call({type:'privateTicket',event:'COMMIT',reviewId:await f.prepare()});
  const calls=[],created=[],historyRead=(ids,hints,expand)=>{calls.push(expand);return [];};
  const g=fixture({initialState:journalState(f),historyRead}),tabs=g.context.chrome.tabs;
  const history=await tabs.get(3);
  tabs.query=async()=>[{...history}];
  tabs.create=async options=>{created.push({...options});return {id:9};};
  const start=()=>g.call({type:'OBSERVER_START'});
  for(const url of ['https://robinhood.com/account/history',historyUrl+'&page=2',historyUrl]){
    history.url=url;
    const result=await Promise.all([start(),start()]);
    assert.deepEqual(result.map(r=>r.status),['started','started']);
    await vm.runInContext('historyTask',g.context);
    assert.deepEqual(created,[]);
    assert.equal(history.url,url);
    if(url!==historyUrl)assert.equal(calls.length,0);
  }
  assert.deepEqual(calls,[undefined]);assert.equal(g.clicks(),0);
});
test('activating or repurposing a dedicated tab releases it even if the same ID returns to History',async()=>{
  const f=fixture({completionObserved:true});await f.ready();
  await f.call({type:'privateTicket',event:'COMMIT',reviewId:await f.prepare()});
  for(const change of ['activate','navigate']){
    const g=fixture({initialState:journalState(f),historyRead:()=>[]});
    const {tabs,storage}=g.context.chrome,state={dedicatedHistoryId:3,offeredHistory:1},actions=[];
    storage.session={get:async()=>({...state}),set:async values=>Object.assign(state,values)};
    tabs.create=async options=>actions.push(options);tabs.reload=async id=>actions.push(id);
    tabs.onActivated.fire({tabId:1});tabs.onUpdated.fire(3,{url:historyUrl});
    await new Promise(setImmediate);
    assert.equal(state.dedicatedHistoryId,3);
    if(change==='activate')tabs.onActivated.fire({tabId:3});
    else tabs.onUpdated.fire(3,{url:'https://robinhood.com/account/history?type=stocks'});
    await new Promise(setImmediate);
    assert.equal(state.dedicatedHistoryId,null);assert.equal(state.offeredHistory,1);
    assert.equal((await vm.runInContext('checkPredictHistory(true)',g.context)).status,'history_refresh_deferred');
    assert.deepEqual(actions,[]);assert.equal(g.clicks(),0);
  }
});
test('Start Observer opens only needed Predict history in the background, without collecting while stopped',async()=>{
  const f=fixture({completionObserved:true});await f.ready();
  await f.call({type:'privateTicket',event:'COMMIT',reviewId:await f.prepare()});
  const saved=journalState(f),historyRead=()=>({rows:[],matches:[],corroborated:0});
  const g=fixture({initialState:saved,historyRead}),tabs=g.context.chrome.tabs,created=[];
  const url='https://robinhood.com/account/history?type=eventContracts';
  const ready=async()=>{for(let i=0;i<12;i++)await new Promise(setImmediate);};
  tabs.query=async()=>[{id:4,url:'https://robinhood.com/account/history-other'}];
  tabs.create=async opts=>{created.push({...opts});return {id:3,...opts};};
  g.state.enabled=false;
  historyRead.tick();await ready();assert.equal(created.length,0);
  g.state.enabled=true;
  const journal=structuredClone(g.state.appOwnedEntryJournal);
  const status=await g.call({type:'OBSERVER_START'});await ready();
  assert.equal(status.status,'started');
  assert.deepEqual(created,[{url,active:false,windowId:7}]);
  historyRead.tick();historyRead.tick();await ready();assert.equal(created.length,1);
  g.state.collectorCommandId++;
  tabs.query=async()=>[{id:3,pendingUrl:url,status:'loading'}];
  historyRead.tick();await ready();assert.equal(created.length,1);
  tabs.query=async()=>[{id:3,url,active:false},{id:4,url,active:true}];
  historyRead.tick();await ready();assert.equal(created.length,1);
  assert.equal(g.clicks(),0);assert.deepEqual(g.state.appOwnedEntryJournal,journal);
  assert.equal(g.publicRequests.some(r=>r.url.endsWith('/provider/control')),false);
});
test('no history tab on an empty ledger and no late history opening after Stop',async()=>{
  const f=fixture({completionObserved:true});await f.ready();
  const created=[];f.context.chrome.tabs.create=async opts=>created.push(opts);
  await vm.runInContext('checkPredictHistory(true)',f.context);
  assert.equal(created.length,0);
  await f.call({type:'privateTicket',event:'COMMIT',reviewId:await f.prepare()});
  const g=fixture({initialState:journalState(f),historyRead:()=>[]});
  const tabs=g.context.chrome.tabs;
  tabs.create=async opts=>created.push(opts);
  tabs.query=async()=>{g.state.enabled=false;await g.call({type:'OBSERVER_CANCEL_START'});return [];};
  await vm.runInContext('checkPredictHistory(true)',g.context);
  assert.equal(created.length,0);assert.equal(g.clicks(),0);
});
test('a missing receiver never reloads a formerly visible history route',async()=>{
  const f=fixture({completionObserved:true});await f.ready();
  await f.call({type:'privateTicket',event:'COMMIT',reviewId:await f.prepare()});
  const g=fixture({initialState:journalState(f),historyRead:()=>[]});
  const tabs=g.context.chrome.tabs,refresh=[];
  const tab={id:3,url:'https://robinhood.com/account/history?type=eventContracts',status:'complete',active:true};
  tabs.query=async()=>[tab];tabs.get=async()=>tab;
  tabs.sendMessage=async()=>{throw Error('Receiving end does not exist.');};
  tabs.reload=async id=>refresh.push(id);
  await vm.runInContext('checkPredictHistory(true)',g.context);assert.deepEqual(refresh,[]);
  tab.active=false;
  for(let n=0;n<2;n++)await vm.runInContext('checkPredictHistory(true)',g.context);
  assert.deepEqual(refresh,[]);assert.equal(g.clicks(),0);
});

for(const scenario of ['lostReply','transportLost','completionObserved']){
  test('dispatched '+scenario+' automatically consults History with no second submit or released funds',async()=>{
    const calls=[];
    const f=fixture({[scenario]:true,historyRead:(ids,hints)=>{
      calls.push({ids,hints});
      return {rows:[],corroborated:1,matches:[{index:0,priceCents:hints[0].limit-2,feeCents:2}]};
    }});
    await f.ready();
    const reviewId=await f.prepare();
    await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    for(let i=0;i<10;i++)await new Promise(setImmediate);
    assert.equal(calls.length,1);
    assert.equal(calls[0].ids.length,0);
    const status=await f.call({type:'OWN_POOL_STATUS'});
    assert.equal(status.historyFills.length,1);
    assert.equal(status.historyFills[0].priceCents,calls[0].hints[0].limit-2);
    assert.ok(status.budget.reservedCents>0);
    assert.equal(status.budget.debitedCents,0);
    assert.equal(f.clicks(),1);
  });
}

async function manualPanel(f,page='sidepanel'){
  const html=fs.readFileSync(require.resolve('../extension/'+page+'.html'),'utf8');
  const nodes=new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,{
    value:'',textContent:'',style:{},setAttribute(){},removeAttribute(){},
    addEventListener(event,fn){this[event]=(input={type:event,isTrusted:true,currentTarget:this})=>fn(input);}
  }]));
  const get=id=>nodes.get(id),messages=[];
  nodes.set('entryPeriod',{...get('entryPeriod'),options:[],
    replaceChildren(...options){this.options=options;this.value=options[0]?.value??'';},
    get selectedIndex(){return this.options.findIndex(option=>option.value===this.value);}
  });
  let changed,tick;
  const {Date:Clock,chrome}=f.context;
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/popup.js'),'utf8'),{
    ExportData:require('../extension/export-data.js'),Market:M,PublicRecords:P,OrderSizing:S,Estimates:require('../extension/estimate.js'),
    AutoPolicy:require('../extension/auto-policy.js'),ResearchReview:require('../extension/research-review.js'),
    Proposals:{...Proposals,entryDecision:(p,min,at=Clock.now())=>Proposals.entryDecision(p,min,at)},
    Date:Clock,AbortSignal,setTimeout,clearTimeout,setInterval(fn){tick=fn;},
    navigator:{locks:{async request(_name,action){return action();}}},
    crypto:require('node:crypto').webcrypto,
    Option:function(text,value){this.text=String(text);this.value=String(value);},
    document:{visibilityState:'visible',body:{dataset:{surface:html.match(/data-surface="([^"]+)"/)[1]}},getElementById:get,
      createElement(){return {appendChild(){}};}},
    chrome:{storage:{local:chrome.storage.local,onChanged:{addListener(fn){changed=fn;}}},
      runtime:{...chrome.runtime,async sendMessage(message){
        const request={message:structuredClone(message)};
        messages.push(request);
        request.reply=await f.call(request.message);
        return structuredClone(request.reply);
      }}},
    fetch:async url=>Response.json(url.endsWith('/provider/status')?f.provider:{})
  });
  async function refresh(){
    changed(Object.fromEntries(['observation','spot','observationBinding'].map(key=>[key,{newValue:structuredClone(f.state[key])}])),'local');
    for(let i=0;i<2;i++){tick();await new Promise(setImmediate);}
    if(page==='popup')await get('checkTicket').click();
  }
  await new Promise(setImmediate);
  await refresh();
  return {get,refresh,messages};
}

const splitStart=Date.parse('2026-12-25T04:45:00Z'),splitAt=Date.parse('2026-12-25T04:52:39Z');
async function splitWorker(state='UNKNOWN'){
  const firstSeenAt='2026-12-21T05:17:57.042Z',saved=await pastUnknown(Date.parse(firstSeenAt),'YES');
  const journal=saved.initialState.appOwnedEntryJournal;
  journal.ledger.attempts[0].state=state;
  journal.ledger.attempts[0].contractFingerprint=journal.contexts[0].attempt.contractFingerprint='legacy-entry-identity';
  const f=fixture({...saved,feed:'split',marketAt:splitAt,realWorkflow:true});
  f.state.workflowPreferences={mode:'manual',cycleLimit:3,countdownCycles:3};
  stoppedPriorRun(f);
  const forecast=f.provider.lastForecast;
  Object.assign(f.provider,{state:'configured_stopped',lastForecast:null,estimateValidity:{forecastCurrent:false}});
  Object.assign(f.provider.safety,{observerInstanceId:'owned-worker',persistence:'durable',resumeAvailable:false,
    acknowledged:false,firstSeenAt,priorExecutionWindowStart:saved.priorMarket.start,boundPriorExecution:true,ratingsOnlyMarket:ratingsMarket(f)});
  await f.capture();
  return {f,forecast};
}
for(const state of ['UNKNOWN','DISPATCHED'])test('DEC25 Manual 3 rates the public split market with no ticket or prior entry identity / '+state,async()=>{
  const {f,forecast}=await splitWorker(state),original=structuredClone(f.state.appOwnedEntryJournal);
  assert.equal(f.state.observation.selectedSide,null);
  assert.equal(P.snapshot(f.state.observation,f.state.spot,false,'recording',splitAt).liveUsable,true);
  const {get,refresh,messages}=await manualPanel(f);
  const read=messages.find(r=>r.message.event==='READ').reply;
  assert.equal(read.snapshot.ticket.verified,false);assert.equal(read.snapshot.ticket.reason,'current_market_not_verified');
  assert.equal(read.snapshot.binding,null);assert.equal(read.executionBook.state,'blocked');
  assert.equal(read.executionBook.reason,'own_submission_unresolved');assert.equal(read.executionBook.validatedAt,splitAt);
  await get('workflowStart').click();
  const started=messages.find(r=>r.message.type==='WORKFLOW_START')?.reply;
  assert.equal(started?.state,'running',JSON.stringify(started??get('workflowControlResult').textContent));
  assert.equal(started.purpose,'ratings_only');assert.equal(started.remainingCycles,3);
  assert.equal(started.deadline,iso(splitStart+3*900000));assert.equal(f.provider.lastForecast,null);
  assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body))
    .find(body=>body.action==='start').manualRatingsCountdown,true);
  assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
  for(const event of ['ARM','PREPARE','COMMIT'])
    assert.equal((await f.call({type:'privateTicket',event})).order.reason,'own_submission_unresolved');
  Object.assign(f.provider,{lastForecast:forecast,state:'running',estimateValidity:{forecastCurrent:true}});
  for(let cycle=0;cycle<3;cycle++){
    if(cycle)f.moveTo(fixture({feed:'split',marketAt:splitAt+cycle*900000}));
    f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);
    await f.capture();await refresh();
    const status=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(status.remainingCycles,3-cycle);assert.equal(status.purpose,'ratings_only');
    assert.equal(status.automatic.state,'disarmed');assert.equal(status.entryRecoveryPending,undefined);
    for(const side of ['yes','no']){
      assert.match(get(side+'ActionStrength').textContent,/^([1-9]|10)$/);
      assert.equal(get(side+'SelectBUY').disabled,true);
    }
  }
  f.advance(splitStart+900000-splitAt);
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).remainingCycles,0);await new Promise(setImmediate);
  assert.equal(f.provider.running,false);assert.equal(f.provider.safety.acknowledged,false);
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
  assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  assert.deepEqual(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action),['start','stop']);
});

async function splitWithHeldBudget(state='UNKNOWN'){
  const {f}=await splitWorker(state);
  const ledger=f.state.appOwnedEntryJournal.ledger;
  ledger.declaredCapCents=ledger.attempts[0].reservedCents-1;
  f.broker.binding={tabId:1,documentId:'doc-1',collectorCommandId:1,roundKey:ledger.attempts[0].roundKey,
    sourceUrl:ledger.attempts[0].sourceUrl,contractFingerprint:ledger.attempts[0].contractFingerprint};
  return f;
}
for(const state of ['UNKNOWN','DISPATCHED'])test('DEC25 moving public pair rates with a mismatched native binding and a prior cap hold / '+state,async()=>{
  const f=await splitWithHeldBudget(state),original=structuredClone(f.state.appOwnedEntryJournal);
  const {get,messages}=await manualPanel(f),read=messages.find(r=>r.message.event==='READ').reply;
  assert.equal(read.snapshot.ticket.verified,false);assert.equal(read.executionBook.state,'blocked');
  assert.equal(read.executionBook.validatedAt,splitAt);assert.equal(read.executionBook.currentRound.roundKey,f.state.observation.roundKey);
  assert.notEqual(read.snapshot.binding.roundKey,read.executionBook.currentRound.roundKey);
  const send=f.context.fetch;
  let advances=0;
  f.context.fetch=async(url,...args)=>{
    if(url.endsWith('/provider/status')||url.endsWith('/provider/settings')){
      f.moveTo(fixture({feed:'split',marketAt:splitAt+250*++advances}));
      f.provider.lastForecast=null;
      await f.capture();
      f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);
    }
    return send(url,...args);
  };
  await get('workflowStart').click();
  const start=messages.find(r=>r.message.type==='WORKFLOW_START').reply;
  assert.equal(start.state,'running',JSON.stringify(start));
  assert.ok(advances>=2);assert.equal(start.purpose,'ratings_only');assert.equal(start.remainingCycles,3);
  assert.equal(start.deadline,iso(splitStart+3*900000));assert.equal(start.automatic.state,'disarmed');
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).entryRecoveryPending,undefined);
  assert.equal((await f.call({type:'AUTO_ARM',limits})).canArm,false);
  for(const event of ['ARM','PREPARE','COMMIT'])
    assert.equal((await f.call({type:'privateTicket',event})).order.reason,'own_submission_unresolved');
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  assert.deepEqual(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action),['start','stop']);
});
test('DEC25 a blocked budget never grants entry, Auto, or analysis with unverified exposure',async()=>{
  for(const fault of ['unbound','current','live permit','reserved','private command','wrong market','Auto']){
    const f=await splitWithHeldBudget(fault==='reserved'?'RESERVED':'DISPATCHED'),safety=f.provider.safety;
    if(fault==='reserved')f.state.appOwnedEntryJournal.contexts[0].attempt.expiresAt=splitAt+1;
    if(fault==='unbound')delete safety.boundPriorExecution;
    if(fault==='current'){safety.firstSeenAt=iso(splitAt);safety.priorExecutionWindowStart=iso(splitStart);}
    if(fault==='live permit')f.state.appOwnedEntryJournal.contexts[0].attempt.expiresAt=splitAt+1;
    if(fault==='private command')vm.runInContext("privateRequests.add({event:'COMMIT'})",f.context);
    if(fault==='wrong market')safety.ratingsOnlyMarket.exchangeContractId='different';
    const result=await f.call({...targetRequest,mode:fault==='Auto'?'auto':'manual'});
    assert.notEqual(result.state,'running',fault);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')||r.url.endsWith('/safety/prior-order-start')),false,fault);
    assert.equal(f.writes.length,0);assert.equal(f.clicks(),0);
  }
});

test('DEC25 cycle boundary separates one Manual Jev countdown from a prior spending hold',async()=>{
  const f=await splitWithHeldBudget('DISPATCHED'),safety=f.provider.safety;
  const original=structuredClone(f.state.appOwnedEntryJournal);
  const controls=()=>f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action);
  Object.assign(safety,{firstSeenAt:iso(splitAt),priorExecutionWindowStart:iso(splitStart)});
  const refused=await f.call(targetRequest);
  assert.equal(refused.reason,'execution_uncertain');
  assert.equal(refused.setupStatus.entryDiagnosticReason,'promotion_scope_history');
  assert.deepEqual(controls(),[]);
  const next=fixture({feed:'split',marketAt:splitAt+900000});
  f.moveTo(next);
  // No provider session was started in the refused window. A new one anchors on this capture.
  f.provider.analysisSession=structuredClone(next.provider.analysisSession);
  f.provider.lastForecast=null;
  safety.ratingsOnlyMarket=ratingsMarket(f);
  await f.capture();
  const [one,two]=await Promise.all([f.call(targetRequest),f.call(targetRequest)]);
  for(const start of [one,two,await f.call(targetRequest)]){
    assert.equal(start.state,'running',start.reason);assert.equal(start.purpose,'ratings_only');
    assert.equal(start.remainingCycles,3);assert.equal(start.deadline,iso(splitStart+4*900000));
  }
  assert.deepEqual(controls(),['start']);
  assert.equal((await f.call({type:'WORKFLOW_STOP'})).reason,'user_stopped');
  assert.deepEqual(controls(),['start','stop']);
  assert.deepEqual(f.state.appOwnedEntryJournal,original);
  assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
  assert.equal(f.clicks(),0);
});
test('DEC25 Manual reports which prerequisite stopped ratings without exposing a private record',async()=>{
  for(const [failure,reason] of [['busy','provider_busy'],['stale','current_market_unverified'],['permit','promotion_scope_history']]){
    const {f}=await splitWorker('DISPATCHED');
    if(failure==='busy')f.provider.requestInFlight=true;
    if(failure==='stale')f.provider.safety.ratingsOnlyMarket.capturedAt=iso(splitAt-5000);
    if(failure==='permit')f.state.appOwnedEntryJournal.contexts[0].attempt.expiresAt=splitAt+1;
    const result=await f.call(targetRequest);
    assert.equal(result.reason,'execution_uncertain');
    assert.equal(result.setupStatus.entryDiagnosticReason,reason,failure);
    assert.equal(vm.runInContext('observerWorkflowStatus().entry.reason',f.context),reason);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')),false);
    assert.equal(f.clicks(),0);
  }
});

for(const cap of ['available','held'])test('DEC25 isolated Manual ratings can outlive an expired reservation / '+cap,async()=>{
  const {f,forecast}=await splitWorker('RESERVED');
  const journal=f.state.appOwnedEntryJournal;
  if(cap==='held')journal.ledger.declaredCapCents=journal.ledger.attempts[0].reservedCents-1;
  const original=structuredClone(journal);
  const {get,refresh,messages}=await manualPanel(f);
  await get('workflowStart').click();
  const started=messages.find(r=>r.message.type==='WORKFLOW_START').reply;
  assert.equal(started.state,'running',started.setupStatus?.entryDiagnosticReason);
  assert.equal(started.purpose,'ratings_only');assert.equal(started.remainingCycles,3);
  Object.assign(f.provider,{lastForecast:forecast,state:'running',estimateValidity:{forecastCurrent:true}});
  for(let n=0;n<3;n++){
    if(n)f.moveTo(fixture({feed:'split',marketAt:splitAt+n*900000}));
    f.provider.safety.ratingsOnlyMarket=ratingsMarket(f);
    await f.capture();await refresh();
    const current=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(current.remainingCycles,3-n);assert.equal(current.automatic.state,'disarmed');
    assert.equal(current.purpose,'ratings_only');assert.equal(current.entryRecoveryPending,undefined);
    for(const side of ['yes','no']){
      assert.match(get(side+'ActionStrength').textContent,/^([1-9]|10)$/);
      assert.equal(get(side+'SelectBUY').disabled,true);
    }
    for(const event of ['ARM','PREPARE','COMMIT'])
      assert.equal((await f.call({type:'privateTicket',event})).order.reason,'own_submission_unresolved');
  }
  f.advance(splitStart+900000-splitAt);
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).remainingCycles,0);await new Promise(setImmediate);
  assert.equal(f.provider.running,false);assert.equal(f.provider.safety.acknowledged,false);
  assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
  assert.equal(f.publicRequests.some(r=>r.url.endsWith('/safety/prior-order-start')),false);
  assert.deepEqual(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')).map(r=>JSON.parse(r.body).action),['start','stop']);
});

test('DEC25 isolated Manual rejects an unbound, active or changed reservation and never arms Auto',async()=>{
  for(const fault of ['active','changed','unbound','Auto','Stop']){
    const {f}=await splitWorker('RESERVED');
    const journal=f.state.appOwnedEntryJournal;
    if(fault==='active')journal.ledger.runs[0].closedAt=null;
    if(fault==='unbound')delete f.provider.safety.boundPriorExecution;
    const send=f.context.fetch;
    f.context.fetch=async(url,...args)=>{
      if(url.endsWith('/provider/settings')){
        if(fault==='changed')journal.contexts[0].attempt.expiresAt=splitAt+1;
        if(fault==='Stop')await f.call({type:'WORKFLOW_STOP'});
      }
      return send(url,...args);
    };
    const start=await f.call({...targetRequest,mode:fault==='Auto'?'auto':'manual'});
    assert.notEqual(start.state,'running',fault);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='start'),false,fault);
    assert.equal(f.provider.safety.acknowledged,false);assert.equal(f.clicks(),0);
    assert.equal(journal.ledger.attempts[0].state,'RESERVED');
  }
});

test('DEC25 Manual split analysis refuses missing, stale, conflicting, current or in-flight evidence',async()=>{
  for(const fault of ['unbound','missing incident time','acknowledged','missing pair','expired','conflict','current','live permit','reserved','Auto']){
    const {f}=await splitWorker(fault==='reserved'?'RESERVED':'DISPATCHED'),safety=f.provider.safety;
    if(fault==='reserved')f.state.appOwnedEntryJournal.contexts[0].attempt.expiresAt=splitAt+1;
    if(fault==='unbound')delete safety.boundPriorExecution;
    if(fault==='missing incident time')delete safety.firstSeenAt;
    if(fault==='acknowledged')safety.acknowledged=true;
    if(fault==='missing pair')delete safety.ratingsOnlyMarket;
    if(fault==='expired')safety.ratingsOnlyMarket.capturedAt=iso(splitAt-5000);
    if(fault==='conflict')safety.ratingsOnlyMarket.exchangeContractId='another-instrument';
    if(fault==='current'){safety.firstSeenAt=iso(splitAt);safety.priorExecutionWindowStart=iso(splitStart);}
    if(fault==='live permit')f.state.appOwnedEntryJournal.contexts[0].attempt.expiresAt=splitAt+1;
    const original=structuredClone(f.state.appOwnedEntryJournal);
    const reply=await f.call({...targetRequest,mode:fault==='Auto'?'auto':'manual'});
    assert.equal(reply.reason,'execution_uncertain',fault);
    assert.equal(f.publicRequests.some(r=>r.url.endsWith('/provider/control')),false,fault);
    assert.deepEqual(f.state.appOwnedEntryJournal,original);assert.equal(f.clicks(),0);
  }
});

async function manualWorker(minRating=5,cap=500,options={}){
  const f=fixture({feed:true,realWorkflow:true,...options});
  await f.capture();
  const budget=await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:cap});
  assert.equal(budget.state,'ready');
  const start=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits:{...limits,minRating,maxSpendCents:cap}});
  assert.equal(start.state,'running',JSON.stringify(start));
  return f;
}

test('PMAI-12 Manual panel rejects a 60-cent NO ask even with a strong forecast and no verified payouts',async()=>{
  const f=await manualWorker();
  f.offer('NO',60);
  const {get,messages}=await manualPanel(f);
  assert.equal(get('noSelectBUY').disabled,true);
  assert.match(get('noActionReason').textContent,/^Ask 60¢ exceeds the 45¢ maximum for a positive edge after fees\. 3\/10 entry EV/);
  assert.equal(messages.some(x=>x.message.event==='PREPARE'),false);
  assert.equal(f.clicks(),0);
});

for(const page of ['sidepanel','popup'])for(const side of ['YES','NO'])
test(`PMAI-12 Manual panel redraws a stale ${side} click in ${page} before the next poll`,async()=>{
  const f=await manualWorker();
  f.offer(side);
  const {get,messages}=await manualPanel(f,page);
  const prefix=side.toLowerCase(),button=get(prefix+'SelectBUY'),status=get(prefix+'FillState');
  assert.equal(button.disabled,false);
  assert.match(status.textContent,/Fill eligible/);
  const before=messages.length;
  f.advance(3000);
  await button.click();
  assert.equal(messages.length,before);
  assert.equal(f.clicks(),0);
  assert.match(status.textContent,/Fill blocked · run status unverified/);
  assert.equal(button.disabled,true);
});

for(const [first,lostReply] of [['YES',false],['NO',false],['YES',true],['NO',true]]){
  const sides=first==='YES'?['YES','NO','NO']:['NO','YES','NO','NO'];
  test(`PMAI-12 Manual panel ${sides.join(' then ')} on one run after ${lostReply?'UNKNOWN':'FILLED'}`,async()=>{
    const f=await manualWorker(5,500,{lostReply});
    const started=await f.call({type:'WORKFLOW_STATUS'});
    const panel=await manualPanel(f);
    const prior=[];
    for(const [index,side] of sides.entries()){
      if(index){
        const old=f.state.observation;
        f.moveTo(fixture({feed:true,marketAt:Date.parse(old.window.end)+1000}));
        f.changes({observation:{oldValue:old,newValue:f.state.observation}});
        await f.capture();
      }
      const {roundKey}=f.state.observation;
      const current=await f.call({type:'WORKFLOW_STATUS'});
      assert.equal(current.state,'running');
      assert.equal(current.remainingCycles,5-index);
      assert.equal(current.deadline,started.deadline);
      assert.equal(current.automatic.state,'disarmed');
      f.offer(side);
      f.broker.ticket={verified:true,quantity:1,limitCents:40,feesCents:2};
      await panel.refresh();
      const button=panel.get(side.toLowerCase()+'SelectBUY'),other=side==='YES'?'no':'yes';
      assert.equal(button.disabled,false);
      assert.equal(panel.get(other+'SelectBUY').disabled,true);
      const maximum=other==='no'?10:5;
      assert.ok(panel.get(other+'ActionReason').textContent.startsWith(
        'Ask 60¢ exceeds the '+maximum+'¢ maximum for a positive edge after fees. 1/10 entry EV'));
      assert.equal(f.clicks(),index);
      const before=panel.messages.length;
      await button.click({type:'click',isTrusted:false});
      assert.equal(panel.messages.length,before);
      assert.equal(f.clicks(),index);
      await Promise.all([button.click(),button.click()]);
      const steps=panel.messages.slice(before).filter(x=>x.message.event);
      assert.deepEqual(steps.map(x=>x.message.event),['PAUSE','READ','PREPARE','COMMIT']);
      const [,read,prepare,commit]=steps;
      assert.equal(read.reply.snapshot.ticket.verified,true);
      assert.equal(prepare.reply.order.kind,'REVIEW_READY');
      const review=prepare.reply.order.review;
      assert.equal(review.verified,true);
      assert.equal(review.side,side);
      assert.equal(review.binding.roundKey,roundKey);
      assert.equal(commit.message.reviewId,review.id);
      assert.equal(commit.reply.order.kind,lostReply?'UNKNOWN':'FILLED');
      const {ledger}=f.state.appOwnedEntryJournal;
      assert.equal(ledger.runs.length,1);
      assert.deepEqual(ledger.attempts.slice(0,-1),prior);
      const attempt=ledger.attempts.at(-1);
      assert.equal(attempt.reviewId,review.id);
      assert.equal(attempt.roundKey,roundKey);
      assert.equal(attempt.side,side);
      assert.equal(attempt.state,lostReply?'UNKNOWN':'FILLED');
      prior.push(structuredClone(attempt));
      f.offer(other.toUpperCase(),6);
      await panel.refresh();
      if(lostReply)assert.equal(panel.get(other+'ActionStrength').textContent,'10');
      else{
        assert.equal(f.provider.state,'entry_analysis_paused');
        assert.equal(f.provider.entryAnalysisPause.roundKey,roundKey);
        assert.equal(f.provider.lastForecast,null);
      }
      for(const prefix of ['yes','no'])assert.equal(panel.get(prefix+'SelectBUY').disabled,true);
      await f.call(commit.message);
      assert.equal(f.clicks(),index+1);
    }
    assert.equal(f.events.filter(m=>m.event==='COMMIT').length,sides.length);
  });
}

for(const side of ['YES','NO'])test('PMAI-12 Manual panel retains a lost receipt across storage restart before '+side,async()=>{
  const saved=await pastUnknown(T,side==='YES'?'NO':'YES');
  const prior=saved.initialState.appOwnedEntryJournal;
  const f=fixture({...saved,feed:true,realWorkflow:true,offset:900000});
  stoppedPriorRun(f);
  await f.capture();
  const panel=await manualPanel(f);
  for(const key of ['yes','no'])assert.equal(panel.get(key+'SelectBUY').disabled,true);
  assert.equal(f.clicks(),0);
  const started=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:5,limits,requireStopped:true});
  assert.equal(started.state,'running');
  f.offer(side);
  await panel.refresh();
  const button=panel.get(side.toLowerCase()+'SelectBUY');
  assert.equal(button.disabled,false,panel.get(side.toLowerCase()+'FillState').textContent);
  await button.click();
  assert.equal(f.clicks(),1);
  const {ledger,contexts}=f.state.appOwnedEntryJournal;
  assert.deepEqual(contexts[0],prior.contexts[0]);
  assert.deepEqual(ledger.attempts[0],prior.ledger.attempts[0]);
  assert.equal(OwnOrders.summarize(ledger).reservedCents,prior.ledger.attempts[0].reservedCents);
  assert.equal(ledger.attempts[1].side,side);
  assert.equal(ledger.attempts[1].state,'FILLED');
});

for(const [minimum,cap] of [[5,500],[6,500],[6,36]]){
  test(`PMAI-12 Manual panel evaluates each side at minimum ${minimum} with ${cap} cents`,async()=>{
    const f=await manualWorker(minimum,cap);
    const panel=await manualPanel(f);
    for(const [side,probabilityYes,score] of [['YES',.47,5],['NO',.53,5],['YES',.50,6],['NO',.50,6]]){
      f.offer(side,36,probabilityYes);
      await panel.refresh();
      const key=side.toLowerCase(),reason=panel.get(key+'ActionReason').textContent;
      assert.equal(panel.get(key+'ActionStrength').textContent,String(score));
      assert.equal(panel.get(key+'SelectBUY').disabled,cap===36||score<minimum);
      assert.match(reason,cap===36?/declared cap exceeded/:score<minimum?/strength below entry threshold/:/^Eligible/);
      if(cap!==36)assert.match(panel.get(key+'Candidate').textContent,score<minimum?/Not recommended/:/Recommended/);
      assert.equal(panel.get(side==='YES'?'noSelectBUY':'yesSelectBUY').disabled,true);
    }
    assert.equal(f.clicks(),0);
  });
}

for(const side of ['YES','NO'])test('PMAI-12 Manual panel checks '+side+' ticket identity and changed Review',async()=>{
  const other=side==='YES'?'NO':'YES',key=side.toLowerCase();
  const f=await manualWorker(5,500,{reviewChange:{side:other}});
  f.offer(side);
  const {get,refresh,messages}=await manualPanel(f);
  const button=get(key+'SelectBUY');
  assert.equal(button.disabled,false);
  f.broker.ticket={verified:false,reason:'ticket_contract_identity'};
  await button.click();
  assert.match(get(key+'FillState').textContent,/stopped during ticket check.*No final click/);
  assert.equal(messages.some(x=>x.message.event==='PREPARE'),false);
  delete f.broker.ticket;
  await refresh();
  assert.equal(button.disabled,false);
  await button.click();
  assert.equal(messages.find(x=>x.message.event==='PREPARE').reply.order.kind,'REVIEW_READY');
  assert.equal(messages.find(x=>x.message.event==='COMMIT').reply.order.reason,'review_changed');
  assert.equal(f.clicks(),0);
});

for(const reading of [false,true])
for(const side of ['YES','NO'])test('PMAI-12 Manual panel refuses a late '+side+' quote with a current forecast and workflow'+(reading?' during a private read':''),async()=>{
  const f=await manualWorker();
  f.offer(side);f.provider.lastForecast.expiresAt=iso(T+10000);
  const {get,refresh,messages}=await manualPanel(f);
  f.advance(2500);
  const pending=Promise.withResolvers(),call=f.call;
  let deferred=false;
  if(reading)f.call=async message=>{
    if(message.event==='READ'){deferred=true;await pending.promise;}
    return call(message);
  };
  await refresh();
  assert.equal(deferred,reading);
  const key=side.toLowerCase(),button=get(key+'SelectBUY');
  assert.equal(button.disabled,false,get(key+'ActionReason').textContent);
  f.advance(2500);
  try{await button.click();}finally{pending.resolve();}
  assert.match(get(key+'ActionReason').textContent,/fresh observed quote required/);
  assert.equal(button.disabled,true);
  assert.equal(messages.some(x=>x.message.event==='PREPARE'),false);
  assert.equal(f.clicks(),0);
});

for(const side of ['YES','NO'])for(const scenario of ['filled','pending','compact','wrong ID','changed document','Stop','timeout','write failure']){
  test('Manual delayed '+side+' receipt after 39 seconds, '+scenario,async()=>{
    const known=['pending','wrong ID'].includes(scenario);
    const f=fixture({nativeStatus:'PENDING',feed:true,realWorkflow:true});
    f.offer(side);await f.ready();
    const reviewId=await f.prepare({side}),tabs=f.context.chrome.tabs,original=tabs.sendMessage;
    const continuation=Promise.withResolvers(),dismissals=[];
    let binding,permit,watches=0;
    tabs.sendMessage=async(tab,message)=>{
      if(message.type==='observeOwnedCompletion'){watches++;return continuation.promise;}
      if(message.type==='dismissOwnedCompletion'){
        dismissals.push({proof:message.proof,attempt:structuredClone(f.state.appOwnedEntryJournal.ledger.attempts[0])});
        return {dismissed:true};
      }
      const reply=await original(tab,message);
      if(message.event==='COMMIT'){
        binding=reply.snapshot.binding;permit=message.ownPermit;
        if(!known)delete reply.order.nativeOutcome.receipt;
        reply.order.nativeOutcome.observationPending=true;
      }
      return reply;
    };
    const initial=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(initial.order.kind,known?'PENDING':'AWAITING_RECEIPT');
    assert.ok(permit.expiresAt<=T+2000);
    assert.equal(watches,1);
    for(let i=0;i<3;i++){
      f.advance(1000);
      assert.equal((await f.call({type:'privateTicket',event:'READ'})).order.kind,initial.order.kind);
      assert.equal((await f.call({type:'WORKFLOW_STATUS'})).state,'running');
    }
    if(scenario==='Stop')await f.call({type:'WORKFLOW_STOP'});
    if(scenario==='write failure'){
      const local=f.context.chrome.storage.local,write=local.set;
      local.set=value=>{if(value.appOwnedEntryJournal?.contexts[0]?.receipt)throw Error('write failed');return write(value);};
    }
    f.advance(scenario==='timeout'?70000:36000);
    const at=T+39000,receipt={brokerOrderId:scenario==='wrong ID'?'other':'own-broker-1',status:'FILLED',side,
      quantity:permit.quantity,limitCents:permit.limitCents,filledQuantity:permit.quantity,remainingQuantity:0,
      observedAt:at,receivedAt:at,sourceUpdatedAt:at,feeCents:2,feeUnit:'cents'};
    const completion={attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId,generation:permit.binding.generation,
      observedAt:at,priceCents:permit.limitCents};
    continuation.resolve({binding:{...binding,...(scenario==='changed document'?{documentId:'other'}:{})},
      attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId,generation:permit.binding.generation,
      donePending:true,...(scenario==='compact'?{completion}:{receipt})});
    await new Promise(setImmediate);
    const accepted=['filled','pending','compact'].includes(scenario);
    for(let i=0;i<2;i++)await f.call({type:'privateTicket',event:'READ'});
    assert.equal(watches,1);assert.equal(f.clicks(),1);
    assert.equal(dismissals.length,accepted?1:0);
    if(accepted){
      const {attempt,proof}=dismissals[0];
      assert.equal(proof.attemptId,permit.attemptId);
      assert.equal(attempt.state,scenario==='compact'?'UNKNOWN':'FILLED');
      if(scenario==='compact'){
        assert.equal(attempt.brokerOrderId,null);
        assert.equal(attempt.reservedCents,permit.quantity*permit.limitCents+2);
        assert.equal(f.state.appOwnedEntryEnrollment.observations[0].observedAt,at);
      }else assert.equal(attempt.receiptSequence,known?2:1);
    }else assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].filledQuantity,0);
  });
}

test('Manual delayed receipt callback timeout keeps the original dispatch reserved and surfaces UNKNOWN',async()=>{
  const f=fixture({realWorkflow:true,feed:true});await f.ready();
  const reviewId=await f.prepare(),tabs=f.context.chrome.tabs,original=tabs.sendMessage,clock=f.context.setTimeout;
  let expire,watches=0;
  f.context.setTimeout=(run,ms)=>{
    if(ms===60000){expire=run;return 0;}
    return clock(run,ms);
  };
  tabs.sendMessage=async(tab,message)=>{
    if(message.type==='observeOwnedCompletion'){watches++;return new Promise(()=>{});}
    const response=await original(tab,message);
    if(message.event==='COMMIT')response.order.nativeOutcome={clicked:true,observationPending:true};
    return response;
  };
  const commit={type:'privateTicket',event:'COMMIT',reviewId};
  assert.equal((await f.call(commit)).order.kind,'AWAITING_RECEIPT');
  assert.equal((await f.call(commit)).status.reason,'native_order_pending');
  f.advance(60000);expire();await new Promise(setImmediate);
  const result=await f.call({type:'privateTicket',event:'READ'});
  assert.equal(result.order.kind,'UNKNOWN');
  assert.equal(result.order.reason,'own_submission_unresolved');
  const attempt=f.state.appOwnedEntryJournal.ledger.attempts[0];
  assert.equal(attempt.state,'DISPATCHED');
  assert.equal(attempt.reservedCents,attempt.limitCents*attempt.quantity+2);
  assert.equal(watches,1);assert.equal(f.clicks(),1);
});

test('Manual final shutdown after receipt timeout preserves the dispatch and its reservation',async()=>{
  const f=fixture({feed:true,realWorkflow:true,nativeStatus:'PENDING'});
  Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'original-manual'});
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const started=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:1,limits:{...limits,roundLimit:1},requireStopped:true});
  assert.equal(started.state,'running');
  const reviewId=await f.prepare(),tabs=f.context.chrome.tabs,original=tabs.sendMessage;
  const continuation=Promise.withResolvers();
  tabs.sendMessage=async(tab,message)=>{
    if(message.type==='observeOwnedCompletion')return continuation.promise;
    const reply=await original(tab,message);
    if(message.event==='COMMIT')reply.order.nativeOutcome={clicked:true,observationPending:true};
    return reply;
  };
  const initial=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(initial.order.kind,'AWAITING_RECEIPT');
  f.advance(61000);continuation.resolve(null);await new Promise(setImmediate);
  assert.equal((await f.call({type:'privateTicket',event:'READ'})).order.kind,'UNKNOWN');
  const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  assert.equal(attempts[0].state,'DISPATCHED');
  assert.equal(attempts[0].reservedCents,attempts[0].limitCents*attempts[0].quantity+2);
  const status=()=>f.call({type:'WORKFLOW_STATUS'});
  Object.assign(f.provider,{running:false,state:'safety_paused'});
  Object.assign(f.provider.safety,{state:'paused',ready:false,incidentId:'execution',reasons:['execution_uncertain']});
  for(const delay of [0,1000,1000,1000,60000]){f.advance(delay);await status();await new Promise(setImmediate);}
  assert.equal((await status()).stopPending,true);
  f.advance(Date.parse(started.deadline)-vm.runInContext('Date.now()',f.context)+1000);
  Object.assign(f.provider.analysisSession,{phase:'completed',elapsedWindows:1});
  await status();await new Promise(setImmediate);
  const end=await status();
  assert.equal(f.clicks(),1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
  assert.deepEqual([end.state,end.remainingCycles,end.stopPending,end.diagnostic.nativePause],
    ['completed',0,false,'acknowledged']);
});

for(const target of [false,true])test(target?'APPROVED target Manual revalidates after an expired receipt watch in round two'
  :'Manual delayed timeout in round two permits ratings only on the verified third market',async()=>{
  let resumes=0;
  const feed=target?'target':true;
  const f=fixture({feed,marketAt:target?targetStart+60000:T,realWorkflow:true,completionObserved:true,continueManual(control,provider){
    if(target){
      resumes++;
      assert.equal(control.priorOrderStart?.currentEntryAudit?.schema,'manual-current-entry-audit/v1');
      delete provider.manualRatingsPause;
      return Object.assign(provider,{running:true,purpose:null,manualEntryContinuation:control.successor,
        safety:{...worker,state:'healthy',ready:true,incidentId:null}});
    }
    assert.equal(control.priorOrderStart,undefined);resumes++;
    return Object.assign(provider,{running:true,purpose:'ratings_only'});
  }});
  const worker={observerGeneration:'fixture',observerInstanceId:'owned-worker'};
  Object.assign(f.provider.safety,worker);f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const start=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true});
  const anchorStart=f.state.observation.window.start,status=()=>f.call({type:'WORKFLOW_STATUS'});
  f.moveTo(fixture({feed,marketAt:Date.parse(anchorStart)+922000}));await f.capture();
  assert.equal((await status()).state,'running');
  const reviewId=await f.prepare(),tabs=f.context.chrome.tabs,original=tabs.sendMessage;
  const continuation=Promise.withResolvers();
  tabs.sendMessage=async(tab,message)=>{
    if(message.type==='observeOwnedCompletion')return continuation.promise;
    const reply=await original(tab,message);
    if(message.event==='COMMIT')reply.order.nativeOutcome={clicked:true,observationPending:true};
    return reply;
  };
  const initial=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
  assert.equal(initial.order.kind,'AWAITING_RECEIPT');
  const book=()=>vm.runInContext('ownExecution.readBook(null,null,{includeHistory:true})',f.context);
  const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
  assert.equal((await book()).historyComparisons.length,0);
  f.advance(61000);continuation.resolve(null);await new Promise(setImmediate);
  assert.equal((await f.call({type:'privateTicket',event:'READ'})).order.kind,'UNKNOWN');
  const h=await book();
  const old=f.state.observation,end=Date.parse(old.window.end);
  const safety={...worker,state:'paused',ready:false,incidentId:'held',priorExecutionWindowStart:old.window.start,
    reasons:['execution_uncertain','capture_unpaired'],ratingsOnlyReady:false};
  Object.assign(f.provider,{running:false,safety,manualPauseAwaitingPair:true,manualRatingsPause:{...worker,ratingsIncidentId:'held',
    roundKey:old.roundKey,windowStart:old.window.start,windowEnd:old.window.end,anchorStart,deadline:start.deadline,limit:3}});
  assert.equal((await status()).reason,'pending_next_cycle');
  assert.equal(resumes,0);
  for(const delta of [22000,24000,26000,28000]){
    f.moveTo(fixture({feed,marketAt:end+delta}));
    if(target)targetSuccessor(f,'NO',old.window.start);
    safety.ratingsOnlyReady=true;safety.ratingsOnlyMarket=ratingsMarket(f);
    if((await status()).state==='running')break;
  }
  const result=await status();
  assert.equal(result.state,'running',JSON.stringify(result));
  assert.equal(result.purpose,target?undefined:'ratings_only',JSON.stringify(result));assert.equal(result.deadline,start.deadline);
  assert.equal(result.remainingCycles,1);assert.equal(resumes,1);assert.equal(h.historyComparisons.length,1);
  assert.equal(result.automatic.state,'disarmed');assert.equal(f.clicks(),1);
  assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
  if(target){
    assert.equal(attempts[0].state,'DISPATCHED');
    f.offer('NO');
    assert.ok(await f.prepare({side:'NO'}));
    assert.equal(f.clicks(),1);
  }
});

for(const card of ['expired final','successor','expired original','unverified final','wrong generation','intervening quarter']){
  test('Manual deadline after a first-round fill with '+card+' displayed',async()=>{
    const f=fixture({feed:true,realWorkflow:true,pauseOrder:{kind:'PAUSED',reason:'user_pause'}});
    Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
    f.provider.estimateValidity={forecastCurrent:true};
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const start=await f.call({type:'WORKFLOW_START',mode:'manual',cycleLimit:3,limits:{...limits,roundLimit:3},requireStopped:true});
    assert.equal(start.state,'running');
    const end=Date.parse(start.deadline),status=()=>f.call({type:'WORKFLOW_STATUS'});
    const reviewId=await f.prepare();
    const reply=await f.call({type:'privateTicket',event:'COMMIT',reviewId});
    assert.equal(reply.order.kind,'FILLED');
    const attempts=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    const samples=card==='expired original'?[]:card==='intervening quarter'?[end-1700000]:[end-1700000,end-850000,end-3000];
    for(const marketAt of samples){
      f.moveTo(fixture({feed:true,marketAt}));
      await f.capture();
      assert.equal((await status()).state,'running');
    }
    if(card==='unverified final')f.moveTo(fixture({feed:'dom-only',marketAt:end-1000}));
    if(card==='wrong generation')f.state.observation.acquisition.generation='different';
    if(card==='successor')f.moveTo(fixture({feed:true,marketAt:end+1000}));
    else f.advance(end+1000-vm.runInContext('Date.now()',f.context));
    f.provider.running=false;
    Object.assign(f.provider.analysisSession,{phase:'completed',elapsedWindows:3,running:false});
    const count=()=>f.events.filter(x=>x.event==='PAUSE').length,before=count();
    for(const delay of [0,1000,1000,30000,60000,30000]){
      f.advance(delay);await status();await new Promise(setImmediate);
    }
    const result=await status();
    assert.equal(result.remainingCycles,0);
    assert.equal(f.clicks(),1);
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,attempts);
    if(['unverified final','wrong generation','intervening quarter'].includes(card)){
      assert.equal(result.reason,'stop_unconfirmed');assert.equal(count(),before);
    }else{
      assert.equal(result.state,'completed');assert.equal(count()-before,1);
      assert.equal(result.diagnostic.nativePause,'acknowledged');
    }
  });
}

test('Auto Review diagnostic survives the final-cycle workflow disarm only until user Stop',async()=>{
  const f=fixture({feed:true,realWorkflow:true,receiptDiagnostic:'review_still_visible'});
  f.offer('YES',23);
  Object.assign(f.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
  f.provider.estimateValidity={forecastCurrent:true};
  await f.capture();
  await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const start=await f.call({type:'WORKFLOW_START',mode:'auto',cycleLimit:1,limits:{...limits,roundLimit:1},requireStopped:true});
  assert.equal(start.automatic.state,'armed');
  const paused=await vm.runInContext('autoSession.tick()',f.context);
  assert.equal(paused.receiptDiagnostic,'review_still_visible');
  const {automatic}=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(automatic.state,'disarmed');
  assert.equal(automatic.reason,'execution_uncertain');
  assert.equal(automatic.lastSubmissionStage,'execution_uncertain');
  assert.equal(automatic.lastReceipt,'awaiting_receipt');
  assert.equal(automatic.receiptDiagnostic,'review_still_visible');
  await f.call({type:'WORKFLOW_STOP'});
  assert.equal((await f.call({type:'AUTO_STATUS'})).receiptDiagnostic,undefined);
  assert.equal(f.clicks(),1);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'UNKNOWN');
});
test('REVIEW worker and real provider keep one finite ratings session after actual transport ACK timeout',async()=>{
  const {EventEmitter}=require('node:events');
  const {createProviderSession}=require('../companion/provider-session.cjs');
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  const {createHistory}=require('../companion/market-context.cjs');
  const f=await manualBuyCycle('YES',1,'unverified');
  const now=()=>vm.runInContext('Date.now()',f.context);
  let serverSocket,onCycle;
  class SocketServer extends EventEmitter{constructor(){super();serverSocket=this;}close(){}}
  const transportModule={module:{exports:{}},require:id=>id==='ws'?{WebSocketServer:SocketServer,WebSocket:{OPEN:1}}:require(id),
    setInterval(fn){onCycle=fn;return {unref(){}};},clearInterval(){}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../companion/observer-transport.cjs'),'utf8'),transportModule);
  const server=new EventEmitter(),instance='12345678-1234-4234-8234-123456789012';
  const transport=transportModule.module.exports.attachObserver(server,{origin:'chrome-extension://fixture',providerRunning:()=>false,now});
  const connect=()=>{
    const socket=new EventEmitter();socket.readyState=1;
    socket.send=raw=>{socket.last=JSON.parse(raw);};
    socket.terminate=()=>{socket.readyState=3;socket.emit('close');};
    serverSocket.emit('connection',socket,instance);
    return socket;
  };
  const first=connect(),firstGeneration=first.last.generation;
  f.reconnect();
  await f.capture(firstGeneration);
  const history=createHistory();
  const records=[];
  let persisted=require('../companion/incident-store.cjs').emptyState();
  const store={supported:true,load:()=>structuredClone(persisted),save:value=>{persisted=structuredClone(value);}};
  const oldWindow=f.state.appOwnedEntryJournal.ledger.attempts[0];
  const oldAt=Date.parse(f.state.observation.window.start)-60000;
  let inspectionTime=oldAt;
  const supervisor=createSafetySupervisor({now:()=>inspectionTime??now(),store});
  const prior=fixture({marketAt:oldAt});
  prior.state.observation.acquisition.generation=firstGeneration;
  supervisor.observe({snapshot:P.snapshot(prior.state.observation,prior.state.spot,false,'recording',oldAt),
    connection:transport.status(),collectorStopped:false,executionUncertain:true,executionIssueRound:oldWindow.roundKey});
  inspectionTime=null;
  const snapshot=()=>P.snapshot(f.state.observation,f.state.spot,false,'recording',now());
  const safety=()=>supervisor.observe({snapshot:snapshot(),connection:transport.status(),collectorStopped:false,executionUncertain:true,
    executionIssueRound:oldWindow.roundKey});
  let requests=0;
  const provider=createProviderSession({now,getSafety:safety,getObserverConnection:()=>transport.status(),getContext:settings=>
    history.packet(f.state.observation,f.state.spot,now(),settings),appendForecast:r=>records.push(r),
    requireLive:true,requestReady:p=>p.current.liveUsable&&transport.accepts(p.current.observation.acquisition),
    ratingsPublishReady:p=>p.current.liveUsable&&transport.acceptsRecord(p.current.observation.acquisition),
    fetchImpl:async()=>{requests++;return new Response('{}');}});
  provider.configure({key:'synthetic-review-key',commandId:1});
  const originalFetch=f.context.fetch;
  const controls=[];
  f.context.fetch=async(url,options)=>{
    if(url.endsWith('/provider/status'))return Response.json(provider.status());
    if(url.endsWith('/provider/settings'))return Response.json(provider.updateSettings(JSON.parse(options.body)));
    if(url.endsWith('/provider/control')){
      const body=JSON.parse(options.body);controls.push(body);
      return Response.json(provider.control(body));
    }
    return originalFetch(url,options);
  };
  try{
    const started=await f.call(targetRequest);
    assert.equal(started.purpose,'ratings_only',JSON.stringify(started));
    assert.equal(started.state,'running');
    assert.equal(started.ratingsBinding.observerGeneration,firstGeneration);
    f.advance(6000);
    onCycle();
    const disconnected=transport.status();
    assert.equal(disconnected.lastDisconnectReason,'capture_ack_timeout');
    assert.equal(disconnected.disconnectSequence,1);
    assert.equal(disconnected.hardDisconnectSequence,0);
    const waiting=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(waiting.state,'paused',JSON.stringify(waiting));
    assert.equal(waiting.recoveryPending,true);
    assert.equal(waiting.deadline,started.deadline);
    assert.equal(provider.status().manualRatingsReconnectPending,true);
    assert.equal((await provider.tick()).status,'waiting_for_current_data');
    assert.equal(requests,0);
    const second=connect();
    assert.notEqual(second.last.generation,firstGeneration);
    f.reconnect();
    assert.equal(provider.status().manualRatingsReconnectPending,true);
    f.moveTo(fixture({feed:'target',marketAt:now()}));
    await f.capture(second.last.generation);
    assert.equal(provider.status().manualRatingsReconnectFromGeneration,firstGeneration);
    const recovered=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(recovered.state,'running',JSON.stringify(recovered));
    assert.equal(recovered.deadline,started.deadline);
    assert.equal(recovered.ratingsBinding.observerGeneration,second.last.generation);
    assert.equal(recovered.automatic.state,'disarmed');
    assert.equal(controls.filter(r=>r.action==='start').length,1);
    assert.equal(f.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
    assert.equal(f.clicks(),0);
    const stopped=await f.call({type:'WORKFLOW_STOP'});
    assert.equal(stopped.state,'stopped',JSON.stringify(stopped));
    assert.equal(provider.status().running,false);
  }finally{provider.stop();}
});

for(const mode of ['manual','auto'])for(const side of ['YES','NO'])for(const kind of ['active','witnessed','unwitnessed']){
  test('INACTIVE split worker to journal / '+mode+' / '+side+' / '+kind,async()=>{
    const at=splitStart+60000;
    const f=fixture({feed:'split',marketAt:at,realWorkflow:true,workflowDelay:async()=>{},mockGuardedQuote:true});
    f.offer(side,6);
    f.witnessBook(kind==='active'?'active':'inactive',kind==='witnessed'?side:null);
    const observation=f.state.observation,contractFingerprint=P.contractFingerprint(observation);
    const account={roundKey:observation.roundKey,sourceUrl:observation.sourceUrl,contractFingerprint,
      tabId:1,documentId:'doc-1',collectorCommandId:1,mode:'BUY',side};
    f.broker.binding=account;
    f.broker.ticket={verified:true,stage:'ENTRY'};
    Object.assign(f.provider,{running:false,estimateValidity:{forecastCurrent:true},safety:{state:'healthy',ready:true,
      incidentId:null,observerInstanceId:'owned-worker',observerGeneration:'fixture'}});
    await f.capture();
    await f.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
    const start=await f.call({...targetRequest,mode,limits:{...targetRequest.limits,minRating:8}});
    assert.equal(start.state,'running',JSON.stringify(start));
    assert.equal(start.automatic.state,mode==='auto'?'armed':'disarmed');
    const panelProposal=async()=>{
      const {snapshot,executionBook,order}=await f.call({type:'privateTicket',event:'READ'});
      const model=Proposals.build({observation:f.state.observation,spot:f.state.spot,forecast:f.provider.lastForecast,
        running:true,jevRunning:true,privateContext:snapshot,executionBook,preparedReview:order.kind==='REVIEW_READY'?order.review:null,
        tabId:1,collectorCommandId:1,entry:{state:'none',hold:false},entryMode:'manual',threshold:8,orderSizing:f.state.orderSizing,
        runningCostEstimate:f.provider.runningCostEstimate,settlementFeeCents:0},at);
      return model.sides[side].find(proposal=>proposal.action==='BUY');
    };
    const proposal=await panelProposal();
    assert.equal(!!proposal.initialBuyQuoteProof,kind==='witnessed');
    if(kind==='witnessed'){
      assert.equal(proposal.initialBuyQuoteProof.ask,6);
      assert.equal(proposal.initialBuyQuoteProof.roundKey,observation.roundKey);
      assert.equal(proposal.syncEligible,false);
    }
    if(mode==='auto'){
      const outcome=await vm.runInContext('autoSession.tick()',f.context);
      if(kind==='unwitnessed')assert.equal(outcome.entryEvaluation.sides[side].blocker,'quote_state_unverified');
      await vm.runInContext('autoSession.tick()',f.context);
    }else if(kind==='unwitnessed'){
      assert.equal(Proposals.manualEntryDecision(proposal,at).blocker,'quote_state_unverified');
    }else{
      assert.equal(Proposals.manualEntryDecision(proposal,at).eligible,true,JSON.stringify(proposal.reasons));
      const authority=await f.call({type:'RESEARCH_ENTRY_STATUS',roundKey:observation.roundKey});
      const prepared=await f.call({type:'privateTicket',event:'PREPARE',proposal:{...proposal,entryAuthority:authority.authority}});
      assert.equal(prepared.order.kind,'REVIEW_READY',JSON.stringify(prepared.order));
      const reviewed=await panelProposal();
      assert.equal(reviewed.id,proposal.id);
      assert.equal(Proposals.manualEntryDecision(reviewed,at).eligible,true,JSON.stringify(reviewed.reasons));
      if(kind==='witnessed')assert.equal(reviewed.reviewOnlyId,prepared.order.review.id);
      await f.call({type:'privateTicket',event:'COMMIT',reviewId:prepared.order.review.id});
    }
    const count=kind==='unwitnessed'?0:1;
    assert.equal(f.clicks(),count);
    assert.equal(f.events.filter(m=>m.event==='PREPARE').length,count);
    assert.equal(f.events.filter(m=>m.event==='COMMIT').length,count);
    const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
    assert.equal(attempts.length,count);
    if(count){
      if(kind==='witnessed')assert.equal(f.state.observation.pairs.some(row=>row.quoteEvidence.nativeTicketQuote),false);
      assert.equal(attempts[0].side,side);
      assert.equal(attempts[0].contractFingerprint,contractFingerprint);
      assert.equal(attempts[0].state,'FILLED');
      assert.ok(f.writes.some(value=>value.ledger.attempts[0]?.state==='DISPATCHED'));
    }
    await f.call({type:'WORKFLOW_STOP'});
  });
}

for(const side of ['YES','NO'])test('REVIEW SAFETY armed Auto waits without consuming an initial BUY / '+side,async()=>{
  const f=await manualBuyCycle(side,0,null,'auto');
  f.broker.ticket={verified:true,stage:'ENTRY',reviewOnlyUnverified:true};
  const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,minRating:8}});
  assert.equal(started.automatic.state,'armed');
  const tick=()=>vm.runInContext('autoSession.tick()',f.context);
  for(let i=0;i<2;i++){
    const waiting=await tick();
    assert.equal(waiting.state,'armed');
    assert.equal(waiting.reason,'review_control_unavailable');
    assert.equal(waiting.entryEvaluation.sides[side].blocker,'review_control_unavailable');
    assert.equal(waiting.cycle.entryAttempted,false);
    assert.equal(waiting.progress.submittedOrders,0);
    assert.equal(f.events.some(event=>['PREPARE','COMMIT'].includes(event.event)),false);
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,0);
    assert.equal(f.clicks(),0);
  }

  delete f.broker.ticket.reviewOnlyUnverified;
  await tick();await tick();
  const restored=await f.call({type:'WORKFLOW_STATUS'});
  assert.equal(restored.automatic.state,'armed');
  assert.equal(restored.deadline,started.deadline);
  assert.equal(restored.automatic.limits.minRating,8);
  assert.equal(f.events.filter(event=>event.event==='PREPARE').length,1);
  assert.equal(f.events.filter(event=>event.event==='COMMIT').length,1);
  assert.equal(f.clicks(),1);
  const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
  assert.equal(attempts.length,1);
  assert.equal(attempts[0].side,side);
  assert.equal(attempts[0].state,'FILLED');
});

for(const mode of ['manual','auto'])for(const outcomeSource of ['broker history','public result'])
test('Cold reopen from '+mode+' recovers a late result from '+outcomeSource,async()=>{
  const side=mode==='manual'?'YES':'NO',winner='YES';
  const original=fixture({feed:true,realWorkflow:true,workflowDelay:async()=>{}});
  Object.assign(original.provider.safety,{observerGeneration:'fixture',observerInstanceId:'owned-worker'});
  original.provider.estimateValidity={forecastCurrent:true};
  original.offer(side,20);
  await original.capture();
  await original.call({type:'OWN_POOL_ENROLL',declared:true,noUnconfirmedAppOrders:true,declaredCapCents:500});
  const started=await original.call({type:'WORKFLOW_START',mode,cycleLimit:5,limits,requireStopped:true});
  assert.equal(started.state,'running');
  if(mode==='auto')await vm.runInContext('autoSession.tick()',original.context);
  else assert.equal((await original.call({type:'privateTicket',event:'COMMIT',reviewId:await original.prepare({side})})).order.kind,'FILLED');
  assert.equal(original.clicks(),1);
  const round=original.state.observation;
  const prior=journalState(original);
  const order=prior.appOwnedEntryJournal.ledger.attempts[0];
  assert.equal(order.state,'FILLED');
  const at=Date.parse(round.window.end)+1000;
  const paid=side===winner?100:0;
  let historyReads=0,rows=[];
  const reopen=fixture({feed:true,realWorkflow:true,fullRestart:true,marketAt:at,
    initialState:structuredClone(original.state),historyRead:()=>{historyReads++;return rows;}});
  assert.equal(await vm.runInContext('observerBoot',reopen.context),true);
  assert.equal(reopen.state.enabled,false);
  assert.equal(reopen.state.jevRunning,false);
  const status=()=>reopen.call({type:'OWN_POOL_STATUS'});
  assert.deepEqual([(await status()).appHistory.pending,(await status()).appHistory.settled],[1,0]);

  reopen.advance(7*900000);
  const availableAt=at+7*900000;
  assert.equal(availableAt-Date.parse(round.window.start),8*900000+1000);
  const publicResult={roundKey:round.roundKey,sourceUrl:round.sourceUrl,window:round.window,
    condition:round.terms.condition,threshold:round.terms.threshold,winner,observedAt:iso(availableAt)};
  if(outcomeSource==='public result'){
    reopen.settlementRows.push(publicResult,publicResult);
  }else{
    const latest={brokerOrderId:order.brokerOrderId,sourceUrl:order.sourceUrl,side:order.side,quantity:order.quantity,
      limitCents:order.limitCents,status:'SETTLED',filledQuantity:order.filledQuantity,remainingQuantity:0,
      feeCents:order.confirmedFeeCents,feeUnit:'cents',sourceUpdatedAt:availableAt,
      priceCents:order.limitCents,debitCents:order.limitCents+order.confirmedFeeCents,netPayoutCents:paid};
    const beforeAlarm=historyReads;
    assert.equal((await vm.runInContext('checkPredictHistory(true)',reopen.context)).status,'inactive');
    assert.equal(historyReads,beforeAlarm);
    for(const rejected of [[{...latest,side:side==='YES'?'NO':'YES'}],[latest,latest],[{...latest,sourceUpdatedAt:order.createdAt}]]){
      rows=rejected;
      assert.equal((await reopen.call({type:'OWN_HISTORY_READ'})).updated,0);
      assert.equal(reopen.state.appOwnedSettledCosts,undefined);
      assert.equal((await status()).appHistory.pending,1);
    }
    rows=[{...latest,netPayoutCents:undefined}];
    assert.equal((await reopen.call({type:'OWN_HISTORY_READ'})).updated,1);
    assert.equal(reopen.state.appOwnedSettledCosts,undefined);
    assert.equal((await status()).appHistory.pending,1);
    rows=[latest];
    assert.equal((await reopen.call({type:'OWN_HISTORY_READ'})).updated,0);
    assert.equal(reopen.state.appOwnedEntryJournal.ledger.attempts[0].state,'SETTLED');
    assert.equal(reopen.state.appOwnedSettledCosts.rows[0].netPayoutCents,paid);
    const settled=structuredClone(reopen.state.appOwnedEntryJournal);
    assert.equal((await reopen.call({type:'OWN_HISTORY_READ'})).updated,0);
    assert.deepEqual(reopen.state.appOwnedEntryJournal,settled);
  }
  const workflow=await reopen.call({type:'WORKFLOW_STATUS'});
  assert.equal(workflow.state,'stopped');
  assert.equal(workflow.automatic.state,'disarmed');
  assert.equal(reopen.clicks(),0);
  assert.equal(reopen.publicRequests.some(req=>req.url.endsWith('/provider/control')&&JSON.parse(req.body).action==='start'),false);
  const expected=paid?[1,0,1]:[0,1,1];
  const assertOutcome=({appHistory})=>assert.deepEqual([appHistory.wins,appHistory.losses,appHistory.settled],expected);
  const book=await status();
  assertOutcome(book);
  if(outcomeSource==='broker history'){
    assert.equal((await reopen.call({type:'PREDICT_ACTIVITY_READ'})).status,'inactive');
    assert.equal(book.evHistory.settled,0);
    const realized=[{start:round.window.start,netCents:paid-order.limitCents-order.confirmedFeeCents}];
    assert.deepEqual(book.realizedCycles,realized);

    const saved=structuredClone(reopen.state);
    let restoredHistoryReads=0;
    const restored=fixture({fullRestart:true,marketAt:availableAt,initialState:saved,
      historyRead:()=>{restoredHistoryReads++;return [];}});
    restored.settlementRows.offline=true;
    await vm.runInContext('observerBoot',restored.context);
    const result=await restored.call({type:'OWN_POOL_STATUS'});
    assertOutcome(result);
    assert.deepEqual(result.realizedCycles,realized);
    assert.deepEqual(journalState(restored),journalState(reopen));
    assert.equal(restoredHistoryReads,0);
    assert.equal(restored.clicks(),0);

    const conflicting={...publicResult,winner:'NO'};
    for(const rows of [[conflicting],[publicResult,conflicting],[{...publicResult,threshold:publicResult.threshold+1}]]){
      reopen.settlementRows.splice(0,reopen.settlementRows.length,...rows);
      reopen.advance(31000);
      const {appHistory,realizedCycles}=await status();
      assert.deepEqual([appHistory.wins,appHistory.losses,appHistory.settled,appHistory.pending],[0,0,0,1]);
      assert.deepEqual(realizedCycles,[]);
    }
  }
});

for(const mode of ['manual','auto'])for(const nativeStatus of ['PENDING','FILLED']){
  test('AFTER BUY '+mode+' pauses Jev only after a verified '+nativeStatus+' receipt',async()=>{
    const side=mode==='manual'?'NO':'YES',f=await manualBuyCycle(side,mode==='auto'?1:0,mode==='auto'?'mid-window':null,mode,{nativeStatus});
    f.provider.state='running';
    const start=await f.call({...targetRequest,mode,limits:{...targetRequest.limits,minRating:8}});
    assert.equal(start.state,'running');
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    assert.equal(f.provider.state,'running');
    assert.equal(f.clicks(),0);
    if(mode==='manual'){
      const reviewId=await f.prepare({side});
      assert.equal(f.provider.state,'running');
      assert.equal((await f.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,nativeStatus);
    }else await tick();
    await new Promise(setImmediate);
    assert.equal(f.clicks(),1);
    const receipt=f.state.appOwnedEntryJournal.ledger.attempts.at(-1);
    assert.equal(receipt.state,nativeStatus);
    assert.equal(receipt.filledQuantity,nativeStatus==='PENDING'?0:1);
    assert.equal(f.provider.state,'entry_analysis_paused');
    assert.equal(f.provider.lastForecast,null);
    assert.equal(f.state.enabled,true);
    const current=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(current.deadline,start.deadline);
    assert.equal(current.automatic.state,mode==='auto'?'armed':'disarmed');
    if(mode==='auto')await tick();
    assert.equal(f.clicks(),1);
    assert.equal(f.publicRequests.filter(r=>r.url.endsWith('/provider/control')&&JSON.parse(r.body).action==='pause_entry_analysis').length,1);
  });
}

for(const nativeStatus of ['PENDING','FILLED'])for(const form of ['regular','receipt only']){
  test('AFTER BUY Auto enforces the verified loss cap with Jev paused / '+nativeStatus+' / '+form,async()=>{
    const f=await manualBuyCycle('YES',0,null,'auto',{nativeStatus});
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const started=await f.call({...targetRequest,mode:'auto',limits:{...targetRequest.limits,maxLossCents:8,minRating:8}});
    assert.equal(started.automatic.state,'armed');
    await tick();
    assert.equal(f.clicks(),1);
    const journal=structuredClone(f.state.appOwnedEntryJournal.ledger.attempts);
    assert.equal(journal[0].state,nativeStatus);
    assert.equal(f.provider.state,'entry_analysis_paused');
    f.provider.estimateValidity={forecastCurrent:false};
    if(form==='receipt only'){
      f.broker.ticket={verified:false,reason:'current_market_not_verified',identityReason:'split_action'};
      f.broker.binding={};
    }
    assert.equal((await vm.runInContext('automaticContext()',f.context)).lossBudget.exposureCents,8);
    const result=await tick();
    assert.equal(result.reason,'loss_limit_reached');
    assert.equal(result.state,'completed');
    assert.deepEqual(f.state.appOwnedEntryJournal.ledger.attempts,journal);
    assert.equal(f.clicks(),1);
  });
}

for(const mode of ['manual','auto'])for(const side of ['YES','NO']){
  test('RESUME ACK retries unchanged provider state after exact zero-fill / '+mode+' / '+side,async()=>{
    const f=fixture({feed:true,realWorkflow:true,workflowDelay:async()=>{},nativeStatus:'PENDING'});
    f.provider.estimateValidity={forecastCurrent:true};
    f.offer(side,15);
    await f.capture();
    await f.ready(mode);
    const start=await f.call({type:'WORKFLOW_STATUS'});
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const read=mode==='auto'?tick:()=>f.call({type:'privateTicket',event:'READ'});
    if(mode==='manual'){
      const reviewId=await f.prepare({side});
      assert.equal((await f.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,'PENDING');
    }else await tick();
    const first=f.state.appOwnedEntryJournal.ledger.attempts[0];
    assert.equal(first.state,'PENDING');
    assert.equal(first.side,side);
    assert.equal(f.provider.state,'entry_analysis_paused');
    const paused=structuredClone(f.provider.entryAnalysisPause);
    const send=f.context.fetch;
    let resumes=0;
    f.context.fetch=async(url,options)=>{
      if(url.endsWith('/provider/control')&&JSON.parse(options.body).action==='resume_entry_analysis'&&++resumes===1)
        return Response.json(f.provider);
      return send(url,options);
    };
    const terminalAt=mode==='auto'?122000:1000;
    if(mode==='auto'){
      f.moveTo(fixture({feed:true,marketAt:T+terminalAt}));
      f.provider.lastForecast=null;
    }else f.advance(terminalAt);
    f.readReceipt(target=>target.brokerOrderId===first.brokerOrderId?{
      brokerOrderId:first.brokerOrderId,status:'CANCELED',side,quantity:first.quantity,limitCents:first.limitCents,
      filledQuantity:0,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+terminalAt
    }:null);
    await read();
    f.readReceipt(null);
    const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
    assert.equal(attempts[0].state,'CANCELED');
    assert.equal(attempts[0].filledQuantity,0);
    assert.equal(resumes,1);
    assert.deepEqual(f.provider.entryAnalysisPause,paused);
    await read();
    assert.equal(resumes,1,'unchanged reply must respect the retry interval');
    f.advance(2500);
    await read();
    assert.equal(resumes,2,'unchanged resume reply must leave another attempt available');
    assert.equal(f.provider.entryAnalysisPause,undefined);
    assert.equal(f.provider.state,'waiting_for_current_data');
    assert.equal(f.provider.lastForecast,null);
    if(mode==='auto')await tick();
    await read();
    const current=await f.call({type:'WORKFLOW_STATUS'});
    assert.equal(current.deadline,start.deadline);
    assert.deepEqual(current.limits,start.limits);
    assert.deepEqual(current.automatic.limits,start.automatic.limits);
    assert.equal(current.automatic.state,mode==='auto'?'armed':'disarmed');
    assert.equal(resumes,2);
    assert.equal(f.clicks(),1,'resume alone cannot reuse the old forecast or click');
    assert.equal(f.events.filter(e=>e.event==='COMMIT').length,1);
    f.moveTo(fixture({feed:true,marketAt:T+terminalAt+10000}));
    f.offer(side,15);
    await f.capture();
    if(mode==='manual'){
      assert.equal(f.clicks(),1,'fresh evidence alone cannot click in Manual');
      const newReview=await f.prepare({side});
      assert.equal((await f.call({type:'privateTicket',event:'COMMIT',reviewId:newReview})).order.kind,'PENDING');
    }else await tick();
    assert.equal(f.clicks(),2);
    const final=f.state.appOwnedEntryJournal.ledger.attempts;
    assert.equal(final.length,2);
    assert.equal(final[0].state,'CANCELED');
    assert.equal(final[1].runId,final[0].runId);
    assert.notEqual(final[1].reviewId,final[0].reviewId);
  });
}

for(const scenario of ['Stop','retry limit'])test('RESUME ACK '+scenario+' preserves the no-replay fence',async()=>{
  const f=fixture({feed:true,realWorkflow:true,workflowDelay:async()=>{},nativeStatus:'PENDING'});
  f.offer('YES',15);
  await f.capture();
  await f.ready();
  const reviewId=await f.prepare();
  assert.equal((await f.call({type:'privateTicket',event:'COMMIT',reviewId})).order.kind,'PENDING');
  const first=f.state.appOwnedEntryJournal.ledger.attempts[0];
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),send=f.context.fetch;
  let resumes=0;
  f.context.fetch=async(url,options)=>{
    if(url.endsWith('/provider/control')&&JSON.parse(options.body).action==='resume_entry_analysis'){
      if(++resumes===1||scenario==='retry limit')return Response.json(f.provider);
      entered.resolve();
      return release.promise;
    }
    return send(url,options);
  };
  f.advance(1000);
  f.readReceipt(target=>target.brokerOrderId===first.brokerOrderId?{
    brokerOrderId:first.brokerOrderId,status:'CANCELED',side:first.side,quantity:first.quantity,limitCents:first.limitCents,
    filledQuantity:0,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:T+1000
  }:null);
  const read=()=>f.call({type:'privateTicket',event:'READ'});
  await read();
  f.readReceipt(null);
  assert.equal(resumes,1);
  f.advance(2500);
  await read();
  assert.equal(resumes,2);
  if(scenario==='retry limit'){
    for(const offset of [6000,8500]){
      f.moveTo(fixture({feed:true,marketAt:T+offset}));
      f.provider.lastForecast=null;
      await read();
    }
    assert.equal(resumes,3);
    assert.equal(f.provider.state,'entry_analysis_paused');
    assert.equal(f.clicks(),1);
    return;
  }
  await entered.promise;
  const late={...f.provider,state:'waiting_for_current_data',lastForecast:null};
  delete late.entryAnalysisPause;
  const stopped=await f.call({type:'WORKFLOW_STOP'});
  assert.equal(stopped.reason,'user_stopped');
  release.resolve(Response.json(late));
  await new Promise(setImmediate);
  await read();
  assert.equal((await f.call({type:'WORKFLOW_STATUS'})).reason,'user_stopped');
  assert.equal(f.provider.running,false);
  assert.equal(resumes,2);
  assert.equal(f.clicks(),1);
  assert.equal(f.state.appOwnedEntryJournal.ledger.attempts[0].state,'CANCELED');
});

for(const mode of ['manual','auto'])for(const side of ['YES','NO']){
  test('a missing order in the post-click diagnostic preserves the '+mode+' '+side+' reservation',async()=>{
    const f=fixture({feed:true,realWorkflow:true,workflowDelay:async()=>{},nativeStatus:'PENDING'});
    f.provider.estimateValidity={forecastCurrent:true};
    f.offer(side,15);
    await f.capture();await f.ready(mode);
    const reviewId=mode==='manual'?await f.prepare({side}):null;
    const tabs=f.context.chrome.tabs,send=tabs.sendMessage.bind(tabs);
    tabs.sendMessage=async(tab,message)=>{
      const response=await send(tab,message);
      return message.event==='COMMIT'?{...response,order:undefined,receiptDiagnostic:'review_still_visible'}:response;
    };
    const tick=()=>vm.runInContext('autoSession.tick()',f.context);
    const commit=()=>f.call({type:'privateTicket',event:'COMMIT',reviewId});
    let timer,result;
    try{
      result=await Promise.race([mode==='auto'?tick():commit(),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('synthetic COMMIT fallback did not return')),3000);})]);
    }finally{clearTimeout(timer);}
    if(mode==='auto'){
      assert.equal(result.state,'paused');
      assert.equal(result.reason,'execution_uncertain');
      assert.equal(result.lastReceipt,'awaiting_receipt');
      assert.equal(result.receiptDiagnostic,undefined);
    }else{
      assert.equal(result.order.kind,'UNKNOWN');
      assert.equal(result.order.reason,'own_submission_unresolved');
      assert.equal(result.order.receiptDiagnostic,undefined);
    }
    const attempts=f.state.appOwnedEntryJournal.ledger.attempts;
    assert.equal(attempts.length,1);
    const [attempt]=attempts;
    assert.equal(attempt.side,side);
    assert.equal(attempt.state,'UNKNOWN');
    assert.ok(attempt.reservedCents>0);
    assert.equal((await f.call({type:'OWN_POOL_STATUS'})).budget.reservedCents,attempt.reservedCents);
    if(mode==='auto')await tick();
    else await commit();
    assert.equal(f.clicks(),1);
    assert.equal(f.state.appOwnedEntryJournal.ledger.attempts.length,1);
  });
}
