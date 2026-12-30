const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const Acquisition=require('../extension/acquisition.js');
const Market=require('../extension/market.js');
const PublicRecords=require('../extension/public-records.js');
const AutoPolicy=require('../extension/auto-policy.js');
const Proposals=require('../extension/proposals.js');
const OrderSizing=require('../extension/order-sizing.js');
const now=Date.parse('2026-11-14T23:34:00Z');
const iso=offset=>new Date(now+offset).toISOString();
const request={generation:'session-a',cycleId:1,at:iso(0)};
function capture(kind,offset=0){return {status:'captured',kind,generation:'session-a',cycleId:1,
  documentId:kind+'-doc',sourceUrl:kind==='event'?'https://robinhood.com/events/example':'https://robinhood.com/crypto/BTC',readAt:iso(offset),
  ...(kind==='event'?{observation:{observedAt:iso(offset)}}:{spot:{price:'$64,123.45',observedAt:iso(offset)}})};}

test('paired captures require the same generation, deadline and bounded skew',()=>{
  const good=Acquisition.pair(capture('event'),capture('spot',1000),request,now+1000);
  assert.equal(good.status,'paired');assert.equal(good.observation.spotContext.price,'$64,123.45');
  assert.equal(good.observation.acquisition.pairSkewMs,1000);
  assert.equal(Acquisition.pair(capture('event'),capture('spot',2001),request,now+2001).status,'skewed');
  assert.equal(Acquisition.pair(capture('event'),capture('spot'),request,now+5000).status,'stale');
  assert.equal(Acquisition.pair(capture('event'),{...capture('spot'),generation:'old'},request,now).status,'incomplete');
  assert.equal(Acquisition.pair(capture('event'),{...capture('spot'),cycleId:2},request,now).status,'incomplete');
  assert.equal(Acquisition.pair(capture('event'),null,request,now).status,'incomplete');
});

test('unchanged DOM reads do not establish or extend price feed freshness',()=>{
  const track=Acquisition.createSourceTracker();
  assert.equal(track('BTC','$64,123.45',now).sourceStatus,'unknown');
  assert.equal(track('BTC','$64,123.45',now+1000).lastSourceUpdateAt,null);
  assert.equal(track('BTC','$64,123.46',now+2000).sourceStatus,'fresh');
  assert.equal(track('BTC','$64,123.46',now+6999).sourceStatus,'fresh');
  const stale=track('BTC','$64,123.46',now+7000);
  assert.equal(stale.sourceStatus,'stale');assert.equal(stale.lastSourceUpdateAt,iso(2000));
  assert.equal(track('BTC',null,now+8000).sourceStatus,'missing');
});

test('non-quarter event windows cannot become event identities',()=>{
  assert.equal(Market.windowUtc('November 14, 2026','BTC 15 min · 6:31–6:46 PM EST'),null);
  assert.equal(Market.roundKey({start:'2026-11-14T23:31:00Z',end:'2026-11-14T23:46:00Z'},'100.00','https://robinhood.com/events/example'),null);
});

