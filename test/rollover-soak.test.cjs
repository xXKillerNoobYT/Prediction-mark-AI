'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {frame,errorFrame,evaluate,paused,summarize,readSnapshot,QUARTER} = require('../scripts/rollover-soak.cjs');
const Market = require('../extension/market.js');
const Feed = require('../extension/public-quote-feed.js');
const Public = require('../extension/public-records.js');
const BASE = Date.parse('2026-01-01T00:00:00.000Z');
const iso = value=>new Date(value).toISOString();
const ID = '11111111-1111-1111-1111-111111111111';
function snapshot(now, begin = Math.floor(now/QUARTER)*QUARTER) {
  const at = iso(now-50), window = {start:iso(begin),end:iso(begin+QUARTER)}, url = 'https://robinhood.com/events/btc-fixture';
  const threshold = '60000.00', roundKey = Market.roundKey(window,threshold,url);
  const source = {sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const evidence = {kind:'public-marketdata',eventId:ID,instrumentId:ID,symbol:'KXBTC15M-FIXTURE',sourceUrl:url,roundKey,
    sourceUpdatedAt:at,receivedAt:at,validatedAt:at,domCorroboratedSide:'YES',domCorroboratedAt:at};
  return {observedAt:at,window,eventUrl:url,roundKey,threshold,thresholdProvenance:'About',exchangeContractId:ID,
    sourceHealth:source,spotContext:{price:'$60,010.00',observedAt:at,...source,sourceEvidence:{kind:'robinhood-public-btc',
      pairId:'3d961844-d360-45fc-989b-f6fca761d511',symbol:'BTCUSD',sourceUpdatedAt:at,receivedAt:at}},spotStatus:'fresh',
    quoteStatus:Object.fromEntries(['YES','NO'].map(side=>[side,{side,threshold,thresholdProvenance:'About',
      condition:'or above',bid:side==='YES'?40:58,ask:side==='YES'?42:60,
      observedAt:at,status:'fresh',provenance:'page-public-feed',quoteEvidence:{...evidence}}])),
    acquisition:{generation:'synthetic',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
    observerConnection:{connected:true,generation:'synthetic'},liveUsable:true,status:'fresh',
    providerState:'configured_stopped',providerRunning:false,safety:{state:'stopped'}};
}
function row(now, edit) {const s=snapshot(now);if(edit) edit(s);return frame(s,now-10,now);}
test('each complete boundary has its own inclusive two-minute deadline',()=>{
  const boundaries=[0,1,2,3].map(index=>BASE+index*QUARTER);
  const rows=boundaries.map(b=>row(b+120000));
  const finishAt=boundaries.at(-1)+150000;
  const result=summarize(rows,boundaries,BASE,finishAt,{finishAt,stopReason:'finished'});
  assert.equal(result.rolloverPass,true);
  assert.ok(result.transitions.every(t=>t.recoveryMs===120000));
  rows[2]=row(boundaries[2]+120001);
  const late=summarize(rows,boundaries,BASE,finishAt,{finishAt,stopReason:'finished'});
  assert.equal(late.rolloverPass,false);
  assert.equal(late.transitions[2].withinTwoMinutes,false);
});
test('early current quarter cannot hide four quotes arriving after its deadline',()=>{
  const early=row(BASE+1000,s=>{s.quoteStatus.NO.bid=null;});
  const late=row(BASE+121000);
  const result=summarize([early,late],[BASE],BASE,BASE+150000,{stopReason:'finished'});
  assert.equal(result.transitions[0].currentRoundAt,early.receivedAtAfter);
  assert.equal(result.transitions[0].fourActualQuotesAndBtcAt,late.receivedAtAfter);
  assert.equal(result.rolloverPass,false);
});
test('all four current actual quotes and source timestamps must independently be fresh',()=>{
  const now=BASE+50000;
  assert.equal(evaluate(row(now)).ready,true);
  const mutations=[
    s=>{s.window.start=iso(BASE-QUARTER);s.window.end=iso(BASE);},
    s=>{s.sourceHealth.sourceStatus='stale';},
    s=>{s.sourceHealth.lastSourceUpdateAt=iso(now-5000);},
    s=>{s.sourceHealth.lastReadAt=iso(now-5000);},
    s=>{s.observedAt=iso(now-5000);},
    s=>{s.quoteStatus.NO.observedAt=iso(now-5000);},
    s=>{s.quoteStatus.NO.status='stale';},
    s=>{s.quoteStatus.YES.bid=null;},
    s=>{s.quoteStatus.YES.provenance='implied';},
    s=>{s.quoteStatus.NO.provenance='legacy-observation';},
    s=>{s.quoteStatus.NO.ask=-1;},
    s=>{s.quoteStatus.NO.ask=101;},
    s=>{s.quoteStatus.NO.bid=61;},
    s=>{s.spotContext.sourceStatus='stale';},
    s=>{s.spotContext.lastSourceUpdateAt=iso(now-5000);},
    s=>{s.spotContext.observedAt=iso(now-5000);},
    s=>{s.spotContext.lastReadAt=iso(now+1);},
    s=>{s.spotStatus='stale';},
    s=>{s.observerConnection.generation='other';},
    s=>{s.acquisition.pairSkewMs=3000;},
    s=>{s.acquisition.status='incomplete';},
    s=>{s.liveUsable=false;},
    s=>{s.observerConnection.connected=false;},
  ];
  for(const [i,edit] of mutations.entries())assert.equal(evaluate(row(now,edit)).ready,false,'mutation '+i);
});
test('full pair identity binds side, terms, round, URL, and feed instrument',()=>{
  const now=BASE+50000;
  const mutations=[
    s=>{s.roundKey=Market.roundKey(s.window,'60001.00',s.eventUrl);},
    s=>{s.quoteStatus.NO.side='YES';},
    s=>{s.quoteStatus.NO.threshold='60001.00';},
    s=>{s.quoteStatus.NO.condition='or below';},
    s=>{s.quoteStatus.NO.quoteEvidence.instrumentId='22222222-2222-2222-2222-222222222222';},
    s=>{s.quoteStatus.NO.quoteEvidence.eventId='22222222-2222-2222-2222-222222222222';},
    s=>{s.quoteStatus.NO.quoteEvidence.symbol='KXBTC15M-OTHER';},
    s=>{s.quoteStatus.NO.quoteEvidence.roundKey='wrong';},
    s=>{s.quoteStatus.NO.quoteEvidence.sourceUrl='https://robinhood.com/events/other';},
    s=>{s.quoteStatus.NO.quoteEvidence.sourceUpdatedAt=iso(now-1000);},
    s=>{s.spotContext.sourceEvidence.symbol='ETHUSD';},
    s=>{s.spotContext.sourceEvidence.pairId='22222222-2222-2222-2222-222222222222';},
  ];
  for(const [i,edit] of mutations.entries())assert.equal(evaluate(row(now,edit)).ready,false,'identity mutation '+i);
  const visible=row(now,s=>{delete s.exchangeContractId;for(const q of Object.values(s.quoteStatus)){
    q.provenance='visible-dom';q.thresholdProvenance='quote';delete q.quoteEvidence;}});
  assert.equal(evaluate(visible).ready,true,'actual visible pairs need no fabricated exchange metadata');
});
test('network book requires a fresh current identity proof, not a DOM price-match lease',()=>{
  const now=BASE+50000;
  const network=edit=>row(now,s=>{
    for(const q of Object.values(s.quoteStatus)){
      q.provenance='companion-public-book';
      const e=q.quoteEvidence;e.kind='companion-public-book';
      e.identityVerifiedAt=e.validatedAt;e.metadataReceivedAt=iso(now-100);
      delete e.domCorroboratedSide;delete e.domCorroboratedAt;
    }
    edit?.(s);
  });
  assert.equal(evaluate(network()).ready,true);
  const mutations=[
    s=>{delete s.quoteStatus.NO.quoteEvidence.identityVerifiedAt;},
    s=>{delete s.quoteStatus.NO.quoteEvidence.metadataReceivedAt;},
    s=>{s.quoteStatus.NO.quoteEvidence.identityVerifiedAt=iso(now-5000);},
    s=>{s.quoteStatus.NO.quoteEvidence.metadataReceivedAt=iso(now-5000);},
    s=>{s.quoteStatus.NO.quoteEvidence.identityVerifiedAt=iso(now+1);},
    s=>{s.quoteStatus.NO.quoteEvidence.metadataReceivedAt=iso(now-25);},
    s=>{s.quoteStatus.NO.quoteEvidence.receivedAt=iso(now-100);},
    s=>{s.quoteStatus.NO.quoteEvidence.sourceUpdatedAt=iso(now-5000);s.quoteStatus.NO.observedAt=iso(now-5000);},
    s=>{s.quoteStatus.NO.quoteEvidence.sourceUrl='https://robinhood.com/events/other';},
    s=>{s.quoteStatus.NO.quoteEvidence.instrumentId='22222222-2222-2222-2222-222222222222';},
    s=>{s.quoteStatus.NO.provenance='page-public-feed';},
    s=>{s.quoteStatus.NO.quoteEvidence.kind='public-marketdata';},
  ];
  for(const [index,edit] of mutations.entries())assert.equal(evaluate(network(edit)).ready,false,'network identity mutation '+index);
  const passiveWithoutLease=row(now,s=>{delete s.quoteStatus.NO.quoteEvidence.domCorroboratedSide;});
  assert.equal(evaluate(passiveWithoutLease).ready,false,'network evidence does not weaken the passive feed');
});
test('production feed and visible DOM sanitizer snapshots preserve the same actual contract condition',()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'), event='11111111-1111-4111-8111-111111111111';
  const instrument='22222222-2222-4222-8222-222222222222', symbol='KXBTC15M-26NOV141845-45', slug='btc-fixture-'+event;
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const about="Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms=Market.parseAbout(about,title,null),at=iso(now),quoteAt=iso(now-100);
  const base={sourceUrl:'https://robinhood.com/events/'+slug,title,terms,window:terms.window,observedAt:at,
    pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:42,ask:43,observedAt:at,provenance:'visible-dom'}]};
  const cache=Feed.createCache({now:()=>now,market:Market});
  const eventUrl='https://api.robinhood.com/prediction-markets/v1/events/'+event;
  const quoteUrl='https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+instrument;
  const metadata={event:{id:event,name:title,urlSlugs:[slug],longDescription:about,eventContracts:{'0':{
    id:instrument,eventId:event,symbol,displayShortName:'$100.00 or above',floorStrikeValue:'100.00',
    openDate:terms.window.start,expirationDate:terms.window.end,expectedExpirationTime:terms.window.end}}}};
  const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:instrument,symbol,state:'active',
    yes_bid_price:'0.42',yes_ask_price:'0.43',no_bid_price:'0.55',no_ask_price:'0.60',updated_at:quoteAt,
    bid_venue_timestamp:iso(now-60000),ask_venue_timestamp:iso(now-60000)}}]};
  for(const [url,body] of [[eventUrl,metadata],[quoteUrl,book]])
    for(const record of Feed.sanitizeResponse(Feed.classifyRequest(url),body,at))assert.equal(cache.ingest(record),true);
  const fed=cache.read(Public.sanitizeObservation(base),now);
  assert.equal(fed.status,'verified');assert.deepEqual(fed.pairs.map(q=>q.condition),['or above','or above']);
  const source={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:quoteAt};
  const spot={price:'$100.01',observedAt:at,...source};
  const acquisition={generation:'synthetic',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'};
  const makeSnapshot=pairs=>{
    const observation=Public.sanitizeObservation({...base,pairs,spotContext:spot,sourceHealth:source,acquisition});
    return {...Public.snapshot(observation,spot,false,'recording',now),
      observerConnection:{connected:true,generation:'synthetic'},providerState:'configured_stopped',providerRunning:false};
  };
  const actual=makeSnapshot(fed.pairs.map(q=>({...q,quoteEvidence:{...fed.evidence,validatedAt:at}})));
  assert.equal(actual.quoteStatus.NO.condition,'or above');assert.equal(evaluate(frame(actual,now,now+10)).ready,true);
  assert.equal(actual.quoteStatus.NO.quoteEvidence.bidVenueTimestamp,iso(now-60000),'unchanged level time is preserved');
  assert.equal(frame(actual,now,now+10).quotes.NO.quoteEvidence.bidVenueTimestamp,iso(now-60000));
  const network=Feed.readNetwork(Public.sanitizeObservation({...base,pairs:[]}),{status:'fresh',records:cache.records()},now,Market);
  assert.equal(network.status,'verified');
  const networkSnapshot=makeSnapshot(network.pairs.map(q=>({...q,quoteEvidence:network.evidence})));
  assert.equal(networkSnapshot.quoteStatus.NO.provenance,'companion-public-book');
  assert.equal(evaluate(frame(networkSnapshot,now,now+10)).ready,true,'production identity proof passes without a ticket quote');
  actual.quoteStatus.NO.observedAt=iso(now-5000);
  actual.quoteStatus.NO.quoteEvidence.sourceUpdatedAt=iso(now-5000);
  assert.equal(evaluate(frame(actual,now,now+10)).ready,false,'fresh capture cannot rescue an old actual book');
  const visible=makeSnapshot(['YES','NO'].map(side=>({...base.pairs[0],side,thresholdProvenance:'quote'})));
  assert.equal(visible.exchangeContractId,null);assert.equal(visible.quoteStatus.NO.thresholdProvenance,'quote');
  assert.equal(evaluate(frame(visible,now,now+10)).ready,true);
  visible.quoteStatus.NO.threshold='101.00';assert.equal(evaluate(frame(visible,now,now+10)).ready,false);
});
test('safety paused requires explicit running false; active or unknown provider never passes',()=>{
  const now=BASE+10000;
  assert.equal(paused(row(now,s=>{s.providerState='safety_paused';})),true);
  assert.equal(paused(row(now,s=>{s.providerState='safety_paused';delete s.providerRunning;})),false);
  for(const state of ['running','requesting','waiting_for_current_data','provider_unavailable','unknown'])
    assert.equal(paused(row(now,s=>{s.providerState=state;})),false,state);
  assert.equal(paused(row(now,s=>{s.providerRunning=true;})),false);
  assert.equal(paused(row(now,s=>{delete s.providerRunning;})),true,'legacy explicit stopped state');
});