function worker({reply,identify,publicBtc,publicBook,onWrite,eventIndex,automatic,workflow,provider,windows,startup,onFetch,sanitizeObservation=value=>value,blockedLogs=false,deadlineTimer=setTimeout,savedInterval,negotiated=false}={}){
  let time=now,listener;
  const state={enabled:true,eventTabId:1,spotTabId:2,collectorCommandId:5,history:[],intervalSeconds:savedInterval};
  const requests=[],writes=[],sockets=[],alarms=[],reloads=[],queries=[],publicRequests=[],bookRequests=[];
  const tabMap=new Map([[1,{url:'https://robinhood.com/events/example'}],[2,{url:'https://robinhood.com/crypto/BTC',active:false}]]);
  class ClockDate extends Date{constructor(...args){super(...(args.length?args:[time]));}static now(){return time;}}
  class Socket{
    constructor(url,protocols){this.url=url;this.protocols=protocols;this.protocol=negotiated?protocols[0]:'';this.readyState=0;this.sent=[];sockets.push(this);}
    send(message){this.sent.push(JSON.parse(message));}
    close(){this.readyState=3;this.onclose?.();}
  }
  const observation={sourceUrl:'https://robinhood.com/events/example',title:'BTC 15 min · 6:30–6:45 PM EST',window:{start:'2026-11-14T23:30:00Z',end:'2026-11-14T23:45:00Z'},terms:{verified:true},
    sourceHealth:{lastReadAt:iso(0),lastSourceUpdateAt:iso(0),sourceStatus:'fresh'},observedAt:iso(0),roundKey:'test-round'};
  const chrome={windows,storage:{onChanged:{addListener(fn){this.fire=fn;}},local:{async get(keys){return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,state[key]]));},async set(value){Object.assign(state,value);}}},
    tabs:{async get(id){return tabMap.get(id);},async query(options){queries.push(options);return [...tabMap].map(([id,tab])=>({id,...tab}));},
      onActivated:{addListener(fn){this.fire=fn;}},
      onUpdated:{addListener(fn){this.fire=fn;}},onReplaced:{addListener(fn){this.fire=fn;}},
      async reload(id){reloads.push(id);},async sendMessage(id,message){requests.push({id,message});
      if(message.type==='identifyObserverRole')return identify?identify(id,message):roleIdentity(tabMap.get(id)?.url,message,time);
      if(reply)return reply(id,message);
      const kind=tabMap.get(id)?.url?.includes('/events/')?'event':'spot',sourceUrl=tabMap.get(id)?.url?.split('?')[0],at=new Date(time).toISOString();
      return {...capture(kind,time-now),sourceUrl,generation:message.generation,cycleId:message.cycleId,
        ...(kind==='event'?{eventIndex,observation:{...observation,sourceUrl,observedAt:at,sourceHealth:{lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'}}}
          :{spot:{price:'$64,123.45',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'}})};}},
    runtime:{id:'owned',getURL:path=>'chrome-extension://owned/'+path,onMessage:{addListener(fn){listener=fn;}}},
    alarms:{create(name,settings){alarms.push({name,settings});},onAlarm:{addListener(fn){this.fire=fn;}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{
    chrome,Date:ClockDate,WebSocket:Socket,Acquisition,AbortSignal,setTimeout:deadlineTimer,clearTimeout,TextEncoder,
    ...(startup?{CompanionStartup:startup(chrome,()=>time)}:{}),
    ...(automatic?{AutoSession:{create:()=>automatic}}:{}),
    ...(workflow?{WorkflowSession:{create:()=>workflow},AutoPolicy,Proposals,OrderSizing}:{}),
    crypto:require('node:crypto').webcrypto,
    PublicRecords:{...PublicRecords,sanitizeObservation,mergeObservations:(prior,next)=>next},
    fetch:async(url,options)=>{
      onFetch?.(url,options);
      if(provider&&url==='http://127.0.0.1:8765/provider/status')return Response.json(provider);
      if(url==='http://127.0.0.1:8765/entry'){
        assert.equal(options.method,undefined);
        return new Response(JSON.stringify({roundKey:state.observation?.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:new Date(time).toISOString()}));
      }
      if(url==='http://127.0.0.1:8765/public-btc'){publicRequests.push({url,options});return publicBtc?publicBtc(url,options):new Response('{}');}
      if(url==='http://127.0.0.1:8765/public-book'){bookRequests.push({url,options});return publicBook?publicBook(url,options):new Response('{}');}
      const record=JSON.parse(options.body);writes.push(record);onWrite?.(record);
      return blockedLogs?new Promise(()=>{}):new Response('{}');},
  });
  const socket=sockets[0];if(!startup){socket.readyState=1;socket.onopen();}
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  return {state,requests,writes,socket,sockets,alarms,chrome,tabMap,flush,observation,reloads,queries,publicRequests,bookRequests,
    research(message){return new Promise(resolve=>listener(message,{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));},
    publicBtc(message={},sender={id:'owned',tab:{id:2,url:'https://robinhood.com/crypto/BTC'},frameId:0}){
      return new Promise(resolve=>{if(!listener({type:'publicBtc',sourceUrl:'https://robinhood.com/crypto/BTC',documentId:'btc-doc',...message},sender,resolve))resolve({status:'unavailable'});});},
    spot(message){return new Promise(resolve=>listener({type:'spot',...message},{id:'owned',tab:{id:2,url:'https://robinhood.com/crypto/BTC'},frameId:0},resolve));},
    tick(cycleId=1,generation='session-a',flags={}){socket.onmessage({data:JSON.stringify({type:'collect',generation,cycleId,at:new Date(time).toISOString(),...flags})});},
    private(message){return new Promise(resolve=>listener({type:'privateTicket',...message},{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));},
    setNow(value){time=value;},panel(){return new Promise(resolve=>listener({type:'panelTick'},{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));}};
}

test('the background worker waits for the current Settings acknowledgement before capturing without a panel',async()=>{
  const f=worker({savedInterval:3,negotiated:true,sanitizeObservation:PublicRecords.sanitizeObservation,
    reply(id,message){
      if(id===1)return chartFixture(message);
      const health={price:'$64,123.45',observedAt:iso(0),lastReadAt:iso(0),lastSourceUpdateAt:iso(0),sourceStatus:'fresh'};
      return {...capture('spot'),generation:message.generation,cycleId:message.cycleId,spot:health};
    }});
  const setting=()=>f.socket.sent.findLast(message=>message.type==='sampling_interval');
  const confirm=message=>f.socket.onmessage({data:JSON.stringify({...message,generation:'session-a'})});
  const apply=async value=>{
    const oldValue=f.state.intervalSeconds;
    f.state.intervalSeconds=value;
    f.chrome.storage.onChanged.fire({intervalSeconds:{oldValue,newValue:value}},'local');
    await f.flush();return setting();
  };
  await f.flush();const first=setting();assert.equal(first.intervalSeconds,3);
  f.tick(1);await f.flush();assert.equal(f.writes.length,0);
  confirm(first);f.tick(2);await f.flush();
  assert.equal(f.requests.findLast(x=>x.message.type==='capturePair').message.intervalSeconds,3);
  assert.equal(f.state.observerConnection.generation,'session-a');
  assert.equal(f.state.observerConnection.intervalSeconds,3);
  assert.equal(f.writes.filter(x=>x.type==='observation').length,1);
  const faster=await apply(1);assert.equal(faster.intervalSeconds,1);
  confirm(first);f.tick(3);await f.flush();assert.equal(f.writes.filter(x=>x.type==='observation').length,1);
  confirm(faster);f.tick(4);await f.flush();assert.equal(f.state.observerConnection.intervalSeconds,1);
  const slower=await apply(15);assert.equal(slower.intervalSeconds,15);confirm(slower);
  assert.equal(f.state.observerConnection.intervalSeconds,15);
  const bad=await apply(60);assert.equal(bad.intervalSeconds,null);confirm(bad);
  f.tick(5);await f.flush();assert.equal(f.socket.sent.at(-1).status,'unavailable');
  assert.equal(f.state.intervalSeconds,60);
  assert.equal(f.state.observerConnection.intervalSeconds,null);
  assert.equal(f.socket.sent.some(x=>/submit|review|prepare/i.test(x.type)),false);
});

test('only the paired record transports the allowlisted displayed price outside market evidence',async()=>{
  for(const [eventIndex,expected] of [
    [{status:'observed',usd:49100.23,other:'discard'},{status:'observed',usd:49100.23}],
    [{status:'observed',usd:'private'},{status:'ambiguous'}],
    [{status:'missing',usd:50000},{status:'missing'}],
  ]){
    const f=worker({eventIndex});
    f.tick();await f.flush();
    assert.deepEqual(f.writes[0].eventIndex,expected);
    assert.equal(f.writes[0].observation.acquisition.status,'paired');
    assert.equal('eventIndex' in f.writes[0].observation,false);
    assert.equal('eventIndex' in f.state.observation,false);
  }
});

function chartFixture(message,mutate=()=>{},offset=0){
  const sourceUrl='https://robinhood.com/events/example',title='BTC 15 min · 6:30–6:45 PM EST';
  const about='Will BTC be at or above the $63,713.28 target price at the end of the 15-minute window (6:30 PM - 6:45 PM EST)? '
    +"The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "
    +"Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:45 PM EST on Saturday, November 14, 2026.";
  const terms=Market.parseAbout(about,title,null);
  const instrumentId='22222222-2222-4222-8222-222222222222',eventId='11111111-1111-4111-8111-111111111111';
  const roundKey=Market.roundKey(terms.window,terms.threshold,sourceUrl);
  const evidence={kind:'companion-public-book',sourceUrl,roundKey,instrumentId,eventId,symbol:'BTC15M-26NOV141845-45',
    quoteState:'active',eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',
    sourceUpdatedAt:iso(offset-1000),receivedAt:iso(offset-500),validatedAt:iso(offset),identityVerifiedAt:iso(offset),metadataReceivedAt:iso(offset-500)};
  const result={...capture('event',offset),generation:message.generation,cycleId:message.cycleId,
    eventIndex:{status:'observed',usd:64123.45,irrelevant:'strip me'},
    observation:{sourceUrl,title,terms,window:terms.window,exchangeContractId:instrumentId,observedAt:iso(offset),
      sourceHealth:{sourceStatus:'fresh',lastReadAt:iso(offset),lastSourceUpdateAt:iso(offset-1000)},
      pairs:[{side:'YES',bid:32,ask:33},{side:'NO',bid:74,ask:75}].map(pair=>({...pair,threshold:terms.threshold,condition:'or above',
        provenance:'companion-public-book',observedAt:iso(offset-1000),quoteEvidence:{...evidence}})),labels:['unrelated text']}};
  mutate(result);
  return result;
}

function partialChartFixture(message,offset,mutate=()=>{}){
  const result=chartFixture(message,undefined,offset);
  const observation=result.observation;
  observation.pairs[0].bid=null;
  observation.pairs[1].bid=null;
  observation.pairs[1].ask=null;
  const partial={...result,status:'incomplete',observation:null,chartObservation:observation};
  mutate(partial);
  return partial;
}

test('partial chart-only sends a last-second verified price, leaving both missing quotes and incomplete ACK intact',async()=>{
  const cutoff=Date.parse('2026-11-14T23:45:00Z'),offset=cutoff-now-300;
  const f=worker({sanitizeObservation:PublicRecords.sanitizeObservation,reply(id,message){
    if(id===1)return partialChartFixture(message,offset);
    const at=iso(offset);
    return {...capture('spot',offset),generation:message.generation,cycleId:message.cycleId,
      spot:{price:'$64,123.45',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'}};
  }});
  f.setNow(now+offset);
  f.tick(1,'session-a',{chartEvent:true});await f.flush();
  assert.deepEqual(f.socket.sent.map(m=>m.type),['chart_event','cycle']);
  const [chart,ack]=f.socket.sent;
  assert.equal(chart.eventReadAt,iso(offset));
  assert.deepEqual(chart.observation.pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',null,33],['NO',null,null]]);
  assert.equal(ack.status,'incomplete');assert.equal(ack.diagnostics.eventResult,'incomplete');
  assert.equal(f.state.observation,undefined);assert.equal(f.state.collectorReadyCommandId,null);
  assert.ok(f.writes.every(r=>r.type==='spot'));
});

test('partial chart-only rejects missing proof, quote ambiguity and stale callback ownership',async()=>{
  const cutoff=Date.parse('2026-11-14T23:45:00Z'),offset=cutoff-now-300;
  const cases={
    undisclosed:(f,r)=>{delete r.chartObservation;},
    capturedInstead:(f,r)=>{r.status='captured';},
    noQuote:(f,r)=>{r.chartObservation.pairs[0].ask=null;},
    implicitNull:(f,r)=>{delete r.chartObservation.pairs[1].ask;},
    malformedQuote:(f,r)=>{r.chartObservation.pairs[0].ask='33';},
    noOppositeRow:(f,r)=>{r.chartObservation.pairs.pop();},
    duplicateRow:(f,r)=>{r.chartObservation.pairs.push(r.chartObservation.pairs[0]);},
    duplicateSide:(f,r)=>{r.chartObservation.pairs[1].side='YES';},
    wrongEvent:(f,r)=>{r.chartObservation.pairs[1].quoteEvidence.eventId='33333333-3333-4333-8333-333333333333';},
    wrongRoute:(f,r)=>{r.sourceUrl='https://robinhood.com/events/new-round';},
    inactive:(f,r)=>{r.chartObservation.pairs[1].quoteEvidence.eventState='ARSENAL_EVENT_STATE_CLOSED';},
    stale:(f,r)=>{r.chartObservation.sourceHealth.lastSourceUpdateAt=iso(offset-5000);},
    staleEmptyRow:(f,r)=>{
      const row=r.chartObservation.pairs[1],at=iso(offset-5000);
      row.observedAt=at;
      Object.assign(row.quoteEvidence,{sourceUpdatedAt:at,receivedAt:at,validatedAt:at,identityVerifiedAt:at,metadataReceivedAt:at});
    },
    ambiguousIndex:(f,r)=>{r.eventIndex={status:'ambiguous'};},
    changedCommand:f=>{f.state.collectorCommandId++;},
    stopped:f=>{f.state.enabled=false;},
    cutoff:f=>{f.setNow(cutoff);},
  };
  for(const [label,mutate] of Object.entries(cases)){
    let sendEvent;
    const f=worker({sanitizeObservation:PublicRecords.sanitizeObservation,reply(id,message){
      if(id!==1)return {status:'incomplete'};
      return new Promise(resolve=>{sendEvent=()=>resolve(partialChartFixture(message,offset,result=>mutate(f,result)));});
    }});
    f.setNow(now+offset);f.tick(1,'session-a',{chartEvent:true});await f.flush();
    sendEvent();await f.flush();
    assert.ok(f.socket.sent.every(m=>m.type!=='chart_event'),label);
    assert.equal(f.state.observation,undefined,label);
  }
});

test('chart-only sends a realistic verified market before stalled spot, without advancing pair or readiness',async()=>{
  const timers=[],f=worker({sanitizeObservation:PublicRecords.sanitizeObservation,
    deadlineTimer(fn,ms){const timer=setTimeout(fn,60000);timers.push({fn,ms,timer});return timer;},
    reply(id,message){return id===1?chartFixture(message):new Promise(()=>{});}});
  try{
    f.tick(1,'session-a',{chartEvent:true});await f.flush();
    assert.equal(f.requests.filter(r=>r.message.type==='capturePair'&&r.id===2).length,1);
    const [chart]=f.socket.sent;
    assert.equal(f.socket.sent.length,1);
    assert.deepEqual(Object.keys(chart).sort(),['cycleId','eventIndex','eventReadAt','generation','observation','type']);
    assert.deepEqual([chart.type,chart.generation,chart.cycleId,chart.eventReadAt],['chart_event','session-a',1,iso(0)]);
    assert.deepEqual(chart.eventIndex,{status:'observed',usd:64123.45});
    assert.deepEqual(chart.observation.pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',32,33],['NO',74,75]]);
    assert.equal(chart.observation.exchangeContractId,'22222222-2222-4222-8222-222222222222');
    const bytes=Buffer.byteLength(JSON.stringify(chart));
    assert.ok(bytes>1536&&bytes<=8192,bytes);
    for(const key of ['spotContext','acquisition','labels','quotes','selectedSide'])assert.equal(key in chart.observation,false);
    assert.equal(f.state.collectorReadyCommandId,undefined);assert.equal(f.state.observation,undefined);assert.deepEqual(f.writes,[]);
    const settleSpot=()=>timers.filter(t=>t.ms===1500).at(-1).fn();
    f.setNow(now+1500);settleSpot();await f.flush();
    f.setNow(now+3000);settleSpot();await f.flush();
    assert.deepEqual(f.socket.sent.map(m=>m.type),['chart_event','cycle']);
    assert.equal(f.socket.sent[1].status,'incomplete');
    assert.equal(f.socket.sent[1].diagnostics.retryRole,'spot');
    assert.equal(f.state.observation,undefined);assert.deepEqual(f.writes,[]);
  }finally{for(const timer of timers)clearTimeout(timer.timer);}
});

test('chart-only leaves a valid paired acknowledgment and record on the normal path',async()=>{
  const f=worker({sanitizeObservation:PublicRecords.sanitizeObservation,reply(id,message){
    if(id===1)return chartFixture(message);
    return {...capture('spot'),generation:message.generation,cycleId:message.cycleId,
      spot:{price:'$64,123.45',observedAt:iso(0),lastReadAt:iso(0),lastSourceUpdateAt:iso(0),sourceStatus:'fresh'}};
  }});
  f.tick(1,'session-a',{chartEvent:true});await f.flush();
  assert.deepEqual(f.socket.sent.map(m=>m.type),['chart_event','cycle']);
  assert.equal(f.socket.sent[1].status,'received');
  assert.equal(f.state.observation.acquisition.status,'paired');
  assert.equal(f.writes.length,1);assert.equal(f.writes[0].type,'observation');
  assert.equal(f.writes[0].observation.acquisition.status,'paired');
});

test('chart-only validation cannot delay a paired acknowledgment or send after it',async()=>{
  const f=worker({sanitizeObservation:PublicRecords.sanitizeObservation,reply(id,message){
    if(id===1)return chartFixture(message);
    return {...capture('spot'),generation:message.generation,cycleId:message.cycleId,
      spot:{price:'$64,123.45',observedAt:iso(0),lastReadAt:iso(0),lastSourceUpdateAt:iso(0),sourceStatus:'fresh'}};
  }});
  let finishChartCheck;
  const storage=f.chrome.storage.local,get=storage.get;
  storage.get=keys=>keys.includes('collectorActivationPending')
    ?new Promise(resolve=>{finishChartCheck=()=>resolve(get(keys));})
    :get(keys);
  f.tick(1,'session-a',{chartEvent:true});await f.flush();
  assert.equal(typeof finishChartCheck,'function');
  assert.deepEqual(f.socket.sent.map(m=>[m.type,m.status]),[['cycle','received']]);
  assert.equal(f.state.observation.acquisition.status,'paired');
  finishChartCheck();await f.flush();
  assert.equal(f.socket.sent.length,1);
});

test('chart-only requires the companion to advertise exact support on the collect frame',async()=>{
  for(const capability of [undefined,false,'true']){
    const f=worker({sanitizeObservation:PublicRecords.sanitizeObservation,reply(id,message){
      return id===1?chartFixture(message):{status:'incomplete'};
    }});
    f.tick(1,'session-a',{chartEvent:capability});await f.flush();
    assert.deepEqual(f.socket.sent.map(m=>[m.type,m.status]),[['cycle','incomplete']]);
    assert.deepEqual(f.writes,[]);
  }
});

test('chart-only rejects stale, malformed and superseded event replies',async()=>{
  const cases={
    stale:(f,r)=>{r.observation.sourceHealth.lastSourceUpdateAt=iso(-5000);},
    partial:(f,r)=>{r.observation.pairs.pop();},
    noVenueProof:(f,r)=>{delete r.observation.pairs[0].quoteEvidence.quoteState;},
    conflict:(f,r)=>{r.observation.conflicts=['Conflicting quotes for one side'];},
    missingIndex:(f,r)=>{r.eventIndex={status:'missing'};},
    fakeIndex:(f,r)=>{r.eventIndex.usd='64123.45';},
    tooPrecise:(f,r)=>{r.eventIndex.usd=64123.456;},
    outdatedCycle:(f,r)=>{r.cycleId=0;},
    stopped:f=>{f.state.enabled=false;},
    commandChanged:f=>{f.state.collectorCommandId++;},
    starting:f=>{f.state.collectorActivationPending=5;},
    cutoff:f=>{f.setNow(Date.parse('2026-11-14T23:45:00Z'));},
    navigation:f=>{f.tabMap.get(1).pendingUrl='https://robinhood.com/events/next';},
    disconnected:f=>{f.socket.close();},
  };
  for(const [label,mutate] of Object.entries(cases)){
    let eventReply;
    const f=worker({sanitizeObservation:PublicRecords.sanitizeObservation,reply(id,message){
      if(id===1)return new Promise(resolve=>{eventReply=()=>resolve(chartFixture(message,result=>mutate(f,result)));});
      return {status:'incomplete'};
    }});
    f.tick(1,'session-a',{chartEvent:true});await f.flush();eventReply();await f.flush();
    assert.equal(f.socket.sent.some(m=>m.type==='chart_event'),false,label);
    assert.equal(f.state.observation,undefined,label);
  }
});

// Run the real startup incident policy. Only the native port, browser and clock are simulated.
async function reconnectWorker(fault='ready'){
  const Startup=require('../extension/companion-startup.js');
  const session={observerInitialized:true},checks=[],timers=new Set(),actions=[];
  const automatic={status:()=>({state:'disarmed'}),arm(){actions.push('arm');},tick(){actions.push('tick');},disarm(){}};
  const f=worker({automatic,onFetch(url,options){
    if(options?.method==='POST'&&!['/records','/public-book'].includes(new URL(url).pathname))actions.push(url);
  },startup(chrome,clock){
    chrome.storage.session={async get(key){return {[key]:session[key]};},async set(value){Object.assign(session,value);}};
    chrome.runtime.connectNative=()=>{
      let receive;
      return {onMessage:{addListener(fn){receive=fn;}},onDisconnect:{addListener(){}},disconnect(){},postMessage(request){
        const reply=value=>receive({v:1,requestId:request.requestId,...value});
        const ready=()=>reply({state:'ready_preserved',code:'COMPANION_READY',sourceHash:'a'.repeat(64),
          instanceId:'11111111-1111-4111-8111-111111111111'});
        checks.push({request,ready});
        if(checks.length!==2||fault==='ready')queueMicrotask(ready);
        else if(fault!=='timeout')queueMicrotask(()=>reply({state:'blocked',code:fault}));
      }};
    };
    const setTimer=(fn,ms)=>{const timer={fn,at:clock()+ms};timers.add(timer);return timer;};
    return {...Startup,create:options=>Startup.create({...options,now:clock,setTimer,clearTimer:t=>timers.delete(t),
      delay:ms=>new Promise(resolve=>setTimer(resolve,ms))})};
  }});
  await f.flush();
  assert.equal(checks.length,1);assert.equal(f.sockets.length,1);
  assert.ok(f.alarms.some(a=>a.name==='observer-reconnect'&&a.settings.periodInMinutes===0.5));
  let elapsed=0;
  async function advance(ms){
    const end=elapsed+ms;
    while(timers.size){
      const timer=[...timers].sort((a,b)=>a.at-b.at)[0];
      if(timer.at>now+end)break;
      timers.delete(timer);elapsed=timer.at-now;f.setNow(timer.at);timer.fn();await f.flush();
    }
    elapsed=end;f.setNow(now+elapsed);
  }
  async function alarm(ms=30000){
    await advance(ms);
    f.chrome.alarms.onAlarm.fire({name:'observer-reconnect'});await f.flush();
  }
  function open(socket){socket.readyState=1;socket.onopen();}
  async function collect(socket,generation,cycleId=1){
    socket.onmessage?.({data:JSON.stringify({type:'collect',generation,cycleId,at:iso(elapsed),jevRunning:false})});
    await f.flush();
  }
  async function pair(socket,generation){
    open(socket);await collect(socket,generation);
    const ack=socket.sent.at(-1);
    assert.deepEqual([ack?.type,ack?.generation,ack?.cycleId,ack?.status,ack?.diagnostics.pairStatus],
      ['cycle',generation,1,'received','paired']);
    assert.equal(f.state.observation.acquisition.generation,generation);
    assert.equal(f.state.collectorReadyCommandId,5);
  }
  function passive(recordTypes=['observation']){
    assert.deepEqual(actions,[]);assert.deepEqual(f.reloads,[]);
    assert.ok(f.requests.every(r=>r.message.type==='capturePair'));
    assert.ok(f.writes.every(r=>recordTypes.includes(r.type)));
    assert.ok(checks.every(c=>c.request.op==='ENSURE_STATUS'));
    assert.equal(new Set(checks.map(c=>c.request.requestId)).size,checks.length);
  }
  return {...f,checks,advance,alarm,collect,pair,passive,old:f.sockets[0]};
}

test('DEC25 reconnect: a recent accepted cycle preserves the connection and ordinary close refreshes immediately',async()=>{
  const f=await reconnectWorker();
  await f.pair(f.old,'before');
  await f.advance(29000);await f.collect(f.old,'before',2);await f.alarm(1000);
  assert.equal(f.sockets.length,1);assert.equal(f.checks.length,1);
  f.old.close();await f.flush();assert.equal(f.checks.length,2);assert.equal(f.sockets.length,2);
  await f.pair(f.sockets[1],'after');f.passive();
});

test('without a panel, an inactive frozen tab acknowledges the gap and resumes with a new pair',async()=>{
  const f=await reconnectWorker();
  const event=f.tabMap.get(1);
  event.active=true;
  await f.pair(f.old,'current');

  event.active=false;
  event.frozen=true;
  await f.advance(1000);
  await f.collect(f.old,'current',2);
  const gap=f.old.sent.at(-1);
  assert.deepEqual([gap.type,gap.cycleId,gap.diagnostics.eventResult,gap.diagnostics.pairStatus],
    ['cycle',2,'frozen','incomplete']);
  assert.equal(f.state.collectorReadyCommandId,null);
  assert.equal(f.state.observation.acquisition.cycleId,1);

  event.frozen=false;
  await f.advance(1000);
  await f.collect(f.old,'current',3);
  const recovered=f.old.sent.at(-1),pair=f.state.observation.acquisition;
  assert.deepEqual([recovered.status,recovered.diagnostics.pairStatus,pair.generation,pair.cycleId],
    ['received','paired','current',3]);
  assert.equal(f.state.collectorReadyCommandId,5);
  assert.equal(f.sockets.length,1);
  assert.deepEqual(f.writes.map(record=>record.type),['observation','spot','observation']);
  f.passive(['observation','spot']);
});

test('DEC25 reconnect: enabled observer outlives a timed-out native refresh and rejects late replies',async()=>{
  const f=await reconnectWorker('timeout');
  await f.advance(135000);await f.pair(f.old,'before');
  f.old.close();await f.flush();assert.equal(f.checks.length,2);
  await f.advance(20000);assert.equal(f.state.companionStartup.code,'STARTUP_TIMEOUT');
  f.checks[1].ready();await f.flush();assert.equal(f.sockets.length,1);
  for(let i=0;i<6&&f.sockets.length===1;i++)await f.alarm(i?30000:10000);
  assert.equal(f.checks.length,3,'a new native check must run within six alarm ticks');
  assert.equal(f.sockets.length,2);assert.equal(f.state.companionStartup.code,'COMPANION_READY');
  await f.pair(f.sockets[1],'after');
  await f.collect(f.old,'before',2);f.old.onclose?.();await f.flush();
  assert.equal(f.state.observation.acquisition.generation,'after');assert.equal(f.state.observerConnection.status,'connected');
  assert.equal(f.requests.length,4);assert.equal(f.writes.length,2);assert.equal(f.checks.length,3);f.passive();
});

for(const failure of ['PORT_OWNER_UNVERIFIED','HOST_RESPONSE_UNVERIFIED','stopped','never paired']){
  test('DEC25 reconnect: no automatic native retry when '+failure,async()=>{
    const f=await reconnectWorker(failure.includes('_')?failure:'timeout');
    await f.advance(135000);
    if(failure!=='never paired')await f.pair(f.old,'before');
    f.old.close();await f.flush();assert.equal(f.checks.length,2);
    if(failure==='stopped'){f.state.enabled=false;f.state.collectorCommandId++;}
    for(let i=0;i<6;i++)await f.alarm();
    assert.equal(f.checks.length,2);assert.equal(f.sockets.length,1);
    assert.equal(f.state.companionStartup.code,failure.includes('_')?failure:'STARTUP_TIMEOUT');f.passive();
  });
}

test('DEC25 reconnect: silence alone cannot reverify a stopped, changed, pending or unused command',async()=>{
  for(const reason of ['stop','changed','pending','never collected','during read']){
    const f=await reconnectWorker();
    if(reason!=='never collected')await f.pair(f.old,'before');
    const change=()=>{
      f.state.enabled=reason==='changed';f.state.collectorCommandId++;
      f.chrome.storage.onChanged.fire({enabled:{newValue:f.state.enabled},collectorCommandId:{newValue:6}},'local');
    };
    if(reason==='stop'||reason==='changed')change();
    if(reason==='pending')f.state.collectorActivationPending=5;
    if(reason==='during read'){
      const read=f.chrome.storage.local.get;
      f.chrome.storage.local.get=async keys=>{
        const value=await read(keys);
        if(value.collectorCommandId===5&&Array.isArray(keys)&&keys.includes('collectorActivationPending'))change();
        return value;
      };
    }
    for(let i=0;i<4;i++)await f.alarm(35000);
    assert.equal(f.checks.length,1,reason);assert.equal(f.sockets.length,1,reason);f.passive();
  }
});

test('DEC25 reconnect: a deliberate launcher retry can replace a never-used stalled connection once',async()=>{
  const f=await reconnectWorker();
  await f.alarm(35000);assert.equal(f.sockets.length,1);
  const status=await f.private({type:'COMPANION_ENSURE',retry:true});await f.flush();
  assert.equal(status.state,'ready_preserved');
  assert.equal(f.checks.length,2);assert.equal(f.sockets.length,2);
  await f.pair(f.sockets.at(-1),'verified');f.old.onclose();await f.flush();
  assert.equal(f.checks.length,2);f.passive();
});

test('DEC25 reconnect: a closing handle is retired and reverified before its delayed close event',async()=>{
  const f=await reconnectWorker();
  await f.pair(f.old,'before');
  f.old.readyState=2;f.old.close=()=>{};
  await f.alarm(1000);
  assert.equal(f.checks.length,2);assert.equal(f.sockets.length,2);
  f.old.onclose();await f.flush();
  await f.pair(f.sockets[1],'after');
  assert.equal(f.checks.length,2);f.passive();
});

for(const state of ['OPEN','CONNECTING']){
  test('DEC25 reconnect: silence in '+state+' is recovered even without a close event',async()=>{
    const f=await reconnectWorker();
    await f.advance(135000);await f.pair(f.old,'before');
    let silent=f.old;
    if(state==='CONNECTING'){
      f.old.close();await f.flush();silent=f.sockets[1];assert.equal(silent.readyState,0);
    }
    const count=f.sockets.length;
    silent.close=()=>{silent.readyState=2;};
    await f.alarm(14000);assert.equal(f.sockets.length,count);
    await f.advance(29000);
    if(state==='OPEN')await f.collect(silent,'before',1); // Duplicate cannot renew liveness.
    await f.alarm(1000);assert.equal(f.sockets.length,count+1);
    await f.pair(f.sockets.at(-1),'after');
    await f.collect(silent,'before',2);silent.onclose?.();await f.flush();
    assert.equal(f.state.observation.acquisition.generation,'after');assert.equal(f.requests.length,4);
    assert.equal(f.sockets.length,count+1);f.passive();
  });
}

test('a reconnect reuses only the current worker RAM tag and pauses its existing Auto intent',async()=>{
  let state='armed',recoveryPending=false,pauses=0,disarms=0;
  const automatic={status:()=>({state,recoveryPending}),pauseRecovery(){pauses++;state='paused';recoveryPending=true;},disarm(){disarms++;state='disarmed';recoveryPending=false;},tick(){}};
  const f=worker({automatic}),protocols=f.socket.protocols;
  assert.equal(protocols[0],'pmai-observer-v1');assert.match(protocols[1],/^instance-[0-9a-f-]{36}$/);
  f.tick(1,'session-a',{jevRunning:true,safety:{state:'healthy',ready:true,observerInstanceId:protocols[1].slice(9)}});await f.flush();
  f.socket.close();await f.flush();assert.equal(pauses,1);assert.equal(disarms,0);assert.equal(recoveryPending,true);
  f.chrome.alarms.onAlarm.fire({name:'observer-reconnect'});assert.deepEqual(f.sockets.at(-1).protocols,protocols);
  const replacement=worker();assert.notEqual(replacement.socket.protocols[1],protocols[1]);
  assert.doesNotMatch(JSON.stringify(f.state)+JSON.stringify(f.writes),new RegExp(protocols[1].slice(9)));
});

test('an unrecognized observer owner never retains automatic recovery authority',async()=>{
  let pauses=0,disarms=0;const automatic={status:()=>({state:'armed'}),pauseRecovery(){pauses++;},disarm(){disarms++;},tick(){}};
  const f=worker({automatic});f.socket.close();await f.flush();assert.equal(pauses,0);assert.equal(disarms,1);
});

test('a hanging storage read cannot delay the cycle receipt or let its late task publish',async()=>{
  const deadlines=[],f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;}}),get=f.chrome.storage.local.get;
  let release;f.chrome.storage.local.get=keys=>new Promise(resolve=>{release=()=>resolve(get(keys));});
  f.tick();await f.flush();assert.equal(f.socket.sent.length,0);assert.equal(f.requests.length,0);
  f.setNow(now+4500);deadlines.find(value=>value.ms===4500).fn();await f.flush();assert.equal(f.socket.sent[0].status,'timeout');
  f.chrome.storage.local.get=get;f.setNow(now+4501);f.tick(2);await f.flush();assert.equal(f.socket.sent[1].status,'received');
  const count=f.writes.length;release();await f.flush();assert.equal(f.writes.length,count);assert.equal(f.state.observation.acquisition.cycleId,2);
});

test('a hanging diagnostic write cannot delay successful receipt or the next pair',async()=>{
  const f=worker(),set=f.chrome.storage.local.set;
  f.chrome.storage.local.set=value=>value.acquisitionDiagnostics?new Promise(()=>{}):set(value);
  f.tick();await f.flush();assert.equal(f.socket.sent[0].status,'received');f.setNow(now+1000);f.tick(2);await f.flush();
  assert.equal(f.socket.sent[1].status,'received');assert.equal(f.state.observation.acquisition.cycleId,2);
});

test('a hanging tab lookup expires before ACK timeout and its late continuation cannot overwrite the next pair',async()=>{
  const deadlines=[],f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;}}),get=f.chrome.tabs.get;
  let release;f.chrome.tabs.get=id=>id===1?new Promise(resolve=>{release=()=>resolve(get(id));}):get(id);
  f.tick();await f.flush();f.setNow(now+4500);deadlines.find(value=>value.ms===4500).fn();await f.flush();
  assert.equal(f.socket.sent[0].status,'timeout');f.chrome.tabs.get=get;f.setNow(now+4501);f.tick(2);await f.flush();
  assert.equal(f.socket.sent[1].status,'received');release();await f.flush();assert.equal(f.state.observation.acquisition.cycleId,2);
  assert.deepEqual(f.writes.map(value=>value.observation?.acquisition?.cycleId),[2]);
});

test('the expired task finally cannot release the newer in-flight capture lease',async()=>{
  const deadlines=[],pending=[];let hold=true;
  const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>hold
    ?new Promise(resolve=>pending.push({id,message,resolve})):id===1?freshEvent(f.observation,message,4501):freshSpot(message,{readAt:iso(4501)})});
  const get=f.chrome.tabs.get;let release;
  f.chrome.tabs.get=id=>id===1?new Promise(resolve=>{release=()=>resolve(get(id));}):get(id);
  f.tick();await f.flush();f.setNow(now+4500);deadlines.find(value=>value.ms===4500).fn();await f.flush();
  f.chrome.tabs.get=get;f.setNow(now+4501);f.tick(2);await f.flush();assert.equal(pending.length,2);
  release();await f.flush();f.tick(3);await f.flush();assert.equal(f.socket.sent.at(-1).status,'coalesced');assert.equal(pending.length,2);
  for(const value of pending)value.resolve(value.id===1?freshEvent(f.observation,value.message,4501):freshSpot(value.message,{readAt:iso(4501)}));
  await f.flush();assert.equal(f.writes.length,0);hold=false;f.tick(4);await f.flush();
  assert.equal(f.socket.sent.at(-1).status,'received');assert.equal(f.state.observation.acquisition.cycleId,4);
});

test('an unresolved storage mutation fences later pairs across expiry, Stop and reconnect until it settles',async()=>{
  for(const change of ['expiry','stop','reconnect']){
    const deadlines=[],f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;}}),set=f.chrome.storage.local.set;
    let release,blocked=false;
    f.chrome.storage.local.set=value=>{
      if(value.observation&&!blocked){blocked=true;return new Promise(resolve=>{release=async()=>{await set(value);resolve();};});}
      return set(value);
    };
    f.tick();await f.flush();assert.equal(typeof release,'function');f.setNow(now+4500);
    deadlines.find(value=>value.ms===4500).fn();await f.flush();assert.equal(f.socket.sent[0].status,'timeout');
    if(change==='stop')f.state.enabled=false;
    let socket=f.socket,generation='session-a';
    if(change==='reconnect'){
      f.socket.close();assert.equal((await f.spot({price:'$65,000.00',observedAt:iso(4500)})).status,'busy');
      f.chrome.alarms.onAlarm.fire({name:'observer-reconnect'});socket=f.sockets.at(-1);socket.readyState=1;socket.onopen();generation='second';
    }
    f.setNow(now+4501);socket.onmessage({data:JSON.stringify({type:'collect',generation,cycleId:2,at:iso(4501)})});await f.flush();
    assert.equal(socket.sent.at(-1).status,'busy',change);assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
    await release();await f.flush();assert.equal(f.writes.length,0);assert.equal(f.state.collectorReadyCommandId,null);assert.equal(f.state.observationBinding,null);
    f.state.enabled=true;f.setNow(now+5001);socket.onmessage({data:JSON.stringify({type:'collect',generation,cycleId:3,at:iso(5001)})});await f.flush();
    assert.equal(socket.sent.at(-1).status,'received',change);assert.equal(f.state.observation.acquisition.cycleId,3);
    assert.deepEqual(f.writes.map(value=>value.observation?.acquisition?.cycleId),[3]);
  }
});

test('a pending standalone BTC mutation also fences a later complete pair until its invalid completion is discarded',async()=>{
  const deadlines=[];let incomplete=true;
  const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>id===1
    ?incomplete?{status:'incomplete'}:freshEvent(f.observation,message,5001):freshSpot(message,{readAt:iso(incomplete?0:5001)})});
  const set=f.chrome.storage.local.set;let release,blocked=false;
  f.chrome.storage.local.set=value=>{
    if(value.spot&&!value.observation&&!blocked){blocked=true;return new Promise(resolve=>{release=async()=>{await set(value);resolve();};});}
    return set(value);
  };
  f.tick();await f.flush();assert.equal(typeof release,'function');f.setNow(now+4500);deadlines.find(value=>value.ms===4500).fn();await f.flush();
  incomplete=false;f.setNow(now+4501);f.tick(2);await f.flush();assert.equal(f.socket.sent.at(-1).status,'busy');assert.equal(f.writes.length,0);
  await release();await f.flush();assert.equal(f.writes.length,0);assert.equal(f.state.collectorReadyCommandId,null);
  f.setNow(now+5001);f.tick(3);await f.flush();assert.equal(f.socket.sent.at(-1).status,'received');
  assert.deepEqual(f.writes.map(value=>value.observation?.acquisition?.cycleId),[3]);
});

function roleIdentity(url,message,time=now){
  const readAt=new Date(time).toISOString(),sourceUrl=url?.split('?')[0];
  const common={status:'identified',generation:message.generation,cycleId:message.cycleId,documentId:'identified-doc',sourceUrl,readAt};
  if(sourceUrl==='https://robinhood.com/crypto/BTC')return {...common,kind:'spot',spot:{price:'$64,123.45',observedAt:readAt,
    lastReadAt:readAt,lastSourceUpdateAt:null,sourceStatus:'unknown'}};
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const about="Will the price of Bitcoin be at or above the $64,100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms=Market.parseAbout(about,title,null);
  const observation=PublicRecords.sanitizeObservation({title,terms,window:terms.window,sourceUrl,observedAt:readAt,pairs:[],
    sourceHealth:{lastReadAt:readAt,lastSourceUpdateAt:null,sourceStatus:'unknown'}});
  return {...common,kind:'event',observation};
}

function publicBtcBody(){return {status:'fresh',spot:{price:'$64,124.56',observedAt:iso(0),lastReadAt:iso(0),
  lastSourceUpdateAt:iso(-1000),sourceStatus:'fresh',sourceEvidence:{kind:'robinhood-public-btc',
    pairId:'3d961844-d360-45fc-989b-f6fca761d511',symbol:'BTCUSD',sourceUpdatedAt:iso(-1000),receivedAt:iso(-500)}}};}

test('public BTC forwarding uses only loopback GET for a current top-frame BTC document',async()=>{
  const f=worker({publicBtc:()=>new Response(JSON.stringify(publicBtcBody()))});
  const result=await f.publicBtc();assert.equal(result.status,'fresh');assert.equal(result.documentId,'btc-doc');
  assert.equal(result.spot.lastSourceUpdateAt,iso(-1000));assert.equal(f.publicRequests.length,1);
  assert.equal(f.publicRequests[0].options.method,'GET');assert.equal(f.publicRequests[0].options.credentials,'omit');
  assert.equal(f.publicRequests[0].options.body,undefined);assert.equal(f.writes.length,0);
  for(const sender of [{id:'foreign',tab:{id:2,url:'https://robinhood.com/crypto/BTC'},frameId:0},
    {id:'owned',tab:{id:1,url:'https://robinhood.com/events/example'},frameId:0},
    {id:'owned',tab:{id:2,url:'https://robinhood.com/crypto/BTC'},frameId:1}]){
    assert.equal((await f.publicBtc({},sender)).status,'unavailable');
  }
  assert.equal(f.publicRequests.length,1);
});

test('late public BTC forwarding cannot survive pause, session, same-URL navigation, stale source or wrong identity',async()=>{
  for(const change of ['pause','session','navigation','stale','identity']){
    let release;const f=worker({publicBtc:()=>new Promise(resolve=>{release=()=>{
      const body=publicBtcBody();if(change==='identity')body.spot.sourceEvidence.symbol='ETHUSD';
      resolve(new Response(JSON.stringify(body)));
    };})});
    const pending=f.publicBtc();await f.flush();
    if(change==='pause')f.state.enabled=false;
    if(change==='session')f.state.collectorCommandId++;
    if(change==='navigation')f.chrome.tabs.onUpdated.fire(2,{status:'loading'});
    if(change==='stale')f.setNow(now+5000);
    release();assert.equal((await pending).status,'unavailable',change);assert.equal(f.writes.length,0);
  }
});

test('missing role IDs reattach to unique verified existing tabs across windows before collecting',async()=>{
  const f=worker();f.tabMap.delete(1);f.tabMap.delete(2);
  f.tabMap.set(11,{url:'https://robinhood.com/events/current-quarter?source=fixture',windowId:7});
  f.tabMap.set(12,{url:'https://robinhood.com/crypto/BTC?applink=fixture',windowId:8});
  f.tick();await f.flush();
  assert.equal(f.state.eventTabId,11);assert.equal(f.state.spotTabId,12);
  assert.ok(f.state.collectorCommandId>5);assert.equal(f.state.collectorReadyCommandId,null);
  assert.equal(f.state.observationBinding,null);assert.equal(f.writes.length,0);
  assert.equal(f.requests.filter(value=>value.message.type==='capturePair').length,0);
  assert.equal(f.socket.sent.at(-1).status,'reattached');assert.equal(f.queries.length,1);
  f.tick(2);await f.flush();
  assert.equal(f.socket.sent.at(-1).status,'received');assert.equal(f.state.observationBinding.eventTabId,11);
  assert.equal(f.state.observationBinding.collectorCommandId,f.state.collectorCommandId);
  assert.equal(f.state.observationBinding.sourceUrl,'https://robinhood.com/events/current-quarter');
  assert.deepEqual(f.writes.map(value=>value.type),['observation']);
});

test('ambiguous verified event candidates never choose an arbitrary tab or change focus',async()=>{
  const f=worker();f.tabMap.delete(1);
  f.tabMap.set(11,{url:'https://robinhood.com/events/current-one',active:false});
  f.tabMap.set(12,{url:'https://robinhood.com/events/current-two',active:true});
  f.tick();await f.flush();
  assert.equal(f.state.eventTabId,1);assert.equal(f.state.collectorCommandId,5);
  assert.equal(f.requests.filter(value=>value.message.type==='capturePair'&&value.id!==2).length,0);
});

test('an observed browser replacement identifies the intended tab among multiple verified candidates',async()=>{
  const f=worker();f.tabMap.delete(1);
  f.tabMap.set(11,{url:'https://robinhood.com/events/current-one'});f.tabMap.set(12,{url:'https://robinhood.com/events/current-two'});
  f.chrome.tabs.onReplaced.fire(12,1);f.tick();await f.flush();assert.equal(f.state.eventTabId,12);
});

test('a unique verified expired event can reattach for recovery but current candidates take precedence',async()=>{
  for(const currentCandidate of [false,true]){
    const f=worker({identify:(id,message)=>{
      const value=roleIdentity(f.tabMap.get(id).url,message);
      if(id===11){
        const title='BTC 15 min · 6:15–6:30 PM EST';
        const condition=value.observation.terms.condition.replace('before 6:30 PM EST on November','before 6:15 PM EST on November').replace('before 6:45 PM','before 6:30 PM');
        const terms=Market.parseAbout('Will the price of Bitcoin be at or above the $64,100.00 target price? '+condition,title,null);
        value.observation=PublicRecords.sanitizeObservation({...value.observation,title,terms,window:terms.window});value.recoveryOnly=true;
      }
      return value;
    }});
    f.tabMap.delete(1);f.tabMap.set(11,{url:'https://robinhood.com/events/expired'});
    if(currentCandidate)f.tabMap.set(12,{url:'https://robinhood.com/events/current'});
    f.tick();await f.flush();assert.equal(f.state.eventTabId,currentCandidate?12:11);
    assert.equal(f.state.observation,undefined);assert.equal(f.state.collectorReadyCommandId,null);assert.equal(f.writes.length,0);
  }
});

test('same-URL BTC navigation after its capture prevents paired and standalone publication',async()=>{
  for(const paired of [false,true]){
    let release;const f=worker({reply:(id,message)=>id===1?new Promise(resolve=>{release=()=>resolve(paired?{...capture('event'),observation:f.observation}:incompleteEvent(message));}):freshSpot(message)});
    f.tick();await f.flush();f.chrome.tabs.onUpdated.fire(2,{status:'loading'});release();await f.flush();
    assert.equal(f.state.observation,undefined);assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
  }
});

test('wrong routes can recover while unverifiable, expired, foreign and unknown Bitcoin candidates cannot bind',async()=>{
  for(const invalid of ['terms','expired','title','read','source','spot']){
    const f=worker({identify:(id,message)=>{
      const value=roleIdentity(f.tabMap.get(id).url,message);
      if(invalid==='terms')value.observation.terms=null;
      if(invalid==='expired')value.observation.window={start:iso(-1200000),end:iso(-300000)};
      if(invalid==='title')value.observation.title='BTC today';
      if(invalid==='read')value.readAt=iso(-5000);
      if(invalid==='source')value.sourceUrl='https://other.example/events/fixture';
      if(invalid==='spot')value.status='unavailable';
      return value;
    }});
    const spot=invalid==='spot';f.tabMap.set(spot?2:1,{url:'https://robinhood.com/crypto/ETH'});
    f.tabMap.set(11,{url:spot?'https://robinhood.com/crypto/BTC':'https://robinhood.com/events/current'});
    f.tabMap.set(12,{url:'https://other.example/events/btc-15-min'});
    f.tick();await f.flush();assert.equal(f.state[spot?'spotTabId':'eventTabId'],spot?2:1,invalid);
  }
  const f=worker();f.tabMap.set(1,{url:'https://robinhood.com/crypto/ETH'});
  f.tabMap.set(11,{url:'https://robinhood.com/events/current'});f.tick();await f.flush();assert.equal(f.state.eventTabId,11);
});

test('Stop, changed session, newer cycle, reconnect and candidate navigation supersede identification',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},f=>f.tick(2),f=>f.socket.close(),
    f=>f.tabMap.set(11,{url:'https://robinhood.com/events/different'}),f=>f.tabMap.set(1,{url:'https://robinhood.com/events/restored'})]){
    let release;const f=worker({identify:(id,message)=>new Promise(resolve=>{release=()=>resolve(roleIdentity('https://robinhood.com/events/current',message));})});
    f.tabMap.delete(1);f.tabMap.set(11,{url:'https://robinhood.com/events/current'});
    f.tick();await f.flush();assert.equal(typeof release,'function');change(f);await f.flush();release();await f.flush();
    assert.equal(f.state.eventTabId,1);assert.equal(f.state.observationBinding,undefined);
  }
});