test('provider failure states survive public sampling without proving Jev stopped',()=>{
  const now=BASE+10000;
  for(const state of ['provider_blocked','provider_backoff'])for(const running of [true,false,undefined]){
    const value=row(now,s=>{s.providerState=state;if(running===undefined)delete s.providerRunning;else s.providerRunning=running;});
    assert.equal(value.providerState,state);
    assert.equal(paused(value),false);
  }
  for(const state of [undefined,'PRIVATE_STATE_CANARY']){
    const value=row(now,s=>{if(state===undefined)delete s.providerState;else s.providerState=state;});
    assert.equal(value.providerState,null);assert.equal(paused(value),false);
  }
  const rows=Array.from({length:150},(_,i)=>row(BASE+500+i*1000)),options={finishAt:BASE+150000,stopReason:'finished'};
  assert.equal(summarize(rows,[BASE],BASE,BASE+150000,options).pass,true);
  for(const state of ['provider_blocked','provider_backoff']){
    const result=summarize(rows.map(value=>({...value,providerState:state})),[BASE],BASE,BASE+150000,options);
    assert.equal(result.pass,false);assert.equal(result.jevPausedThroughout,false);assert.equal(result.providerUnknownSamples,150);
  }
});
test('BTC remains mandatory during recovery; later regression is outside recovery',()=>{
  const incomplete=row(BASE+1000,s=>{s.quoteStatus.NO.bid=null;});
  const ready=row(BASE+2000), regression=row(BASE+3000,s=>{s.quoteStatus.YES.ask=null;});
  const result=summarize([incomplete,ready,regression],[BASE],BASE,BASE+4000);
  assert.equal(result.gapCounts.btc,0);
  assert.equal(result.gapCounts.allData,2);
  assert.equal(result.gapCounts.outsideRolloverRecovery,1);
  const staleBtc=row(BASE+1000,s=>{s.spotContext.sourceStatus='stale';});
  const staleResult=summarize([staleBtc,ready],[BASE],BASE,BASE+3000);
  assert.equal(staleResult.gapCounts.btc,1);
  assert.equal(staleResult.gapCounts.outsideRolloverRecovery,0);
});
test('complete continuous synthetic run passes; stop, gaps, errors and source drift do not',()=>{
  const boundaries=[0,1,2,3].map(index=>BASE+index*QUARTER), finishAt=boundaries.at(-1)+150000;
  const rows=[];for(let at=BASE+500;at<finishAt;at+=1000)rows.push(row(at));
  const options={finishAt,stopReason:'finished'};
  assert.equal(summarize(rows,boundaries,BASE,finishAt,options).pass,true);
  assert.equal(summarize(rows,boundaries,BASE,finishAt,{...options,stopReason:'stop_requested'}).pass,false);
  assert.equal(summarize(rows,boundaries,BASE,finishAt,{...options,sourceUnchanged:false}).pass,false);
  const missing=rows.filter((_,index)=>index<10||index>15);
  assert.equal(summarize(missing,boundaries,BASE,finishAt,options).captureContinuityPass,false);
  const failed=[...rows];failed[20]=errorFrame(BASE+20490,BASE+20500,'http_error');
  const errorResult=summarize(failed,boundaries,BASE,finishAt,options);
  assert.equal(errorResult.pass,false);assert.deepEqual(errorResult.errorCounts,{http_error:1});
});
test('frame preserves original source/capture times and HTTP receipt offset without private extras',()=>{
  const now=BASE+50000,s=snapshot(now), privateMarker='PRIVATE_FIXTURE_DO_NOT_COPY';
  s.holdings=privateMarker;s.balance=privateMarker;s.forecast={privateMarker};s.logDestination=privateMarker;
  s.sourceHealth.extra=privateMarker;s.quoteStatus.YES.extra=privateMarker;s.quoteStatus.YES.quoteEvidence.extra=privateMarker;
  s.spotContext.sourceEvidence.extra=privateMarker;s.safety.reasons=[privateMarker];
  s.observerConnection.lastReceipt={at:iso(now),cycleId:2,status:'incomplete',extra:privateMarker,diagnostics:{
    eventResult:'captured',spotResult:'timeout',eventSource:'fresh',spotSource:privateMarker,pairStatus:'incomplete',automaticState:privateMarker,extra:privateMarker}};
  const value=frame(s,now-10,now,new Date(now-1000).toUTCString());
  assert.equal(value.eventAt,s.observedAt);assert.equal(value.eventSource.lastSourceUpdateAt,s.sourceHealth.lastSourceUpdateAt);
  assert.equal(value.spot.lastSourceUpdateAt,s.spotContext.lastSourceUpdateAt);
  assert.equal(value.quotes.YES.observedAt,s.quoteStatus.YES.observedAt);
  assert.equal(value.httpClockOffsetMs,-995);assert.equal(value.httpClockUncertaintyMs,1005);
  assert.equal(JSON.stringify(value).includes(privateMarker),false);
  assert.deepEqual(value.lastReceipt,{at:iso(now),cycleId:2,status:'incomplete',diagnostics:{
    eventResult:'captured',spotResult:'timeout',eventSource:'fresh',spotSource:null,pairStatus:'incomplete',automaticState:null,workflow:null,
    networkMs:null,refreshMs:null,eventCaptureMs:null,spotCaptureMs:null,eventAttempts:null,spotAttempts:null,retryRole:null,rereadRole:null}});
  s.observerConnection.lastReceipt.diagnostics.automaticState='disarmed';
  assert.equal(frame(s,now-10,now).lastReceipt.diagnostics.automaticState,'disarmed');
  s.observedAt='1 Jan 2026 ('+privateMarker+')';
  assert.equal(frame(s,now-10,now).eventAt,null,'date comments cannot carry private text into logs');
});