test('same-ID URL rollover keeps its role and accepts a newly bound capture without discovery',async()=>{
  const f=worker();f.tick();await f.flush();assert.equal(f.state.observationBinding.eventTabId,1);
  f.tabMap.set(1,{url:'https://robinhood.com/events/new-quarter'});f.chrome.tabs.onUpdated.fire(1,{url:'https://robinhood.com/events/new-quarter'});
  await f.flush();assert.equal(f.state.observationBinding,null);f.tick(2);await f.flush();
  assert.equal(f.state.eventTabId,1);assert.equal(f.state.collectorCommandId,5);assert.equal(f.queries.length,0);
  assert.equal(f.state.observationBinding.sourceUrl,'https://robinhood.com/events/new-quarter');
});

test('event navigation during an in-flight capture cannot restore its cleared observation binding',async()=>{
  const pending=[];const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.state.observationBinding={collectorCommandId:5,eventTabId:1,sourceUrl:'https://robinhood.com/events/example',roundKey:'test-round'};
  f.tick();await f.flush();f.chrome.tabs.onUpdated.fire(1,{status:'loading'});await f.flush();
  for(const value of pending)value.resolve(value.id===1?{...capture('event'),observation:f.observation}:freshSpot(value.message));
  await f.flush();assert.equal(f.state.observationBinding,null);assert.equal(f.state.observation,undefined);
  assert.equal(f.writes.some(value=>value.type==='observation'),false);
});

test('role reattachment invalidates prepared reviews and ignores late PREPARE replies',async()=>{
  for(const delayed of [false,true]){
    let release;
    const prepared={snapshot:{binding:{roundKey:'test-round',documentId:'prior-document'},orders:{state:'known',items:[]}},
      status:{kind:'PAUSED'},order:{kind:'REVIEW_READY',review:{id:'old-review'}}};
    const f=worker({reply:(id,message)=>{
      if(message.event==='PREPARE')return delayed?new Promise(resolve=>{release=()=>resolve(prepared);}):prepared;
      return {status:{kind:'PAUSED'},order:{kind:'PAUSED'}};
    }});
    f.state.observation=f.observation;
    const preparation=f.private({event:'PREPARE',commandId:10});await f.flush();
    if(!delayed)assert.equal((await preparation).order.kind,'REVIEW_READY');
    f.tabMap.delete(1);f.tabMap.set(11,{url:'https://robinhood.com/events/current'});f.tick();await f.flush();
    assert.equal(f.state.eventTabId,11);
    if(delayed){release();await f.flush();assert.equal((await preparation).order.kind,'PAUSED');}
    const commit=await f.private({event:'COMMIT',commandId:11,reviewId:'old-review'});
    assert.equal(commit.order.kind,'PAUSED');assert.equal(f.requests.some(value=>value.message.event==='COMMIT'),false);
  }
});

test('role reattachment preserves an unresolved submission and prevents replay',async()=>{
  const run={state:'running',mode:'manual',limits:{minRating:6},stopPending:false,recoveryPending:false};
  const workflow={status:()=>run,publicStatus:()=>run,async refresh(){return run;},check(){},reserve(){},async observePrivate(){}};
  const provider={running:true,safety:{state:'healthy',ready:true}};
  let release,proposal,review,binding;
  const f=worker({workflow,provider,sanitizeObservation:PublicRecords.sanitizeObservation,reply:(id,message)=>{
    if(message.type==='capturePair')return id===1?chartFixture(message):freshSpot(message);
    if(message.event==='PREPARE')return {snapshot:{binding,observedAt:iso(0),orders:{state:'known',items:[]}},
      status:{kind:'PAUSED'},order:{kind:'REVIEW_READY',review}};
    if(message.event==='COMMIT')return new Promise(resolve=>{release=()=>resolve({order:{kind:'SUBMITTED'},status:{kind:'PAUSED'}});});
    return {status:{kind:'PAUSED'},order:{kind:'PAUSED'}};
  }});
  f.tick(1,'session-a',{jevRunning:true,safety:provider.safety});await f.flush();
  const {observation,spot,collectorCommandId,eventTabId}=f.state;
  assert.equal(observation.acquisition.status,'paired');
  assert.equal(f.state.collectorReadyCommandId,collectorCommandId);
  const {roundKey,sourceUrl}=observation,contractFingerprint=PublicRecords.contractFingerprint(observation);
  provider.lastForecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',
    probabilityYes:.5,strength:6,roundKey,contractFingerprint,inputObservation:observation,
    inputAsOf:iso(0),expiresAt:iso(4000),inputFingerprint:PublicRecords.marketFingerprint(observation,spot)};
  const model=AutoPolicy.buildScenarios({forecast:provider.lastForecast,observation,spot,running:true,
    position:{state:'none'},entryMode:'manual',executionBook:{scope:'app-owned-entry'}},now);
  const candidate=model.sides.YES.find(p=>p.action==='BUY');
  assert.equal(candidate.publicInputsReady,true);
  assert.equal(candidate.strength,run.limits.minRating);
  const authority=(await f.research({type:'RESEARCH_ENTRY_STATUS',roundKey})).authority;
  binding={roundKey,sourceUrl,contractFingerprint,documentId:'event-doc',tabId:eventTabId,collectorCommandId};
  proposal={...candidate,...binding,validFrom:now,validUntil:now+4000,entryAuthority:authority};
  review={id:'old-review',action:'BUY',side:proposal.side,quantity:proposal.quantity,limitCents:proposal.limits.recommendedCents,
    verified:true,feesCents:2,proposalId:proposal.id,binding};
  const prepared=await f.private({event:'PREPARE',commandId:10,proposal});
  assert.equal(prepared.order?.kind,'REVIEW_READY',JSON.stringify(prepared.order));

  const submission=f.private({event:'COMMIT',commandId:11,reviewId:'old-review'});await f.flush();
  assert.deepEqual(f.requests.filter(value=>value.message.event==='COMMIT').map(value=>value.id),[eventTabId]);
  assert.equal(typeof release,'function','the original native reply must be pending');
  f.tabMap.delete(eventTabId);f.tabMap.set(11,{url:'https://robinhood.com/events/current'});f.tick(2);await f.flush();
  assert.equal(f.state.eventTabId,11);
  release();await f.flush();
  assert.equal((await submission).order.kind,'UNKNOWN');
  const replay=await f.private({event:'COMMIT',commandId:12,reviewId:'old-review'});
  assert.equal(replay.order.kind,'UNKNOWN');
  assert.deepEqual(f.requests.filter(value=>value.message.event==='COMMIT').map(value=>value.id),[eventTabId]);
});

test('companion tick captures both inactive tabs concurrently and publishes without waiting for logs',async()=>{
  const f=worker({blockedLogs:true});f.tick();await f.flush();
  assert.deepEqual(f.requests.map(value=>value.id),[1,2]);
  assert.ok(f.requests.every(value=>value.message.type==='capturePair'));
  assert.equal(f.state.observation.spotContext.price,'$64,123.45');
  assert.equal(f.state.observation.acquisition.status,'paired');
  assert.equal(f.socket.sent[0].status,'received');
  assert.equal((await f.panel()).status,'background_owned');
  assert.equal(f.requests.length,2);assert.equal(f.alarms[0].settings.periodInMinutes,0.5);
});