test('workflow receipt whitelist retains only public controller health and marks missing data unknown',()=>{
  const now=BASE+50000,s=snapshot(now),marker='PRIVATE_FIXTURE_DO_NOT_COPY';
  s.observerConnection.lastReceipt={at:iso(now),cycleId:2,status:'received',diagnostics:{workflow:{
    state:'paused',mode:'manual',reason:'stop_unconfirmed',recoveryPending:false,stopPending:true,cycleLimit:5,remainingCycles:4,
    deadline:iso(BASE+5*QUARTER),positions:marker,orders:marker,spentCents:10,key:marker}}};
  const health=frame(s,now-10,now).lastReceipt.diagnostics.workflow;
  assert.deepEqual(health,{state:'paused',mode:'manual',reason:'stop_unconfirmed',recoveryPending:false,stopPending:true,
    cycleLimit:5,remainingCycles:4,deadline:iso(BASE+5*QUARTER)});
  assert.equal(JSON.stringify(health).includes(marker),false);assert.equal(Object.hasOwn(health,'spentCents'),false);
  delete s.observerConnection.lastReceipt.diagnostics.workflow;assert.equal(frame(s,now-10,now).lastReceipt.diagnostics.workflow,null);
});
test('sampled timing diagnostics retain observed delays but reject arbitrary or unbounded values',()=>{
  const now=BASE+50000,s=snapshot(now);
  s.observerConnection.lastReceipt={at:iso(now),cycleId:2,status:'received',diagnostics:{
    networkMs:60000,refreshMs:0,eventCaptureMs:1500,spotCaptureMs:2950,eventAttempts:3,spotAttempts:2,
    retryRole:'spot',rereadRole:'none',private:'PRIVATE_TIMING_CANARY'}};
  let d=frame(s,now-10,now).lastReceipt.diagnostics;
  for(const key of ['networkMs','refreshMs','eventCaptureMs','spotCaptureMs','eventAttempts','spotAttempts','retryRole','rereadRole'])
    assert.equal(d[key],s.observerConnection.lastReceipt.diagnostics[key]);
  Object.assign(s.observerConnection.lastReceipt.diagnostics,{networkMs:-1,refreshMs:60001,eventCaptureMs:1.5,
    spotCaptureMs:'PRIVATE_TIMING_CANARY',eventAttempts:4,spotAttempts:-1,retryRole:'PRIVATE_TIMING_CANARY',rereadRole:{private:true}});
  d=frame(s,now-10,now).lastReceipt.diagnostics;
  for(const key of ['networkMs','refreshMs','eventCaptureMs','spotCaptureMs','eventAttempts','spotAttempts','retryRole','rereadRole'])assert.equal(d[key],null);
  assert.equal(JSON.stringify(d).includes('PRIVATE'),false);
});

test('navigation trace retains bounded recovery facts without arbitrary diagnostics or private extras',()=>{
  const now=BASE+50000,s=snapshot(now),privateMarker='PRIVATE_DIAGNOSTIC_CANARY';
  s.collectorDiagnostics={at:iso(now),phase:'hub',plannedAction:'FIND_CURRENT',attemptedAction:'RELOAD',
    recoveryAttemptCount:2,currentControlCount:0,discoveryCandidateCount:3,titleRecognized:false,
    windowVerified:false,termsVerified:false,windowStart:iso(BASE),windowEnd:iso(BASE+QUARTER),
    publicFeedStatus:'unavailable',sourceUrl:privateMarker,selectedSide:privateMarker,extra:privateMarker};
  const trace=frame(s,now-10,now).navigation;
  assert.deepEqual(trace,{at:iso(now),phase:'hub',plannedAction:'FIND_CURRENT',attemptedAction:'RELOAD',
    recoveryAttemptCount:2,currentControlCount:0,discoveryCandidateCount:3,titleRecognized:false,
    windowVerified:false,termsVerified:false,windowStart:iso(BASE),windowEnd:iso(BASE+QUARTER),publicFeedStatus:'unavailable'});
  assert.equal(JSON.stringify(trace).includes(privateMarker),false);
  for(const key of Object.keys(s.collectorDiagnostics))s.collectorDiagnostics[key]=privateMarker;
  assert.ok(Object.values(frame(s,now-10,now).navigation).every(value=>value===null));
  s.collectorDiagnostics=null;assert.equal(frame(s,now-10,now).navigation,null);
  s.collectorPhase='clock_uncertain';s.collectorPhaseAt=iso(now);
  assert.equal(frame(s,now-10,now).collectorPhase,'clock_uncertain');
  assert.equal(frame(s,now-10,now).collectorPhaseAt,iso(now));
  s.collectorPhase=privateMarker;s.collectorPhaseAt=privateMarker;
  assert.equal(frame(s,now-10,now).collectorPhase,null);
  assert.equal(frame(s,now-10,now).collectorPhaseAt,null);
});

test('reader only makes one fixed local GET; errors never log response bodies or exception text',async()=>{
  const now=BASE+50000;let calls=0;
  const success=await readSnapshot(async(url,options)=>{calls++;assert.equal(url,'http://127.0.0.1:8765/snapshot');
    assert.equal(options.method,'GET');assert.equal(options.redirect,'error');assert.equal(options.credentials,'omit');
    return {ok:true,text:async()=>JSON.stringify(snapshot(now)),headers:{get:()=>null}};},()=>now);
  assert.equal(calls,1);assert.equal(evaluate(success).ready,true);
  const failure=await readSnapshot(async()=>{throw Error('PRIVATE_FIXTURE');},()=>now);
  assert.equal(failure.error,'request_failed');assert.equal(JSON.stringify(failure).includes('PRIVATE'),false);
  const malformed=await readSnapshot(async()=>({ok:true,text:async()=>'{PRIVATE',headers:{get:()=>null}}),()=>now);
  assert.equal(malformed.error,'invalid_json');
});