test('late capture after Stop is discarded and overlapping ticks coalesce',async()=>{
  const pending=[];const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();assert.equal(pending.length,2);
  f.tick(2);await f.flush();assert.equal(f.socket.sent[0].status,'coalesced');
  f.state.enabled=false;
  for(const p of pending)p.resolve({...capture(p.id===1?'event':'spot'),generation:p.message.generation,cycleId:p.message.cycleId,
    ...(p.id===1?{observation:f.observation}:{})});
  await f.flush();assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('duplicate and changed-generation ticks are ignored within a connection',async()=>{
  const f=worker();f.tick();await f.flush();
  f.tick();f.tick(2,'another-session');await f.flush();
  assert.equal(f.requests.length,2);
  f.socket.close();assert.equal(f.state.observerConnection.status,'disconnected');
  f.chrome.alarms.onAlarm.fire({name:'observer-reconnect'});assert.equal(f.sockets.length,2);
});

test('observer disconnect invalidates the running mirror and current capture without issuing a private action',async()=>{
  const f=worker();f.state.jevRunning=true;f.state.collectorReadyCommandId=5;
  f.socket.close();await f.flush();
  assert.equal(f.state.jevRunning,false);assert.equal(f.state.collectorReadyCommandId,null);
  assert.equal(f.state.observerConnection.status,'disconnected');
  assert.equal(f.requests.length,0);assert.equal(f.writes.length,0);
});

test('failed lifecycle status writes do not escape as unhandled rejections or prevent reconnect collection',async()=>{
  const f=worker(),save=f.chrome.storage.local.set,get=f.chrome.storage.local.get;
  f.chrome.storage.local.set=async value=>{
    if(value.observerConnection||Object.hasOwn(value,'jevRunning'))throw Error('No SW');
    return save(value);
  };
  f.socket.close();await f.flush();
  f.chrome.alarms.onAlarm.fire({name:'observer-reconnect'});
  const socket=f.sockets.at(-1);socket.readyState=1;socket.onopen();await f.flush();
  f.chrome.storage.local.get=async keys=>{
    if(Array.isArray(keys)&&keys.length===1&&keys[0]==='eventTabId')throw Error('No SW');
    return get(keys);
  };
  f.chrome.tabs.onUpdated.fire(1,{status:'loading'});await f.flush();
  socket.onmessage({data:JSON.stringify({type:'collect',generation:'new-session',cycleId:1,at:iso(0),jevRunning:false})});
  await f.flush();await f.flush();
  assert.equal(socket.sent.at(-1).status,'received');assert.equal(f.state.observation.acquisition.generation,'new-session');
  assert.deepEqual(f.writes.map(value=>value.type),['observation']);
});

test('frozen tabs recover without focus changes and preserve the three-reload budget',async()=>{
  const f=worker();f.tabMap.set(1,{url:'https://robinhood.com/events/example',frozen:true});
  f.tick();await f.flush();assert.equal(f.reloads.length,0);assert.equal(f.state.collectorReadyCommandId,null);
  let cycle=2;
  for(const offset of [60000,180000,420000,900000]){
    f.setNow(now+offset);f.tick(cycle++);await f.flush();
  }
  assert.deepEqual(f.reloads,[1,1,1]);assert.equal(f.state.eventTransportRecovery.reloads,3);
  assert.equal(f.state.acquisitionDiagnostics.event.result,'frozen');
});

test('source responses from another page cannot form a paired observation',async()=>{
  const f=worker({reply:(id,message)=>({...capture(id===1?'event':'spot'),generation:message.generation,cycleId:message.cycleId,
    sourceUrl:id===1?'https://robinhood.com/events/another':'https://robinhood.com/crypto/BTC'})});
  f.tick();await f.flush();assert.equal(f.state.observation,undefined);
  assert.equal(f.state.acquisitionDiagnostics.event.result,'document_changed');
});

function freshSpot(message,overrides={}){
  const readAt=overrides.readAt||iso(0);
  const value={...capture('spot'),readAt,generation:message.generation,cycleId:message.cycleId,
    spot:{price:'$64,123.45',observedAt:readAt,lastReadAt:readAt,lastSourceUpdateAt:readAt,sourceStatus:'fresh'}};
  return {...value,...overrides,spot:{...value.spot,...overrides.spot}};
}
function incompleteEvent(message){return {...capture('event'),generation:message.generation,cycleId:message.cycleId,status:'incomplete'};}
function freshEvent(observation,message,offset=0){
  return {...capture('event',offset),sourceUrl:observation.sourceUrl,generation:message.generation,cycleId:message.cycleId,
    observation:{...observation,observedAt:iso(offset),sourceHealth:{lastReadAt:iso(offset),lastSourceUpdateAt:iso(offset),sourceStatus:'fresh'}}};
}

test('cycle receipts expose only the bounded automatic state without private status details',async()=>{
  const allowed=['disarmed','armed','submitting','paused','completed'];
  for(const state of [...allowed,'unknown',undefined]){
    const automatic={status:()=>({state,limits:{privateCanary:'never-copy'},reason:'never-copy'}),disarm(){},tick(){}};
    const f=worker({automatic});f.tick();await f.flush();
    assert.equal(f.socket.sent[0].diagnostics.automaticState,allowed.includes(state)?state:null);
    assert.doesNotMatch(JSON.stringify(f.socket.sent),/privateCanary|never-copy|limits/);
  }
  const f=worker();f.tick();await f.flush();assert.equal(f.socket.sent[0].diagnostics.automaticState,null);
});

test('background fetches public inputs once before short document captures and preserves original source timestamps',async()=>{
  const publicBook={status:'fresh',reason:null,records:[{type:'event',receivedAt:iso(-500),value:{id:'synthetic-public-event'}}]};
  const f=worker({publicBtc:()=>new Response(JSON.stringify(publicBtcBody())),publicBook:()=>new Response(JSON.stringify(publicBook))});
  f.tick();await f.flush();await f.flush();
  const event=f.requests.find(value=>value.id===1).message,spot=f.requests.find(value=>value.id===2).message;
  assert.deepEqual(event.publicBook,publicBook);assert.equal(spot.publicSpot.lastSourceUpdateAt,iso(-1000));
  assert.equal(spot.publicSpot.sourceEvidence.receivedAt,iso(-500));assert.equal(spot.expiresAt,now+1500);
  assert.equal(f.publicRequests.length,1);assert.equal(f.bookRequests.length,1);
  assert.equal(f.publicRequests[0].options.credentials,'omit');assert.equal(f.bookRequests[0].options.credentials,'omit');
  assert.deepEqual(JSON.parse(f.bookRequests[0].options.body),{sourceUrl:'https://robinhood.com/events/example'});
  assert.deepEqual(f.socket.sent[0].diagnostics,{eventResult:'captured',spotResult:'captured',eventSource:'fresh',spotSource:'fresh',pairStatus:'paired',
    networkMs:0,refreshMs:0,eventCaptureMs:0,spotCaptureMs:0,retryRole:'none',rereadRole:'none',eventAttempts:1,spotAttempts:1,automaticState:null});
});

function windowWorker(options){
  const changes=[],listeners=[];
  let focused=true;
  const windows={WINDOW_ID_NONE:-1,onFocusChanged:{addListener(fn){listeners.push(fn);}},
    async get(id){return {id,focused};},async update(...args){changes.push(args);}};
  const f=worker({...options,windows});
  Object.assign(f.tabMap.get(1),{windowId:7,active:true});
  f.tabMap.get(2).windowId=7;
  f.chrome.tabs.update=async(...args)=>changes.push(args);
  const focus=value=>{focused=value;for(const fn of listeners)fn(value?7:windows.WINDOW_ID_NONE);};
  return {f,focus,changes};
}

test('socket captures keep independent event and BTC timestamps across window focus loss and recovery',async()=>{
  let offset=0,book='complete';
  const {f,focus,changes}=windowWorker({publicBook:()=>{
    if(book==='unavailable')return Response.json({status:'unavailable'});
    const value={updatedAt:iso(offset-400),book:{YES:{bid:59,ask:60},NO:{bid:39,ask:book==='partial'?null:40}}};
    return Response.json({status:'fresh',records:[{type:'quote',value,receivedAt:iso(offset-300)}]});
  },publicBtc:()=>{
    const body=publicBtcBody(),at=iso(offset-200);
    Object.assign(body.spot,{observedAt:iso(offset),lastReadAt:iso(offset),lastSourceUpdateAt:at});
    Object.assign(body.spot.sourceEvidence,{sourceUpdatedAt:at,receivedAt:iso(offset-100)});
    return Response.json(body);
  },reply:(id,message)=>{
    if(id===2)return message.publicSpot?freshSpot(message,{readAt:iso(offset),spot:message.publicSpot}):{status:'incomplete'};
    // Simulate the split event document refusing an absent book or missing NO ask.
    const quote=message.publicBook?.records.find(r=>r.type==='quote')?.value;
    if(!Number.isFinite(quote?.book.NO.ask))return incompleteEvent(message);
    const event=freshEvent(f.observation,message,offset);
    event.observation.sourceHealth.lastSourceUpdateAt=quote.updatedAt;
    return event;
  }});
  // Drive only the companion socket. No panel ticks or content timers.
  async function collect(cycle,input){
    offset=(cycle-1)*1000;book=input;f.setNow(now+offset);
    f.tick(cycle);await f.flush();
    const receipt=f.socket.sent.at(-1);
    assert.equal(receipt.cycleId,cycle);
    assert.equal(receipt.diagnostics.spotResult,'captured');
    assert.equal(f.state.spot.lastSourceUpdateAt,iso(offset-200));
    return receipt.diagnostics.pairStatus;
  }
  assert.equal(await collect(1,'complete'),'paired');
  focus(false);
  assert.equal(await collect(2,'complete'),'paired');
  f.tabMap.get(1).active=false;f.chrome.tabs.onActivated.fire({tabId:3,windowId:7});
  assert.equal(await collect(3,'complete'),'paired');
  for(let cycle=4;cycle<=9;cycle++){
    assert.equal(await collect(cycle,cycle%2?'partial':'unavailable'),'incomplete');
    assert.equal(f.state.observation.acquisition.cycleId,3);
    assert.equal(f.state.observation.sourceHealth.lastSourceUpdateAt,iso(1600));
    assert.equal(f.state.collectorReadyCommandId,null);
  }
  assert.equal(PublicRecords.sourceFresh(f.state.observation.sourceHealth,now+8000),false);
  assert.equal(await collect(10,'complete'),'paired');
  assert.equal(f.state.observation.sourceHealth.lastSourceUpdateAt,iso(8600));
  assert.equal(f.state.observation.spotContext.lastSourceUpdateAt,iso(8800));
  focus(true);
  assert.equal(await collect(11,'partial'),'incomplete');
  assert.equal(await collect(12,'complete'),'paired');
  assert.deepEqual(f.writes.filter(r=>r.type==='observation').map(r=>r.observation.acquisition.cycleId),[1,2,3,10,12]);
  assert.deepEqual(changes,[]);assert.deepEqual(f.reloads,[]);
  assert.equal(f.requests.some(r=>r.message.type!=='capturePair'),false);
});

test('activating Edge Extensions in the same window keeps socket receipts on the two bound tabs',async()=>{
  for(const url of ['edge://extensions/','https://example.invalid/']){
    let offset=0,release;
    const {f,changes}=windowWorker({reply:(id,message)=>{
      if(id===2)return freshSpot(message,{readAt:iso(offset)});
      const event=freshEvent(f.observation,message,offset);
      return message.cycleId===2?new Promise(resolve=>{release=()=>resolve(event);}):event;
    }});
    f.tabMap.set(3,{windowId:7,active:false,url});
    const activate=id=>{
      for(const [tabId,tab] of f.tabMap)tab.active=tabId===id;
      f.chrome.tabs.onActivated.fire({tabId:id,windowId:7});
    };
    for(let cycle=1;cycle<=10;cycle++){
      offset=(cycle-1)*1000;f.setNow(now+offset);
      if(cycle===10)activate(1);
      f.tick(cycle);await f.flush();
      if(cycle===2){
        activate(3);
        f.chrome.tabs.onUpdated.fire(3,{status:'loading',url});
        release();await f.flush();
      }
      const receipt=f.socket.sent.at(-1);
      assert.equal(receipt.cycleId,cycle);assert.equal(receipt.status,'received');
      assert.equal(receipt.diagnostics.pairStatus,'paired');
      const acquisition=f.writes.at(-1).observation.acquisition;
      assert.equal(acquisition.cycleId,cycle);
      assert.equal(acquisition.eventReadAt,iso(offset));assert.equal(acquisition.spotReadAt,iso(offset));
      assert.equal(f.state.eventTabId,1);assert.equal(f.state.spotTabId,2);
    }
    assert.equal(f.socket.sent.length,10);assert.equal(f.writes.length,10);
    assert.equal(f.requests.length,20);
    assert.ok(f.requests.every(r=>[1,2].includes(r.id)&&r.message.type==='capturePair'));
    assert.deepEqual(changes,[]);assert.deepEqual(f.reloads,[]);
  }
});

test('losing window focus during capture preserves Stop, command and navigation checks',async()=>{
  for(const change of ['focus only','Stop','new command','event navigation','BTC navigation']){
    let release;
    const {f,focus,changes}=windowWorker({reply:(id,message)=>id===2?freshSpot(message):
      new Promise(resolve=>{release=()=>resolve(freshEvent(f.observation,message,700));})});
    f.tick();await f.flush();
    focus(false);
    if(change==='Stop')f.state.enabled=false;
    if(change==='new command')f.state.collectorCommandId++;
    if(change==='event navigation')f.chrome.tabs.onUpdated.fire(1,{status:'loading'});
    if(change==='BTC navigation')f.chrome.tabs.onUpdated.fire(2,{status:'loading'});
    f.setNow(now+700);release();await f.flush();
    if(change==='focus only'){
      assert.equal(f.socket.sent[0].status,'received');
      assert.equal(f.state.observation.acquisition.pairSkewMs,700);
    }else{
      const navigated=change.endsWith('navigation');
      assert.equal(f.socket.sent[0].status,navigated?'incomplete':'superseded',change);
      assert.equal(f.state.observation,undefined);
      assert.deepEqual(f.writes.map(r=>r.type),change==='event navigation'?['spot']:[],change);
    }
    assert.deepEqual(changes,[]);assert.deepEqual(f.reloads,[]);
    assert.equal(f.requests.some(r=>r.message.type!=='capturePair'),false);
  }
});

test('slow network prefetch never occupies a content task and late replies cannot survive Stop',async()=>{
  let release;const f=worker({publicBtc:()=>new Promise(resolve=>{release=()=>resolve(new Response(JSON.stringify(publicBtcBody())));})});
  f.tick();await f.flush();assert.equal(f.requests.length,0);assert.equal(typeof release,'function');
  f.state.enabled=false;release();await f.flush();await f.flush();
  assert.equal(f.requests.length,0);assert.equal(f.writes.length,0);assert.equal(f.socket.sent[0].status,'superseded');
});

test('an event timeout repeats both documents and still requires the healthy peer document and two-second skew',async()=>{
  for(const changedDocument of [false,true]){
    let eventReads=0,spotReads=0,release;const deadlines=[];
    const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>{
      if(id===1){eventReads++;return eventReads===1?new Promise(()=>{}):new Promise(resolve=>{release=()=>resolve(freshEvent(f.observation,message,2700));});}
      spotReads++;return freshSpot(message,spotReads===1?{}:{readAt:iso(1500),...(changedDocument?{documentId:'other-document'}:{}),
        spot:{lastSourceUpdateAt:iso(0)}});
    }});
    f.tick();await f.flush();f.setNow(now+1500);deadlines.find(t=>t.ms===1500).fn();await f.flush();
    assert.equal(eventReads,2);f.setNow(now+2700);release();await f.flush();await f.flush();
    if(changedDocument){assert.equal(f.state.observation,undefined);assert.equal(f.socket.sent[0].status,'superseded');}
    else {assert.equal(f.socket.sent[0].status,'received');assert.equal(f.state.observation.acquisition.pairSkewMs,1200);
      assert.equal(f.state.observation.spotContext.lastSourceUpdateAt,iso(0));}
    assert.equal(spotReads,2);
  }
});

test('a failed event retry releases fresh BTC by three seconds and late first replies cannot publish',async()=>{
  const deadlines=[],pending=[];
  const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>id===2?freshSpot(message)
    :new Promise(resolve=>pending.push({message,resolve}))});
  f.tick();await f.flush();assert.equal(f.writes.length,0);
  assert.equal(pending[0].message.expiresAt,now+1500);
  f.setNow(now+1500);deadlines.find(t=>t.ms===1500).fn();await f.flush();
  assert.equal(pending.length,2);assert.equal(pending[1].message.expiresAt,now+3000);assert.equal(f.writes.length,0);
  f.setNow(now+3000);deadlines.filter(t=>t.ms===1500).at(-2).fn();await f.flush();
  assert.deepEqual(f.writes.map(r=>r.type),['spot']);assert.equal(f.writes[0].spot.lastSourceUpdateAt,iso(0));
  assert.equal(f.socket.sent[0].diagnostics.eventResult,'timeout');
  f.setNow(now+3100);for(const p of pending)p.resolve(freshEvent(f.observation,p.message));await f.flush();
  assert.deepEqual(f.writes.map(r=>r.type),['spot']);assert.equal(f.state.observation,undefined);
});

test('one timed-out BTC attempt retries within the same cycle and ignores its late first reply',async()=>{
  const deadlines=[];let spotReads=0,late;
  const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>{
    if(id===1)return freshEvent(f.observation,message);
    spotReads++;if(spotReads===1)return new Promise(resolve=>{late=()=>resolve(freshSpot(message,{spot:{price:'$1.00'}}));});
    assert.equal(message.expiresAt,now+3000);
    return freshSpot(message,{readAt:iso(1500),spot:{lastSourceUpdateAt:iso(0)}});
  }});
  f.tick();await f.flush();assert.equal(spotReads,1);assert.equal(f.writes.length,0);
  f.setNow(now+1500);deadlines.filter(t=>t.ms===1500).at(-1).fn();await f.flush();
  assert.equal(spotReads,2);assert.equal(f.socket.sent[0].status,'received');
  assert.deepEqual(f.writes.map(r=>r.type),['observation']);assert.equal(f.state.observation.acquisition.pairSkewMs,1500);
  assert.equal(f.state.observation.spotContext.lastSourceUpdateAt,iso(0));
  late();await f.flush();assert.equal(f.writes.length,1);assert.equal(f.state.observation.spotContext.price,'$64,123.45');
});

test('a persistent BTC-only stall refreshes the price tab after retry and waits five seconds for a fresh pair',async()=>{
  for(const stalled of ['timeout','late','coalesced']){
    let offset=0,healthy=false;const deadlines=[],late=[];
    const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>{
      if(id===1)return freshEvent(f.observation,message,offset);
      if(healthy)return freshSpot(message,{readAt:iso(offset)});
      if(stalled==='coalesced')return {status:'coalesced'};
      return new Promise(resolve=>late.push(()=>resolve(freshSpot(message,{readAt:iso(offset)}))));
    }});
    const advance=at=>{offset=at;f.setNow(now+at);};
    const stall=async(cycle,at)=>{
      advance(at);f.tick(cycle);await f.flush();
      if(stalled==='coalesced')return;
      for(const delay of [1500,3000]){
        assert.deepEqual(f.reloads,[],'do not reload before the retry finishes');
        advance(at+delay);
        if(stalled==='late')late.shift()();else deadlines.filter(t=>t.ms===1500).at(-1).fn();
        await f.flush();
      }
      assert.equal(f.socket.sent.at(-1).diagnostics.spotAttempts,2);
    };
    await stall(1,0);assert.deepEqual(f.reloads,[]);
    await stall(2,6000);assert.deepEqual(f.reloads,[2],stalled);
    const reloadAt=offset,reads=f.requests.filter(r=>r.id===2).length;
    f.chrome.tabs.onUpdated.fire(2,{status:'loading'});healthy=true;
    for(const release of late)release();await f.flush();
    advance(reloadAt+4999);f.tick(3);await f.flush();
    assert.equal(f.requests.filter(r=>r.id===2).length,reads);
    assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
    advance(reloadAt+5000);f.tick(4);await f.flush();
    assert.deepEqual(f.reloads,[2]);assert.equal(f.state.spotRecovery.reloads,0);
    assert.equal(f.state.observation.acquisition.cycleId,4);assert.equal(f.writes.length,1);
  }
});

test('a successful BTC retry cancels an overdue reload without disturbing the event',async()=>{
  let reads=0;const deadlines=[];
  const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>{
    if(id===1)return freshEvent(f.observation,message,reads?1500:0);
    return ++reads===1?new Promise(()=>{}):freshSpot(message,{readAt:iso(1500)});
  }});
  f.state.spotRecovery={reloads:0,unavailableSince:now-60000};
  f.tick();await f.flush();f.setNow(now+1500);deadlines.filter(t=>t.ms===1500).at(-1).fn();await f.flush();
  assert.deepEqual(f.reloads,[]);assert.equal(f.state.spotRecovery.unavailableSince,undefined);
  assert.equal(f.state.observation.acquisition.cycleId,1);
});

test('BTC stall recovery rechecks the owned document, Stop, deadline and connection before reload',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},f=>{f.state.spotTabId=3;},
    f=>{f.tabMap.get(2).url='https://robinhood.com/account/history?type=eventContracts';},
    f=>{f.tabMap.get(2).pendingUrl='https://robinhood.com/events/example';},
    f=>f.chrome.tabs.onUpdated.fire(2,{status:'loading'}),f=>f.chrome.tabs.onReplaced.fire(3,2),
    f=>f.chrome.tabs.onUpdated.fire(1,{status:'loading'}),f=>f.chrome.tabs.onReplaced.fire(3,1),
    f=>f.tick(2),f=>f.setNow(now+4500),f=>f.socket.close()]){
    const f=worker({reply:(id,message)=>id===1?freshEvent(f.observation,message):{status:'coalesced'}});
    f.state.spotRecovery={reloads:0,unavailableSince:now-60000};
    const save=f.chrome.storage.local.set;let guarded=false;
    f.chrome.storage.local.set=async patch=>{
      await save(patch);
      if(patch.spotRecovery?.reloads===1){guarded=true;change(f);}
    };
    f.tick();await f.flush();assert.equal(guarded,true);assert.deepEqual(f.reloads,[],String(change));
    assert.equal(f.writes.length,0);
  }
});

test('a slow BTC retry leaves time for recovery before the hard acquisition deadline',async()=>{
  let offset=0;const deadlines=[];
  const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},publicBtc:()=>new Promise(()=>{}),
    reply:(id,message)=>id===1?freshEvent(f.observation,message,offset):new Promise(()=>{})});
  f.state.spotRecovery={reloads:0,unavailableSince:now-6000};
  f.tick();await f.flush();
  for(const ms of [2200,1500,300,250]){
    offset+=ms;f.setNow(now+offset);
    const timer=deadlines.findLast(timer=>timer.ms===ms);
    assert.ok(timer,'expected a '+ms+'ms timer');timer.fn();await f.flush();
  }
  assert.equal(offset,4250);assert.deepEqual(f.reloads,[2]);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent[0].diagnostics.retryRole,'spot');assert.equal(f.socket.sent[0].diagnostics.spotResult,'timeout');
});

test('isolated coalesced BTC replies keep the original exponential backoff and stop after three reloads',async()=>{
  let offset=0,cycle=1;
  const f=worker({reply:(id,message)=>id===1?freshEvent(f.observation,message,offset):{status:'coalesced'}});
  for(const [at,expected] of [[0,0],[4999,0],[5000,1],[124999,1],[125000,2],[364999,2],[365000,3],[600000,3]]){
    offset=at;f.setNow(now+offset);f.tick(cycle++);await f.flush();
    assert.deepEqual(f.reloads,Array(expected).fill(2));
  }
  assert.equal(f.state.spotRecovery.reloads,3);assert.equal(f.writes.length,0);
});

test('timeout recovery refreshes both network originals before paired recapture instead of aging cycle-start inputs',async()=>{
  for(const role of ['event','spot']){
    let offset=0,release;const deadlines=[],reads={event:0,spot:0},fetches={event:0,spot:0};
    const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},
      publicBook:()=>new Response(JSON.stringify({status:'fresh',sourceUpdatedAt:iso(++fetches.event===1?-1000:1400),privateCanary:'never-record'})),
      publicBtc:()=>{fetches.spot++;const body=publicBtcBody();if(fetches.spot>1)Object.assign(body.spot,{observedAt:iso(1500),lastReadAt:iso(1500),
        lastSourceUpdateAt:iso(1400),sourceEvidence:{...body.spot.sourceEvidence,sourceUpdatedAt:iso(1400),receivedAt:iso(1450)}});
        return new Response(JSON.stringify(body));},
      reply:(id,message)=>{
        const kind=id===1?'event':'spot';reads[kind]++;
        if(kind===role&&reads[kind]===1)return new Promise(()=>{});
        const capture=()=>{
          if(kind==='spot')return freshSpot(message,{readAt:iso(offset),spot:{...message.publicSpot,observedAt:iso(offset),lastReadAt:iso(offset)}});
          const value=freshEvent(f.observation,message,offset);value.observation.sourceHealth.lastSourceUpdateAt=message.publicBook.sourceUpdatedAt;return value;
        };
        return kind===role?new Promise(resolve=>{release=()=>resolve(capture());}):capture();
      }});
    f.tick();await f.flush();offset=1500;f.setNow(now+offset);deadlines.filter(t=>t.ms===1500)[role==='event'?0:1].fn();await f.flush();
    assert.deepEqual(fetches,{event:2,spot:2});assert.deepEqual(reads,{event:2,spot:2});
    offset=2900;f.setNow(now+offset);release();await f.flush();
    assert.equal(f.socket.sent[0].status,'received');assert.deepEqual(f.writes.map(r=>r.type),['observation']);
    assert.equal(f.state.observation.sourceHealth.lastSourceUpdateAt,iso(1400));
    assert.equal(f.state.observation.spotContext.lastSourceUpdateAt,iso(1400));
    assert.equal(f.state.observation.spotContext.sourceEvidence.receivedAt,iso(1450));
    assert.equal(PublicRecords.sourceFresh(f.state.observation.spotContext,now+4100),true);
    assert.equal(f.state.observation.acquisition.pairSkewMs,1400);
    const d=f.socket.sent[0].diagnostics;assert.equal(d.retryRole,role);assert.equal(d.rereadRole,'none');
    assert.equal(d.eventAttempts,2);assert.equal(d.spotAttempts,2);assert.equal(d[role+'CaptureMs'],2900);
    assert.doesNotMatch(JSON.stringify(d),/never-record|privateCanary|https|sourceUpdatedAt/);
  }
});

test('a skew reread fetches the older role again and preserves its original timestamp and document binding',async()=>{
  for(const changedDocument of [false,true]){
    let eventReads=0,bookFetches=0;
    const f=worker({publicBook:()=>new Response(JSON.stringify({status:'fresh',sourceUpdatedAt:iso(++bookFetches===1?-1000:2050)})),
      publicBtc:()=>{f.setNow(now+2100);return new Response('{}');},reply:(id,message)=>{
        if(id===2)return freshSpot(message,{readAt:iso(2100)});
        const value=freshEvent(f.observation,message,++eventReads===1?0:2100);
        value.observation.sourceHealth.lastSourceUpdateAt=message.publicBook.sourceUpdatedAt;
        if(changedDocument&&eventReads>1)value.documentId='changed-document';return value;
      }});
    f.tick();await f.flush();await f.flush();
    assert.equal(bookFetches,2);assert.equal(f.publicRequests.length,1);assert.equal(eventReads,2);
    assert.equal(f.socket.sent[0].diagnostics.rereadRole,'event');
    if(changedDocument)assert.equal(f.state.observation,undefined);
    else {assert.equal(f.socket.sent[0].status,'received');assert.equal(f.state.observation.sourceHealth.lastSourceUpdateAt,iso(2050));
      assert.equal(f.state.observation.acquisition.pairSkewMs,0);}
  }
});

test('a hanging refresh is bounded and never reuses old network inputs or publishes its late replies',async()=>{
  const deadlines=[],late=[],fetches={event:0,spot:0},reads={event:0,spot:0};
  const network=kind=>{if(++fetches[kind]===1)return new Response(JSON.stringify(kind==='spot'?publicBtcBody():{status:'fresh'}));
    return new Promise(resolve=>late.push(()=>resolve(new Response(JSON.stringify(kind==='spot'?publicBtcBody():{status:'fresh'})))));};
  const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},publicBook:()=>network('event'),publicBtc:()=>network('spot'),
    reply:(id,message)=>{const kind=id===1?'event':'spot';reads[kind]++;
      if(reads[kind]===1)return id===1?freshEvent(f.observation,message):new Promise(()=>{});
      assert.equal(message.publicBook,undefined);assert.equal(message.publicSpot,undefined);return {status:'incomplete'};
    }});
  f.tick();await f.flush();f.setNow(now+1500);deadlines.filter(t=>t.ms===1500)[1].fn();await f.flush();
  f.setNow(now+2500);for(const t of deadlines.filter(t=>t.ms===1000))t.fn();await f.flush();
  assert.deepEqual(reads,{event:2,spot:2});assert.equal(f.socket.sent[0].status,'incomplete');
  assert.equal(f.socket.sent[0].diagnostics.refreshMs,1000);assert.equal(f.writes.length,0);
  for(const reply of late)reply();await f.flush();assert.equal(f.writes.length,0);assert.equal(f.socket.sent.length,1);
});

test('refresh and repeat captures never extend the overall deadline, while diagnostics retain a real timer overrun',async()=>{
  for(const overrun of [false,true]){
    const deadlines=[],first=[],fetches={event:0,spot:0},reads={event:0,spot:0};
    const network=kind=>{if(++fetches[kind]===1)return new Promise(resolve=>first.push(()=>resolve(new Response('{}'))));return new Promise(()=>{});};
    const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},publicBook:()=>network('event'),publicBtc:()=>network('spot'),
      reply:(id,message)=>{const kind=id===1?'event':'spot';reads[kind]++;
        if(id===1&&reads.event===1)return freshEvent(f.observation,message,2000);
        if(reads[kind]>1)assert.equal(message.expiresAt,now+4250);return new Promise(()=>{});
      }});
    f.tick();await f.flush();f.setNow(now+2000);for(const release of first)release();await f.flush();
    f.setNow(now+3500);deadlines.filter(t=>t.ms===1500)[1].fn();await f.flush();
    f.setNow(now+(overrun?6001:4000));for(const t of deadlines.filter(t=>t.ms===500))t.fn();await f.flush();
    if(!overrun){f.setNow(now+4500);for(const t of deadlines.filter(t=>t.ms===250))t.fn();await f.flush();}
    assert.equal(f.writes.length,0);assert.equal(f.socket.sent[0].status,'superseded');
    assert.equal(f.socket.sent[0].diagnostics.networkMs,2000);
    assert.equal(f.socket.sent[0].diagnostics.refreshMs,overrun?2501:500);
    assert.deepEqual(reads,overrun?{event:1,spot:1}:{event:2,spot:2});
  }
});

test('Stop, session, navigation, newer cycles and disconnect during refresh cancel both repeated captures',async()=>{
  for(const change of ['stop','session','eventNavigation','spotNavigation','newerCycle','disconnect']){
    const deadlines=[],late=[],fetches={event:0,spot:0};
    const network=kind=>++fetches[kind]===1?new Response('{}'):new Promise(resolve=>late.push(()=>resolve(new Response('{}'))));
    const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},publicBook:()=>network('event'),publicBtc:()=>network('spot'),
      reply:(id,message)=>id===1?freshEvent(f.observation,message):new Promise(()=>{})});
    f.tick();await f.flush();f.setNow(now+1500);deadlines.filter(t=>t.ms===1500)[1].fn();await f.flush();
    if(change==='stop')f.state.enabled=false;if(change==='session')f.state.collectorCommandId++;
    if(change.endsWith('Navigation'))f.chrome.tabs.onUpdated.fire(change==='eventNavigation'?1:2,{status:'loading'});
    if(change==='newerCycle')f.tick(2);if(change==='disconnect')f.socket.close();
    for(const release of late)release();await f.flush();
    assert.equal(f.requests.filter(r=>r.message.type==='capturePair').length,2,change);assert.equal(f.writes.length,0,change);
    assert.equal(f.state.observation,undefined,change);
  }
});

test('capture timing diagnostics use null for a reversed clock or an unbounded delayed reply',async()=>{
  for(const elapsed of [-1,60001]){
    let release;const f=worker({deadlineTimer:()=>null,reply:(id,message)=>id===2?freshSpot(message)
      :new Promise(resolve=>{release=()=>resolve(freshEvent(f.observation,message));})});
    f.tick();await f.flush();f.setNow(now+elapsed);release();await f.flush();
    assert.equal(f.writes.length,0);assert.equal(f.socket.sent[0].diagnostics.eventCaptureMs,null);
    assert.equal(f.socket.sent[0].diagnostics.spotCaptureMs,0);
  }
});

test('simultaneous role timeouts do not trigger a speculative retry or publish either half',async()=>{
  const deadlines=[],f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:()=>new Promise(()=>{})});
  f.tick();await f.flush();f.setNow(now+1500);for(const t of deadlines.filter(t=>t.ms===1500))t.fn();await f.flush();
  assert.equal(f.requests.filter(r=>r.message.type==='capturePair').length,2);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent[0].diagnostics.eventResult,'timeout');assert.equal(f.socket.sent[0].diagnostics.spotResult,'timeout');
});

test('Stop, changed sessions, navigation and newer cycles cancel either role retry before publication',async()=>{
  for(const role of ['event','spot'])for(const change of ['stop','session','eventNavigation','spotNavigation','newerCycle']){
    const deadlines=[],pending=[];
    const value=(message,offset)=>role==='event'?freshEvent(f.observation,message,offset):freshSpot(message,{readAt:iso(offset)});
    const f=worker({deadlineTimer:(fn,ms)=>{deadlines.push({fn,ms});return null;},reply:(id,message)=>
      id===(role==='event'?1:2)?new Promise(resolve=>pending.push({message,resolve})):id===1?freshEvent(f.observation,message):freshSpot(message)});
    f.tick();await f.flush();f.setNow(now+1500);
    deadlines.filter(t=>t.ms===1500)[role==='event'?0:1].fn();await f.flush();
    if(change==='stop')f.state.enabled=false;if(change==='session')f.state.collectorCommandId++;
    if(change.endsWith('Navigation'))f.chrome.tabs.onUpdated.fire(change==='eventNavigation'?1:2,{status:'loading'});
    if(change==='newerCycle'){f.tick(2);await f.flush();}
    f.setNow(now+2000);pending[1].resolve(value(pending[1].message,2000));await f.flush();
    pending[0].resolve(value(pending[0].message,0));await f.flush();
    assert.equal(f.writes.length,0,change);assert.equal(f.state.observation,undefined,change);
    assert.equal(f.socket.sent.at(-1).status,'superseded',change);
  }
});

test('alternating timeout and coalesced replies preserve one failure incident and all three bounded attempts',async()=>{
  let mode='timeout';const deadlines=[];
  const f=worker({deadlineTimer:(callback,ms)=>{deadlines.push({callback,ms});return null;},reply:()=>mode==='timeout'?new Promise(()=>{}):{status:'coalesced'}});
  let cycle=1;
  for(const [offset,nextMode]of [[0,'timeout'],[30000,'coalesced'],[60000,'timeout'],[90000,'coalesced'],
    [180000,'timeout'],[300000,'coalesced'],[420000,'timeout'],[480000,'coalesced']]){
    mode=nextMode;f.setNow(now+offset);f.tick(cycle++);await f.flush();
    for(const deadline of deadlines.splice(0))if(deadline.ms<4500)deadline.callback();await f.flush();
    assert.equal(f.state.eventTransportRecovery.unavailableSince,now);assert.equal(f.state.spotRecovery.unavailableSince,now);
  }
  assert.deepEqual(f.reloads,[1,2,1,2,1,2]);assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.state.spotRecovery.reloads,3);
  assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
});

test('only a validated capture resets exhausted recovery budgets for a later independent incident',async()=>{
  let mode='captured',offset=0;const deadlines=[];
  const f=worker({deadlineTimer:(callback,ms)=>{deadlines.push({callback,ms});return null;},reply:(id,message)=>{
    if(mode==='timeout')return new Promise(()=>{});
    if(mode!=='captured')return {status:mode};
    return id===1?freshEvent(f.observation,message,offset):freshSpot(message,{readAt:iso(offset)});
  }});
  f.state.eventTransportRecovery={reloads:3,unavailableSince:now-1000,lastReloadAt:now-1000};
  f.state.spotRecovery={reloads:3,unavailableSince:now-1000,lastReloadAt:now-1000};
  f.state.collectorRecovery={reloads:3,lastReloadAt:now-1000};
  mode='incomplete';f.tick();await f.flush();
  assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.state.spotRecovery.reloads,3);
  mode='captured';f.tick(2);await f.flush();
  assert.equal(f.state.eventTransportRecovery.reloads,0);assert.equal(f.state.spotRecovery.reloads,0);
  assert.equal(f.state.eventTransportRecovery.unavailableSince,undefined);assert.equal(f.state.collectorRecovery.reloads,3);
  deadlines.length=0;let cycle=3;
  for(const [at,nextMode]of [[1000,'coalesced'],[61000,'timeout'],[181000,'coalesced'],[421000,'timeout'],[480000,'coalesced']]){
    offset=at;mode=nextMode;f.setNow(now+offset);f.tick(cycle++);await f.flush();
    for(const deadline of deadlines.splice(0))if(deadline.ms<4500)deadline.callback();await f.flush();
    assert.equal(f.state.eventTransportRecovery.unavailableSince,now+1000);
  }
  assert.deepEqual(f.reloads,[1,2,1,2,1,2]);assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.state.spotRecovery.reloads,3);
});

test('unverified captured replies cannot reset an event recovery incident or publish',async()=>{
  for(const alter of [
    value=>{value.generation='old';},value=>{value.cycleId=99;},value=>{value.documentId='';},
    value=>{value.sourceUrl='https://robinhood.com/events/other';},value=>{value.readAt=iso(-1);},
    value=>{value.readAt=iso(1);},value=>{value.observation.sourceHealth.lastReadAt=iso(-1);},
    value=>{value.observation.terms=null;},value=>{value.observation.conflicts=['Conflicting quotes for one side'];},
  ]){
    const f=worker({reply:(id,message)=>{
      if(id===2)return freshSpot(message);
      const value=freshEvent(f.observation,message);alter(value);return value;
    }});
    f.state.eventTransportRecovery={reloads:2,unavailableSince:now,lastReloadAt:now};
    f.tick();await f.flush();assert.equal(f.state.eventTransportRecovery.reloads,2);assert.equal(f.state.eventTransportRecovery.unavailableSince,now);
    assert.equal(f.state.observation,undefined);assert.equal(f.writes.some(value=>value.type==='observation'),false);
  }
});

test('short document deadlines reject stale reads and replies beyond their per-attempt expiry',async()=>{
  for(const invalid of ['stale','timeout']){
    const pending=[],deadlines=[];
    const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve})),
      deadlineTimer:(callback,delay)=>{deadlines.push({callback,delay});return null;}});
    f.tick();await f.flush();assert.deepEqual(deadlines.map(value=>value.delay),[4500,2200,2200,1500,1500]);
    if(invalid==='timeout'){
      f.setNow(now+4000);for(const value of deadlines)if(value.delay<4500)value.callback();await f.flush();
      assert.equal(f.state.acquisitionDiagnostics.event.result,'timeout');f.setNow(now+4100);
    }else f.setNow(now+1000);
    for(const value of pending){
      const offset=invalid==='stale'?-1500:0;
      value.resolve(value.id===1?freshEvent(f.observation,value.message,offset):freshSpot(value.message,{readAt:iso(offset)}));
    }
    await f.flush();
    for(const value of pending.slice(2))value.resolve(freshEvent(f.observation,value.message,0));
    await f.flush();assert.equal(f.state.observation,undefined);assert.equal(f.writes.some(value=>value.type==='observation'),false);
    assert.equal(f.state.spot,undefined);
  }
});

test('an incomplete event keeps independently captured BTC current without refreshing the prior pair',async()=>{
  const f=worker({reply:(id,message)=>id===1?incompleteEvent(message):freshSpot(message)});
  const priorSpot={price:'$64,120.00',observedAt:iso(-1000),lastReadAt:iso(-1000),lastSourceUpdateAt:iso(-1000),sourceStatus:'fresh'};
  const prior={...f.observation,observedAt:iso(-1000),conflicts:[],pairs:[{side:'YES',bid:45,ask:46,observedAt:iso(-1000)}],selectedSide:'YES',threshold:'64100',
    sourceHealth:{lastReadAt:iso(-1000),lastSourceUpdateAt:iso(-1000),sourceStatus:'fresh'},spotContext:priorSpot,
    acquisition:{status:'paired',generation:'session-a',cycleId:0,eventReadAt:iso(-1000),spotReadAt:iso(-1000),capturedAt:iso(-1000),pairSkewMs:0}};
  f.state.observation=prior;f.state.spot=priorSpot;f.state.history=[prior];
  assert.equal(PublicRecords.snapshot(prior,priorSpot,false,'Recording',now).liveUsable,true);
  f.tick();await f.flush();
  assert.equal(f.state.spot.price,'$64,123.45');assert.equal(f.state.spot.lastReadAt,iso(0));
  assert.equal(f.state.observation,prior);assert.deepEqual(f.state.history,[prior]);
  assert.equal(f.state.collectorReadyCommandId,null);
  const snapshot=PublicRecords.snapshot(prior,f.state.spot,false,'Recording',now);
  assert.equal(snapshot.spotStatus,'fresh');assert.equal(snapshot.liveUsable,false);
  assert.deepEqual(f.writes.map(record=>record.type),['spot']);
  assert.equal(f.writes[0].spot.lastSourceUpdateAt,iso(0));
  assert.equal(f.socket.sent[0].status,'incomplete');
});

test('standalone BTC rejects stale, mismatched, or replayed captures without freshening prior evidence',async()=>{
  const cases=[
    {generation:'old'}, {cycleId:99}, {kind:'event'}, {documentId:''}, {status:'incomplete'},
    {sourceUrl:'https://robinhood.com/crypto/ETH'},
    {readAt:iso(-5000),spot:{observedAt:iso(-5000),lastReadAt:iso(-5000)}},
    {readAt:iso(1001),spot:{observedAt:iso(1001),lastReadAt:iso(1001)}},
    {spot:{lastSourceUpdateAt:iso(-5000)}}, {spot:{sourceStatus:'unknown'}},
    {spot:{sourceStatus:'stale'}}, {spot:{observedAt:iso(-5000)}},
    {spot:{lastReadAt:iso(-1000)}}, {spot:{price:'invalid'}}, {readAt:iso(0)},
  ];
  for(const rejected of cases){
    let overrides=null;
    const f=worker({reply:(id,message)=>id===1?incompleteEvent(message):freshSpot(message,overrides===null?{}:{readAt:iso(1000),...overrides})});
    f.tick();await f.flush();assert.equal(f.state.spot?.price,'$64,123.45');
    const prior=f.state.spot;overrides=rejected;f.setNow(now+1000);f.tick(2);await f.flush();
    assert.equal(f.state.spot,prior);assert.equal(f.writes.length,1);
    assert.equal(f.state.collectorReadyCommandId,null);
  }
});

test('an expired captured event cannot prevent fresh standalone BTC or replace the old event',async()=>{
  let expired;
  const f=worker({reply:(id,message)=>id===1?{...capture('event'),generation:message.generation,cycleId:message.cycleId,observation:expired}:freshSpot(message)});
  expired={...f.observation,window:{start:'2026-11-14T23:15:00Z',end:'2026-11-14T23:30:00Z'}};
  f.state.observation=expired;
  f.tick();await f.flush();
  assert.equal(f.state.spot.price,'$64,123.45');assert.equal(f.state.observation,expired);
  assert.deepEqual(f.writes.map(record=>record.type),['spot']);
  assert.equal(f.state.collectorReadyCommandId,null);assert.equal(f.socket.sent[0].status,'incomplete');
});

test('standalone BTC cannot publish after Stop, session replacement, tab reassignment, or disconnect',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},
    f=>{f.state.spotTabId=3;},f=>{f.state.eventTabId=3;},f=>f.socket.close()]){
    const pending=[];
    const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
    f.tick();await f.flush();change(f);
    for(const value of pending)value.resolve(value.id===1?incompleteEvent(value.message):freshSpot(value.message));
    await f.flush();assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
    if(f.socket.readyState===1)assert.equal(f.socket.sent[0].status,'superseded');
  }
});

test('a superseded capture cannot publish standalone BTC after a newer tick coalesces',async()=>{
  const pending=[];
  const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();f.tick(2);await f.flush();
  assert.equal(f.socket.sent[0].status,'coalesced');
  for(const value of pending)value.resolve(value.id===1?incompleteEvent(value.message):freshSpot(value.message));
  await f.flush();assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('standalone BTC rechecks its tab URL after the event capture finishes',async()=>{
  const pending=[];
  const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();
  const spot=pending.find(value=>value.id===2);spot.resolve(freshSpot(spot.message));await f.flush();
  f.tabMap.set(2,{url:'https://robinhood.com/crypto/ETH'});
  const event=pending.find(value=>value.id===1);event.resolve(incompleteEvent(event.message));await f.flush();
  assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.state.collectorReadyCommandId,null);assert.equal(f.socket.sent[0].status,'incomplete');
});

test('a healthy pair publishes one atomic event record with its exact embedded BTC capture',async()=>{
  const f=worker();f.tick();await f.flush();
  assert.deepEqual(f.writes.map(record=>record.type),['observation']);
  assert.deepEqual(f.writes[0].observation.spotContext,f.state.spot);
  assert.equal(f.writes[0].observation.acquisition.spotReadAt,f.state.spot.lastReadAt);
  assert.equal(f.state.observation.acquisition.status,'paired');
  assert.equal(f.socket.sent[0].status,'received');
});

test('successive background pairs never expose a mixed capture or latch safety between writes',async()=>{
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  let clock=now,latest=null,latestSpot=null;const observed=[];
  const safety=createSafetySupervisor({now:()=>clock});
  const f=worker({onWrite(record){
    if(record.type==='observation')latest=PublicRecords.sanitizeObservation(record.observation);
    const spot=record.spot||record.observation?.spotContext;if(spot)latestSpot=PublicRecords.sanitizeSpot(spot);
    const snapshot=PublicRecords.snapshot(latest,latestSpot,false,'recording',clock);
    observed.push({snapshot,safety:safety.observe({snapshot,connection:{connected:true,generation:'session-a'}})});
  }});
  const known=roleIdentity('https://robinhood.com/events/example',request).observation;
  Object.assign(f.observation,known,{pairs:['YES','NO'].map((side,index)=>({side,threshold:known.threshold,condition:'or above',
    bid:index?39:59,ask:index?40:60,thresholdProvenance:'About',provenance:'visible-dom'}))});
  f.tick();await f.flush();clock+=1000;f.setNow(clock);f.tick(2);await f.flush();
  assert.equal(observed.length,2);assert.ok(observed.every(value=>value.snapshot.liveUsable&&value.safety.ready));
  assert.ok(observed.every(value=>value.safety.incidentId===null));
  assert.equal(observed[1].snapshot.acquisition.cycleId,2);
  assert.equal(observed[1].snapshot.acquisition.spotReadAt,observed[1].snapshot.spotContext.lastReadAt);
});

test('missing receivers recover both owned tabs with persisted cooldowns and at most three reloads',async()=>{
  const f=worker({reply:async()=>{throw Error('Could not establish connection. Receiving end does not exist.');}});
  f.tabMap.set(1,{url:'https://robinhood.com/prediction-markets?category=fixture-btc'});
  let cycle=1;
  for(const offset of [0,59999,60000,179999,180000,419999,420000,900000]){
    f.setNow(now+offset);f.tick(cycle++);await f.flush();
  }
  assert.deepEqual(f.reloads,[1,2,1,2,1,2]);
  assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.state.spotRecovery.reloads,3);
  f.state.enabled=false;f.tick(cycle++);await f.flush();
  f.state.enabled=true;f.state.collectorCommandId++;f.setNow(now+1000000);f.tick(cycle++);await f.flush();
  assert.equal(f.reloads.length,6);assert.equal(f.state.acquisitionDiagnostics.event.result,'unavailable');
  assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
});

test('timed-out receivers recover and a later valid capture clears the failure streak',async()=>{
  let missing=true,offset=0;const deadlines=[];
  const f=worker({deadlineTimer:(callback,ms)=>{deadlines.push({callback,ms});return null;},reply:(id,message)=>{
    if(missing)return new Promise(()=>{});
    return id===1?{...capture('event'),readAt:iso(offset),generation:message.generation,cycleId:message.cycleId,
      observation:{...f.observation,observedAt:iso(offset),sourceHealth:{lastReadAt:iso(offset),lastSourceUpdateAt:iso(offset),sourceStatus:'fresh'}}}
      :freshSpot(message,{readAt:iso(offset)});
  }});
  f.tick();await f.flush();
  for(const deadline of deadlines.splice(0))if(deadline.ms<4500)deadline.callback();await f.flush();
  assert.equal(f.socket.sent.at(-1)?.cycleId,1,'first timed-out acquisition must finish before inspecting diagnostics');
  assert.equal(f.state.acquisitionDiagnostics.event.result,'timeout');assert.equal(f.reloads.length,0);
  offset=60000;f.setNow(now+offset);f.tick(2);await f.flush();
  for(const deadline of deadlines.splice(0))if(deadline.ms<4500)deadline.callback();await f.flush();
  assert.equal(f.socket.sent.at(-1)?.cycleId,2,'second timed-out acquisition must finish before inspecting recovery');
  assert.equal(f.state.acquisitionDiagnostics.event.result,'timeout');
  assert.deepEqual(f.reloads,[1,2]);
  missing=false;offset=61000;f.setNow(now+offset);f.tick(3);await f.flush();
  assert.equal(f.state.observation.acquisition.cycleId,3);assert.equal(f.socket.sent.at(-1).status,'received');
  assert.equal(f.state.eventTransportRecovery.unavailableSince,undefined);
  assert.equal(f.state.eventTransportRecovery.reloads,0);assert.equal(f.state.spotRecovery.unavailableSince,undefined);
});

test('reachable incomplete and inactive replies clear the failure streak without claiming captured recovery',async()=>{
  for(const status of ['incomplete','inactive']){
    let mode='failure';
    const f=worker({reply:async()=>{if(mode==='failure')throw Error('Receiving end does not exist.');return {status};}});
    f.tick();await f.flush();assert.equal(f.state.acquisitionDiagnostics.event.result,'unavailable');
    mode='reply';f.setNow(now+60000);f.tick(2);await f.flush();
    assert.equal(f.state.acquisitionDiagnostics.event.result,status);assert.equal(f.reloads.length,0);
    assert.equal(f.state.eventTransportRecovery.unavailableSince,undefined);
    mode='failure';f.setNow(now+120000);f.tick(3);await f.flush();
    assert.equal(f.reloads.length,0);
    f.setNow(now+180000);f.tick(4);await f.flush();assert.deepEqual(f.reloads,[1,2]);
  }
});

test('context-invalidated replies trigger bounded recovery instead of being mislabeled as navigation',async()=>{
  const f=worker({reply:async()=>({status:'context_invalidated'})});
  f.tick();await f.flush();assert.equal(f.state.acquisitionDiagnostics.event.result,'context_invalidated');
  assert.equal(f.reloads.length,0);
  f.setNow(now+60000);f.tick(2);await f.flush();assert.deepEqual(f.reloads,[1,2]);
});

test('transport recovery rechecks Stop, tab ownership, URL, and connection before reloading',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},
    f=>{f.state.eventTabId=3;},f=>{f.tabMap.set(1,{url:'https://robinhood.com/crypto/ETH'});},
    f=>f.socket.close()]){
    const f=worker({reply:async(id,message)=>{if(id===1)throw Error('Receiving end does not exist.');return freshSpot(message);}});
    f.tick();await f.flush();assert.equal(f.state.spot.price,'$64,123.45');
    const originalGet=f.chrome.tabs.get;let release,calls=0;
    f.chrome.tabs.get=async id=>{
      if(id===1&&++calls===2)return new Promise(resolve=>{release=()=>resolve(originalGet(id));});
      return originalGet(id);
    };
    f.setNow(now+60000);f.tick(2);await f.flush();assert.equal(typeof release,'function');
    change(f);release();await f.flush();assert.equal(f.reloads.length,0);
    assert.equal(f.state.observation,undefined);
  }
});

test('newer coalesced ticks do not erase the in-flight timeout recovery streak',async()=>{
  const deadlines=[];
  const f=worker({reply:()=>new Promise(()=>{}),deadlineTimer:(callback,ms)=>{deadlines.push({callback,ms});return null;}});
  f.tick();await f.flush();f.tick(2);await f.flush();
  for(const deadline of deadlines.splice(0))if(deadline.ms<4500)deadline.callback();await f.flush();
  assert.equal(f.state.acquisitionDiagnostics.event.result,'timeout');
  assert.equal(f.state.eventTransportRecovery.unavailableSince,now);assert.equal(f.reloads.length,0);
  f.setNow(now+60000);f.tick(3);await f.flush();f.tick(4);await f.flush();
  for(const deadline of deadlines.splice(0))if(deadline.ms<4500)deadline.callback();await f.flush();
  assert.deepEqual(f.reloads,[1,2]);assert.equal(f.state.eventTransportRecovery.reloads,1);
  assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('late content recovery writes cannot erase the seeded transport reload budget or hub state',async()=>{
  let failing=true;
  const f=worker({reply:async()=>{if(failing)throw Error('Receiving end does not exist.');return {status:'incomplete'};}});
  const original={reloads:1,lastReloadAt:now-200000,hubCategoryAttempted:true};
  f.state.collectorRecovery=original;
  f.tick();await f.flush();assert.equal(f.state.eventTransportRecovery.reloads,1);
  assert.equal(f.state.collectorRecovery,original);
  f.setNow(now+120000);f.tick(2);await f.flush();assert.equal(f.state.eventTransportRecovery.reloads,2);
  const delayedContent={reloads:0,hubCategoryAttempted:true,controlAttempted:true};
  f.state.collectorRecovery=delayedContent;
  f.setNow(now+360000);f.tick(3);await f.flush();
  f.setNow(now+900000);f.tick(4);await f.flush();
  assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.reloads.filter(id=>id===1).length,2);
  failing=false;f.tick(5);await f.flush();
  assert.equal(f.state.eventTransportRecovery.reloads,3);assert.equal(f.state.eventTransportRecovery.unavailableSince,undefined);
  assert.equal(f.state.collectorRecovery,delayedContent);
});

test('a superseded healthy pair cannot publish after a newer cycle coalesces',async()=>{
  const pending=[];
  const f=worker({reply:(id,message)=>new Promise(resolve=>pending.push({id,message,resolve}))});
  f.tick();await f.flush();f.tick(2);await f.flush();assert.equal(f.socket.sent[0].status,'coalesced');
  for(const value of pending)value.resolve(value.id===1?{...capture('event'),generation:value.message.generation,
    cycleId:value.message.cycleId,observation:f.observation}:freshSpot(value.message));
  await f.flush();assert.equal(f.state.observation,undefined);assert.equal(f.state.spot,undefined);
  assert.equal(f.writes.length,0);assert.equal(f.socket.sent.at(-1).status,'superseded');
});

test('paired publication checks the current cycle again after its awaited storage read',async()=>{
  const f=worker(),originalGet=f.chrome.storage.local.get;let release,publication=false;
  f.chrome.storage.local.get=async keys=>{
    if(Array.isArray(keys)&&keys.includes('history')&&keys.includes('observation'))publication=true;
    if(publication&&Array.isArray(keys)&&keys.length===4&&keys.includes('enabled')&&keys.includes('collectorCommandId')&&keys.includes('eventTabId')){
      publication=false;
      return new Promise(resolve=>{release=()=>resolve(originalGet(keys));});
    }
    return originalGet(keys);
  };
  f.tick();await f.flush();assert.equal(typeof release,'function');
  f.tick(2);await f.flush();assert.equal(f.socket.sent[0].status,'coalesced');
  release();await f.flush();assert.equal(f.state.observation,undefined);assert.equal(f.writes.length,0);
  assert.equal(f.socket.sent.at(-1).status,'inactive');
});

test('BTC navigation during the final publication storage read rejects the already captured pair',async()=>{
  const f=worker(),get=f.chrome.storage.local.get;let publication=false,release;
  f.chrome.storage.local.get=keys=>{
    if(Array.isArray(keys)&&keys.includes('history')&&keys.includes('observation'))publication=true;
    if(publication&&Array.isArray(keys)&&keys.length===4&&keys.includes('enabled')&&keys.includes('collectorCommandId')&&keys.includes('eventTabId')){
      publication=false;
      return new Promise(resolve=>{release=()=>resolve(get(keys));});
    }
    return get(keys);
  };
  f.tick();await f.flush();assert.equal(typeof release,'function');
  f.chrome.tabs.onUpdated.fire(2,{status:'loading'});release();await f.flush();
  assert.equal(f.state.observation,undefined);assert.equal(f.state.spot,undefined);assert.equal(f.writes.length,0);
});

function stalledPrice(origin=0,spotReply){
  let offset=0,cycle=0,healthy=false;
  const timers=[];
  const f=worker({deadlineTimer:(fn,ms)=>{timers.push({fn,ms});return null;},reply:(id,message)=>{
    if(id===1)return freshEvent(f.observation,message,offset);
    if(healthy)return freshSpot(message,{readAt:iso(offset)});
    return spotReply?.(message,offset)??new Promise(()=>{});
  }});
  const at=ms=>{offset=origin+ms;f.setNow(now+offset);};
  async function tick(ms,recoverOnRetry=false){
    at(ms);f.tick(++cycle);await f.flush();
    for(const delay of [1500,3000]){
      if(f.socket.sent.at(-1)?.cycleId===cycle)break;
      if(recoverOnRetry)healthy=true;
      at(ms+delay);timers.findLast(t=>t.ms===1500).fn();await f.flush();
    }
    return f.socket.sent.at(-1)?.diagnostics;
  }
  return {f,tick,recover(){healthy=true;}};
}

function missingPrice(message,offset){
  return {...capture('spot',offset),generation:message.generation,cycleId:message.cycleId,status:'incomplete',spot:null};
}

test('alternating BTC timeouts and current missing prices recover once and wait for a fresh pair',async()=>{
  const {f,tick,recover}=stalledPrice(0,(message,offset)=>message.cycleId%2===0?missingPrice(message,offset):null);
  assert.equal((await tick(0)).spotAttempts,2);
  const missing=await tick(4000);
  assert.equal(missing.eventSource,'fresh');assert.equal(missing.spotResult,'incomplete');
  assert.equal(missing.pairStatus,'incomplete');assert.deepEqual(f.reloads,[]);
  assert.equal(f.state.spotRecovery.unavailableSince,now+3000);
  await tick(6000);assert.deepEqual(f.reloads,[2]);
  f.chrome.tabs.onUpdated.fire(2,{status:'loading'});
  const attempts=f.requests.filter(r=>r.id===2).length;
  recover();await tick(13999);
  assert.equal(f.requests.filter(r=>r.id===2).length,attempts);assert.equal(f.writes.length,0);
  await tick(14000);assert.equal(f.writes.length,1);
  assert.equal(f.state.observation.acquisition.status,'paired');
  assert.equal(f.state.spotRecovery.reloads,0);assert.equal(f.state.spotRecovery.unavailableSince,undefined);
  assert.equal(f.requests.some(r=>r.message.type==='privateTicket'),false);
});

test('current missing BTC prices after a timeout retry use normal capped backoff without accelerating',async()=>{
  const {f,tick}=stalledPrice(0,(message,offset)=>offset===0?null:missingPrice(message,offset));
  const first=await tick(0);
  assert.equal(first.spotAttempts,2);assert.equal(first.spotResult,'incomplete');
  for(const [ms,count] of [[6499,0],[6500,1],[31500,1],[36500,1],[126499,1],[126500,2],[366499,2],[366500,3],[620000,3]]){
    assert.equal((await tick(ms)).pairStatus,'incomplete');
    assert.deepEqual(f.reloads,Array(count).fill(2),String(ms));
  }
  assert.equal(f.writes.length,0);assert.equal(f.state.observation,undefined);
});

test('inactive, unbound or stale missing BTC replies cannot renew or spend a recovery attempt',async()=>{
  for(const invalid of [{status:'inactive'},{kind:'event'},{spot:{}},{generation:'old'},{cycleId:42},{documentId:''},
    {readAt:iso(-1)},{readAt:iso(6001)},{sourceUrl:'https://robinhood.com/crypto/ETH'}]){
    const {f,tick}=stalledPrice(0,(message,offset)=>({...missingPrice(message,offset),...invalid}));
    f.state.spotRecovery={unavailableSince:now-6000,reloads:0};
    await tick(6000);
    assert.deepEqual(f.reloads,[]);assert.equal(f.state.spotRecovery.unavailableSince,undefined);
    assert.equal(f.writes.length,0);
  }
});

test('a missing BTC value needs an independently fresh event and a hidden idle tab',async()=>{
  for(const reason of ['missing event','stale event','active','frozen event','loading','pending event','unknown visibility']){
    const {f,tick}=stalledPrice(0,missingPrice);
    await tick(0);
    const send=f.chrome.tabs.sendMessage;
    f.chrome.tabs.sendMessage=async(id,message)=>{
      const reply=await send(id,message);
      if(id===1&&message.type==='capturePair'){
        if(reason==='missing event')return incompleteEvent(message);
        if(reason==='stale event')reply.observation.sourceHealth.lastSourceUpdateAt=iso(0);
      }
      return reply;
    };
    if(reason==='active')f.tabMap.get(2).active=true;
    if(reason==='unknown visibility')delete f.tabMap.get(2).active;
    if(reason==='frozen event')f.tabMap.get(1).frozen=true;
    if(reason==='loading')f.tabMap.get(2).status='loading';
    if(reason==='pending event')f.tabMap.get(1).pendingUrl='https://robinhood.com/events/other';
    await tick(5000);
    assert.deepEqual(f.reloads,[],reason);assert.equal(f.writes.length,0);
    if(reason==='missing event'||reason==='stale event')assert.equal(f.state.spotRecovery.unavailableSince,undefined);
  }
});

test('the first missing BTC wait starts over on command, event or document changes',async()=>{
  const prior=stalledPrice(0,missingPrice);
  prior.f.state.spotRecovery={unavailableSince:now-60000,reloads:0};
  await prior.tick(0);assert.deepEqual(prior.f.reloads,[],'no short wait inherited from an unrelated transport failure');
  assert.equal(prior.f.state.spotRecovery.unavailableSince,now);
  for(const change of [f=>f.state.collectorCommandId++,f=>{f.observation.roundKey='next-round';},
    f=>f.chrome.tabs.onUpdated.fire(1,{status:'loading'}),f=>f.chrome.tabs.onUpdated.fire(2,{status:'loading'})]){
    const {f,tick}=stalledPrice(0,missingPrice);
    await tick(0);change(f);await tick(5000);
    assert.deepEqual(f.reloads,[],String(change));assert.equal(f.state.spotRecovery.unavailableSince,now+5000);
    await tick(10000);assert.deepEqual(f.reloads,[2]);assert.equal(f.writes.length,0);
  }
});

test('Stop, expiry, activation and conflicting navigation fence the first missing BTC reload',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},f=>f.setNow(now+9500),
    f=>f.chrome.tabs.onActivated.fire({tabId:2}),f=>{f.tabMap.get(2).active=true;},f=>{f.state.spotTabId=9;},
    f=>f.chrome.tabs.onUpdated.fire(1,{status:'loading'}),f=>f.chrome.tabs.onReplaced.fire(3,2),f=>f.socket.close()]){
    const {f,tick}=stalledPrice(0,missingPrice);
    await tick(0);
    const save=f.chrome.storage.local.set;let guarded=false;
    f.chrome.storage.local.set=async patch=>{
      await save(patch);
      if(patch.spotRecovery?.reloads===1){guarded=true;change(f);}
    };
    await tick(5000);
    assert.equal(guarded,true);assert.deepEqual(f.reloads,[],String(change));assert.equal(f.writes.length,0);
  }
});

test('a stale captured price cannot replenish a spent BTC recovery budget',async()=>{
  const {f,tick,recover}=stalledPrice(0,(message,offset)=>freshSpot(message,{readAt:iso(offset),
    spot:{sourceStatus:'stale',lastSourceUpdateAt:iso(0)}}));
  f.state.spotRecovery={unavailableSince:now,reloads:3,lastReloadAt:now,settlingSpotTabId:2};
  await tick(6000);assert.equal(f.state.spotRecovery.reloads,3);
  recover();await tick(7000);assert.equal(f.state.spotRecovery.reloads,0);
  assert.deepEqual(f.reloads,[]);
});

test('persistent isolated BTC timeouts recover on the second hidden reload inside the rollover window',async()=>{
  const {f,tick,recover}=stalledPrice();
  for(const ms of [38000,42000,46000,54000,58000,62000,66000,70000,75999]){
    const d=await tick(ms);
    assert.equal(d.spotResult,'timeout');assert.equal(d.spotAttempts,2);assert.equal(d.retryRole,'spot');
    if(ms===46000)f.chrome.tabs.onUpdated.fire(2,{status:'loading'});
    assert.deepEqual(f.reloads,ms<46000?[]:[2]);
  }
  await tick(80000);
  assert.deepEqual(f.reloads,[2,2]);
  assert.equal(f.state.spotRecovery.lastReloadAt,now+83000);
  f.chrome.tabs.onUpdated.fire(2,{status:'loading'});
  const attempts=f.requests.filter(r=>r.id===2).length;
  recover();await tick(87999);
  assert.equal(f.requests.filter(r=>r.id===2).length,attempts);
  assert.equal(f.writes.length,0);
  await tick(88000);assert.equal(f.writes.length,1);
  assert.equal(f.state.observation.acquisition.status,'paired');
  assert.equal(f.state.spotRecovery.reloads,0);
  assert.equal(f.sockets.length,1);
  assert.equal(f.requests.some(r=>r.message.type==='privateTicket'),false);
});

test('second BTC timeout recovery preserves the four minute final backoff and three reload cap',async()=>{
  const {f,tick}=stalledPrice();
  for(const ms of [0,8000,34000,38000])await tick(ms);
  assert.deepEqual(f.reloads,[2,2]);
  await tick(277999);assert.deepEqual(f.reloads,[2,2]);
  await tick(282000);assert.deepEqual(f.reloads,[2,2,2]);
  await tick(535000);assert.deepEqual(f.reloads,[2,2,2]);
  assert.equal(f.writes.length,0);
});

test('the second accelerated BTC reload needs consecutive failed retries on the same background tab',async()=>{
  for(const change of ['responsive','active','event loading','new command','navigation','long gap','first timeout']){
    const {f,tick}=stalledPrice();
    await tick(0);await tick(8000);
    if(change!=='first timeout')await tick(34000);
    if(change==='active')f.tabMap.get(2).active=true;
    if(change==='event loading')f.tabMap.get(1).pendingUrl='https://robinhood.com/events/other';
    if(change==='new command')f.state.collectorCommandId++;
    if(change==='navigation')f.chrome.tabs.onUpdated.fire(2,{status:'loading'});
    await tick(change==='long gap'?60000:38000,change==='responsive');
    assert.deepEqual(f.reloads,[2],change);
    assert.equal(f.writes.length,change==='responsive'?1:0);
  }
});

test('Stop, expiry and competing navigation still win the second BTC reload race',async()=>{
  for(const change of [f=>{f.state.enabled=false;},f=>{f.state.collectorCommandId++;},f=>f.setNow(now+42500),
    f=>{f.tabMap.get(2).active=true;},f=>{f.tabMap.get(1).pendingUrl='https://robinhood.com/events/other';},
    f=>f.chrome.tabs.onUpdated.fire(1,{status:'loading'}),f=>f.chrome.tabs.onReplaced.fire(3,2),f=>f.socket.close()]){
    const {f,tick}=stalledPrice();
    for(const ms of [0,8000,34000])await tick(ms);
    const save=f.chrome.storage.local.set;let guarded=false;
    f.chrome.storage.local.set=async patch=>{
      await save(patch);
      if(patch.spotRecovery?.reloads===2){guarded=true;change(f);}
    };
    await tick(38000);
    assert.equal(guarded,true);assert.deepEqual(f.reloads,[2],String(change));
    assert.equal(f.writes.length,0);
  }
});

test('a late BTC pair in the successor window restores Manual without another provider start',async()=>{
  const {create,defaults}=require('../extension/workflow-session.js');
  const {f,tick,recover}=stalledPrice(-240000);
  const controls=[],anchorStart=iso(-2040000),deadline=iso(660000);
  let time=now-300000;
  const provider={configured:true,running:false,state:'configured_stopped',requestInFlight:false,forecastRefreshPending:false,
    analysisResumePending:false,safety:{state:'healthy',ready:true,observerInstanceId:'fixture'},
    estimateValidity:{forecastCurrent:true},settings:{intervalSeconds:24,roundLimit:3},
    analysisSession:{phase:'active',anchorStart,deadline,limit:3,elapsedWindows:2}};
  const flow=create({now:()=>time,readProvider:async()=>structuredClone(provider),pauseActions:async()=>true,
    configureProvider:async settings=>assert.equal(settings.intervalSeconds,24),
    controlProvider:async command=>{
      controls.push(command.action);
      provider.running=command.action==='start';
      provider.state=provider.running?'running':'configured_stopped';
      return structuredClone(provider);
    },automatic:{status:()=>({state:'disarmed'}),disarm(){},arm(){assert.fail('unexpected arm');}}});
  const run=await flow.start({mode:'manual',cycleLimit:3,requireStopped:true,limits:{...defaults,roundLimit:3}});
  assert.equal(run.state,'running');assert.equal(run.deadline,deadline);
  provider.analysisSession.elapsedWindows=3;
  for(const ms of [38000,42000,46000,68000,72000,76000,83999,84000]){
    if(ms===83999)recover();
    await tick(ms);
    time=now-240000+ms;
    const paired=f.state.observation?.acquisition.status==='paired';
    Object.assign(provider,{analysisResumePending:!paired,running:paired,state:paired?'running':'waiting_for_data_recovery'});
    Object.assign(provider.safety,{ready:paired,dataRecoveryEligible:!paired,state:paired?'healthy':'paused'});
    const result=await flow.refresh();
    assert.equal(result.deadline,deadline);assert.equal(result.remainingCycles,1);
    assert.equal(result.state,ms===84000?'running':'paused');
    if(!paired)assert.equal(result.reason,'source_recovery_wait');
  }
  assert.deepEqual(f.reloads,[2,2]);assert.deepEqual(controls,['start']);
  assert.equal(f.writes.length,1);
  assert.equal(f.requests.some(r=>r.message.type==='privateTicket'),false);
});

test('a foreground switch or pending event navigation during the final storage read cancels the early reload',async()=>{
  for(const change of ['foreground','event navigating','activation during tab read','Stop during tab read']){
    const {f,tick}=stalledPrice();
    for(const ms of [0,8000,34000])await tick(ms);
    const tabs=f.chrome.tabs,storage=f.chrome.storage.local,get=storage.get,tab=tabs.get;
    let checked=false;
    storage.get=async keys=>{
      const result=await get(keys);
      if(keys.includes('spotRecovery')&&f.state.spotRecovery.reloads===2){
        checked=true;
        if(change==='foreground')f.tabMap.get(2).active=true;
        if(change==='event navigating')f.tabMap.get(1).pendingUrl='https://robinhood.com/events/changed';
      }
      return result;
    };
    tabs.get=async id=>{
      const result={...await tab(id)};
      if(checked&&id===2){
        if(change==='activation during tab read')tabs.onActivated.fire({tabId:2});
        if(change==='Stop during tab read')f.chrome.storage.onChanged.fire({enabled:{oldValue:true,newValue:false}},'local');
      }
      return result;
    };
    await tick(38000);
    assert.equal(checked,true);assert.deepEqual(f.reloads,[2],change);
    assert.equal(f.writes.length,0);
  }
});
