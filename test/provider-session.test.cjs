const test = require('node:test');
const assert = require('node:assert/strict');
const {createProviderSession} = require('../companion/provider-session.cjs');
const {parseForecast, recommendation,forecastRequest,requestForecast} = require('../companion/forecast.cjs');
const {createHistory} = require('../companion/market-context.cjs');
const PublicRecords = require('../extension/public-records.js');
const Market = require('../extension/market.js');

const BASE = Date.parse('2026-11-14T23:34:00Z');
function pendingForecastIo(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
async function flushForecastIo(){for(let i=0;i<12;i++)await Promise.resolve();await new Promise(setImmediate);}
function hangingForecastBody(gate){
  let reads=0,cancels=0,releases=0;
  const reader={read(){return ++reads===1?gate.promise:Promise.resolve({done:true});},cancel(){cancels++;return new Promise(()=>{});},releaseLock(){releases++;}};
  return {response:{ok:true,headers:new Headers(),body:{getReader:()=>reader,cancel:()=>reader.cancel()}},counts:()=>({reads,cancels,releases})};
}

for(const kind of ['fetch','body'])for(const trigger of ['stop','timeout','countdown'])for(const late of ['resolve','reject'])
test('H2 provider settles abort-ignoring '+kind+' on '+trigger+' and fences late '+late,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(),gate=pendingForecastIo(),stream=hangingForecastBody(gate),events=[],records=[];let calls=0,signal,result;
  const s=createProviderSession({getContext:f.getContext,now:f.now,onUsage:kind=>events.push(kind),appendForecast:r=>records.push(r),
    fetchImpl:(_url,options)=>{calls++;signal=options.signal;return kind==='fetch'?gate.promise:Promise.resolve(stream.response);}});
  enable(s);if(trigger==='countdown')s.updateSettings({...s.status().settings,roundLimit:1});
  const pending=s.tick().then(value=>{result=value;return value;});await flushForecastIo();
  const finish=()=>late==='reject'?gate.reject(Error('PRIVATE_LATE_FAILURE')):gate.resolve(kind==='fetch'?stream.response:{done:false,value:Buffer.from(JSON.stringify(response()))});
  try{
    assert.equal(s.status().requestInFlight,true);assert.equal(calls,1);
    if(trigger==='stop')s.control({action:'stop',commandId:3});
    else if(trigger==='countdown'){f.advance(660000);s.status();}
    else{f.advance(4999);t.mock.timers.tick(4999);await flushForecastIo();assert.equal(result,undefined);f.advance(1);t.mock.timers.tick(1);}
    await flushForecastIo();
    assert.equal(signal.aborted,true);assert.equal(s.status().requestInFlight,false,'aborted I/O must settle before the ignored upstream promise');
    assert.equal(result.status,trigger==='timeout'?'provider_backoff':'discarded');
    if(trigger==='timeout')assert.equal(result.code,'provider_timeout');
    assert.deepEqual(events,['request','unknown']);assert.equal(s.status().reportedCost,0);assert.equal(records.length,0);
    if(kind==='body')assert.equal(stream.counts().cancels,1);
    finish();await pending;await flushForecastIo();
    assert.deepEqual(events,['request','unknown']);assert.equal(records.length,0);assert.equal(s.status().lastForecast,null);
    assert.equal(s.status().requestInFlight,false);assert.equal(s.status().running,trigger==='timeout');
    assert.equal((await s.tick()).status,trigger==='timeout'?'provider_backoff':'not_started');assert.equal(calls,1);
    if(kind==='fetch'&&late==='resolve'){assert.equal(stream.counts().cancels,1);assert.equal(stream.counts().reads,0);}
    assert.doesNotMatch(JSON.stringify(s.status()),/PRIVATE_LATE_FAILURE|fake-test-key-only/);
  }finally{finish();await pending;s.stop();}
});

test('H2 original five-second deadline spans delayed headers and body, then ordinary fresh recovery succeeds',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(),headers=pendingForecastIo(),body=pendingForecastIo(),stream=hangingForecastBody(body),records=[],events=[];let calls=0,result;
  const s=createProviderSession({getContext:f.getContext,now:f.now,onUsage:kind=>events.push(kind),appendForecast:r=>records.push(r),
    fetchImpl:()=>++calls===1?headers.promise:Promise.resolve(new Response(JSON.stringify(response())))});
  enable(s);const pending=s.tick().then(value=>{result=value;return value;});
  try{
    f.advance(4000);t.mock.timers.tick(4000);headers.resolve(stream.response);await flushForecastIo();
    f.advance(999);t.mock.timers.tick(999);await flushForecastIo();assert.equal(result,undefined);
    f.advance(1);t.mock.timers.tick(1);await flushForecastIo();
    assert.equal(result?.code,'provider_timeout');assert.equal(stream.counts().cancels,1);assert.equal(s.status().requestInFlight,false);
    f.advance(30000);freshFailureInput(f);assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,2);
    assert.equal(records.length,1);assert.equal(records[0].forecast.inputAsOf,new Date(f.now()).toISOString());
    assert.deepEqual(events,['request','unknown','request','complete']);assert.equal(s.status().reportedCost,.001);
    body.reject(Error('PRIVATE_OLD_BODY'));await flushForecastIo();assert.equal(records.length,1);assert.equal(s.status().requestInFlight,false);
  }finally{headers.resolve(stream.response);body.resolve({done:true});await pending;s.stop();}
});

test('H2 caller abort fences pre-aborted and just-resolved responses without parsing or publishing',async()=>{
  const packet=fixture().getContext({}),pre=new AbortController();let calls=0;
  pre.abort();await assert.rejects(requestForecast(packet,'synthetic-only',pre.signal,async()=>{calls++;return new Response(JSON.stringify(response()));}),{code:'provider_timeout'});
  assert.equal(calls,0);
  for(const kind of ['fetch','body']){
    const controller=new AbortController(),gate=pendingForecastIo(),stream=hangingForecastBody(gate);let result;
    const pending=requestForecast(packet,'synthetic-only',controller.signal,()=>kind==='fetch'?gate.promise:Promise.resolve(stream.response))
      .then(value=>{result={value};},error=>{result={code:error.code};});
    await flushForecastIo();gate.resolve(kind==='fetch'?stream.response:{done:false,value:Buffer.from(JSON.stringify(response()))});controller.abort();
    await flushForecastIo();assert.deepEqual(result,{code:'provider_timeout'});await pending;assert.equal(stream.counts().cancels,1);
  }
});

test('H2 Stop retains the append barrier until the actual archive callback settles',async()=>{
  const f=fixture(),gate=pendingForecastIo(),events=[];let appended=0,result;
  const s=createProviderSession({getContext:f.getContext,now:f.now,onUsage:kind=>events.push(kind),
    fetchImpl:async()=>new Response(JSON.stringify(response())),appendForecast:()=>{appended++;return gate.promise;}});
  enable(s);const pending=s.tick().then(value=>{result=value;return value;});await flushForecastIo();
  try{
    assert.equal(appended,1);s.stop();await flushForecastIo();assert.equal(result,undefined);assert.equal(s.status().requestInFlight,true);
    gate.resolve();assert.equal((await pending).status,'discarded');assert.equal(s.status().requestInFlight,false);
    assert.deepEqual(events,['request','complete']);assert.equal(s.status().reportedCost,.001);assert.equal(s.status().lastForecast,null);
  }finally{gate.resolve();await pending;s.stop();}
});
function fixture(start = BASE) {
  let now = start;
  const title = 'BTC 15 min · 6:30–6:45 PM EST';
  const about = "Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms = Market.parseAbout(about,title,null);
  let spot = {price:'$63,800.00',observedAt:new Date(now).toISOString()};
  let current = PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/session',
    observedAt:new Date(now).toISOString(),title,window:terms.window,terms,
    pairs:[{side:'YES',threshold:'63,713.28',condition:'or above',bid:59,ask:60}],spotContext:spot});
  const history=createHistory();
  history.ingest({type:'observation',at:current.observedAt,evidenceReceivedAt:current.observedAt,observation:current});
  return {history,getContext:settings=>history.packet(current,spot,now,settings),
    now:()=>now, advance(ms){now+=ms;},
    spot(value,time=now){spot={price:value,observedAt:new Date(time).toISOString()};},
    quoteTime(time=now){const observedAt=new Date(time).toISOString();current={...current,observedAt,pairs:current.pairs.map(pair=>({...pair,observedAt}))};},
    current:()=>current};
}
function ratingsFixture(limit=5,stateStore=null,sessionOptions=()=>({})){
  const f=fixture(),records=[],gate=pendingForecastIo();
  const safety={state:'paused',ready:false,resumeAvailable:false,ratingsOnlyReady:true,
    incidentId:'held',observerInstanceId:'worker',observerGeneration:'socket',reasons:['execution_uncertain'],
    ratingsOnlyMarket:{roundKey:f.current().roundKey,...f.current().window,capturedAt:f.current().observedAt,boundary:false}};
  let calls=0,acks=0,accept=true;
  const provider=createProviderSession({now:f.now,stateStore,getContext:f.getContext,getSafety:()=>safety,
    requestReady:()=>accept, resumeSafety:()=>{acks++;return false;},
    getEligibility:()=>({state:'none',hold:false}),appendForecast:r=>records.push(r),
    fetchImpl:()=>{calls++;return gate.promise;},...sessionOptions(f)});
  provider.configure({key:'test-fixture-only',commandId:1});
  provider.updateSettings({...provider.status().settings,roundLimit:limit});
  const start={action:'start',newSession:true,purpose:'ratings_only',ratingsIncidentId:'held',observerGeneration:'socket',commandId:2};
  return {f,provider,safety,records,start,calls:()=>calls,acks:()=>acks,accept:v=>{accept=v;},
    respond:()=>gate.resolve(new Response(JSON.stringify(response())))};
}
test('interval-only save uses current companion settings and leaves Manual recovery and the active countdown alone',()=>{
  let stored=null,fail=false;
  const store={supported:true,load:()=>structuredClone(stored),save:value=>{
    if(fail)throw Error('storage unavailable');
    stored=structuredClone(value);
  }};
  const {provider,start,f,calls,acks}=ratingsFixture(3,store);
  provider.updateSettings({intervalSeconds:30,screenshotEnabled:true,missingScanThreshold:7,
    decisionCosts:{runningCostPerRoundCents:1.5,settlementFeeCents:0}});
  const before=provider.control(start);
  const saved=provider.updateSettings({intervalSeconds:24});
  assert.deepEqual(saved.settings,{...before.settings,intervalSeconds:24});
  assert.deepEqual(saved.analysisSession,before.analysisSession);
  assert.equal(saved.persistence.reason,'saved');
  assert.equal(saved.running,true);
  assert.equal(saved.purpose,before.purpose);
  assert.equal(calls(),0);
  assert.equal(acks(),0);
  for(const bad of [null,0,61,2.5,'24',false])assert.throws(()=>provider.updateSettings({intervalSeconds:bad}),/invalid settings/);
  assert.throws(()=>provider.updateSettings({intervalSeconds:12,roundLimit:9}),/invalid settings/);
  assert.throws(()=>provider.updateSettings({intervalSeconds:12,other:1}),/invalid settings/);
  assert.deepEqual(provider.status().settings,saved.settings);
  provider.stop();
  const reopened=createProviderSession({now:f.now,getContext:f.getContext,stateStore:store});
  assert.deepEqual(reopened.status().settings,saved.settings);
  assert.equal(reopened.status().running,false);
  fail=true;
  assert.equal(reopened.updateSettings({intervalSeconds:20}).persistence.reason,'save_failed');
  assert.equal(stored.settings.intervalSeconds,24);
});
test('Jev settings preserve the active countdown and survive a later Start and companion reopen',()=>{
  let stored=null;
  const store={supported:true,load:()=>structuredClone(stored),save:value=>{stored=structuredClone(value);}};
  const {provider,start,f}=ratingsFixture(5,store);
  const running=provider.control(start);
  const edited=provider.updateSettings({...running.settings,intervalSeconds:24});
  assert.equal(edited.running,true);
  assert.equal(edited.analysisSession.deadline,running.analysisSession.deadline);
  assert.equal(edited.settings.intervalSeconds,24);
  assert.equal(edited.persistence.reason,'saved');
  assert.throws(()=>provider.updateSettings({roundLimit:3}),/countdown/);
  provider.stop();
  assert.equal(provider.status().supportsRoundLimitOnly,true);
  const updated=provider.updateSettings({roundLimit:3});
  assert.deepEqual(updated.settings,{...edited.settings,roundLimit:3});
  assert.throws(()=>provider.updateSettings({roundLimit:4,intervalSeconds:30}),/invalid settings/);
  assert.throws(()=>provider.updateSettings({roundLimit:null}),/invalid settings/);
  const reopened=createProviderSession({now:f.now,getContext:f.getContext,stateStore:store});
  assert.deepEqual(reopened.status().settings,updated.settings);
});
for(const intervalOnly of [false,true])
test('Jev settings move the next request from 30 to 24 seconds without restarting or double-firing ('+(intervalOnly?'interval only':'full form')+')',async t=>{
  const f=fixture(),sent=[];
  const provider=createProviderSession({now:f.now,getContext:f.getContext,appendForecast:()=>{},
    fetchImpl:async()=>{sent.push(f.now());return new Response(JSON.stringify(response()));}});
  t.after(()=>provider.stop());
  provider.updateSettings({...provider.status().settings,intervalSeconds:30,roundLimit:5});
  enable(provider);
  assert.equal((await provider.tick()).status,'forecast_recorded');
  const {settings,analysisSession}=provider.status();
  const refresh=ms=>{f.advance(ms);f.quoteTime();f.spot('$63,800.00');};
  refresh(10000);
  const {roundLimit,...preferences}=settings;
  const result=provider.updateSettings(intervalOnly?{intervalSeconds:24}:{...preferences,intervalSeconds:24});
  assert.equal(result.settings.roundLimit,roundLimit);
  assert.equal(result.analysisSession.deadline,analysisSession.deadline);
  refresh(13999);
  assert.equal((await provider.tick()).status,'not_due');
  refresh(1);
  assert.equal((await provider.tick()).status,'forecast_recorded');
  assert.equal((await provider.tick()).status,'not_due');
  assert.deepEqual(sent,[BASE,BASE+24000]);
});
test('Jev settings report an in-memory cadence separately from failed persistence',()=>{
  const {provider}=ratingsFixture(5,{supported:true,load:()=>null,save(){throw Error('offline fixture');}});
  const updated=provider.updateSettings({...provider.status().settings,intervalSeconds:24});
  assert.equal(updated.settings.intervalSeconds,24);
  assert.equal(updated.persistence.available,false);
  assert.equal(updated.persistence.reason,'save_failed');
});
test('manual ratings-only accepts one public forecast with the selected countdown and no trading recommendation',async()=>{
  const a=ratingsFixture(),status=a.provider.control(a.start);
  assert.equal(status.running,true);
  assert.equal(status.purpose,'ratings_only');
  assert.equal(a.provider.entryResearchRunning(),false);
  assert.equal(status.safety.ready,false);
  assert.equal(status.analysisSession.deadline,'2026-11-15T00:45:00.000Z');
  assert.throws(()=>a.provider.updateSettings({...status.settings,roundLimit:0}),/countdown/);
  const result=a.provider.tick();assert.equal(a.calls(),1);a.respond();
  assert.equal((await result).status,'forecast_recorded');
  const current=a.provider.status();
  assert.ok(current.lastForecast);assert.equal(current.estimateValidity.forecastCurrent,true);
  assert.equal(current.recommendation,null);assert.equal(current.estimateValidity.eligible,false);
  assert.equal(a.records[0].forecast.recommendation.action,'WAIT');
  assert.equal(a.acks(),0);
  assert.equal(a.provider.control({action:'start',newSession:true,commandId:3}).purpose,'ratings_only');
  a.f.advance(71*60000);
  assert.equal(a.provider.status().analysisSession.phase,'completed');
  assert.equal(a.provider.status().lastForecast,null);
  assert.equal((await a.provider.tick()).status,'not_started');
});
test('manual ratings-only requires its explicit incident and worker generation before spending',async()=>{
  for(const change of [{ratingsIncidentId:'other'},{observerGeneration:'other'},{newSession:false}]){
    const a=ratingsFixture();assert.equal(a.provider.control({...a.start,...change}).running,false);
    assert.equal((await a.provider.tick()).status,'not_started');assert.equal(a.calls(),0);assert.equal(a.acks(),0);
  }
  const a=ratingsFixture();a.safety.ratingsOnlyReady=false;
  assert.equal(a.provider.control(a.start).running,false);assert.equal(a.acks(),0);
});

for(const boundary of ['request','response','append'])for(const captureState of
  (boundary==='request'?['newer_pending']:['newer_pending','unverified','stale'])){
  test('manual ratings publication: '+captureState+' at '+boundary,async t=>{
    const issued=7;
    let latestIssued=issued,storedCycle=issued,appends=0,changeCapture;
    const a=ratingsFixture(5,null,f=>{
      const at=f.current().observedAt;
      const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
      function publicContext(settings){
        const acquisition={generation:'socket',cycleId:storedCycle,status:'paired',capturedAt:at,eventReadAt:at,spotReadAt:at};
        const observation={...f.current(),sourceHealth:health,acquisition};
        return f.history.packet(observation,{...health,price:'$63,800.00',observedAt:at},f.now(),settings);
      }
      function applyChange(){
        if(captureState==='newer_pending')latestIssued++;
        if(captureState==='unverified')storedCycle=1000;
        if(captureState==='stale')f.advance(6000);
      }
      function knownCapture(packet){
        const capture=packet.current.observation.acquisition;
        return packet.current.liveUsable===true&&capture?.generation==='socket'&&capture.cycleId===issued;
      }
      const requestReady=packet=>knownCapture(packet)&&packet.current.observation.acquisition.cycleId===latestIssued;
      assert.ok(requestReady(publicContext({})));
      changeCapture=applyChange;
      if(boundary==='request')applyChange();
      return {requireLive:true,getContext:publicContext,requestReady,ratingsPublishReady:knownCapture,
        appendForecast(){appends++;if(boundary==='append')applyChange();}};
    });
    t.after(()=>a.provider.stop());
    assert.equal(a.provider.control(a.start).running,true);
    const result=a.provider.tick();
    if(boundary==='request'){
      assert.equal((await result).status,'waiting_for_current_data');
      assert.equal(a.calls(),0);assert.equal(appends,0);return;
    }
    assert.equal(a.calls(),1);
    if(boundary==='response')changeCapture();
    a.respond();
    const published=captureState==='newer_pending';
    assert.equal((await result).status,published?'forecast_recorded':'discarded');
    const status=a.provider.status();
    assert.equal(status.requestInFlight,false);assert.equal(status.estimateValidity.forecastCurrent,published);
    assert.equal(status.purpose,'ratings_only');assert.equal(status.state,'running');
    assert.equal(status.recommendation,null);assert.equal(a.provider.entryResearchRunning(),false);
    assert.equal(appends,boundary==='append'||published?1:0);
    assert.equal(a.calls(),1);
  });
}
test('manual ratings-only fences deferred outputs on Stop, transport replacement or stale public data',async()=>{
  for(const revoke of ['stop','worker','socket','stale','capture']){
    const a=ratingsFixture(0);assert.equal(a.provider.control(a.start).analysisSession.deadline,null);
    const pending=a.provider.tick();assert.equal(a.calls(),1);
    if(revoke==='stop')a.provider.control({action:'stop',commandId:3});
    if(revoke==='worker')a.safety.observerInstanceId='replacement';
    if(revoke==='socket')a.safety.observerGeneration='replacement';
    if(revoke==='stale')a.safety.ratingsOnlyReady=false;
    if(revoke==='capture')a.accept(false);
    a.respond();assert.equal((await pending).status,'discarded');
    assert.equal(a.provider.status().lastForecast,null);assert.equal(a.records.length,0);
    assert.equal(a.acks(),0);a.provider.stop();
  }
});
test('manual ratings-only persistence failure before paid dispatch or restart leaves no spending authority',async()=>{
  let persisted=null,fail=false;
  const store={supported:true,load:()=>persisted,save:value=>{if(fail)throw Error('unavailable');persisted=structuredClone(value);}};
  const a=ratingsFixture(5,store);assert.equal(a.provider.control(a.start).running,true);
  fail=true;
  assert.equal((await a.provider.tick()).status,'not_started');
  assert.equal(a.calls(),0);assert.equal(a.provider.status().purpose,null);
  assert.equal(a.provider.status().persistence.reason,'save_failed');
  fail=false;
  const restarted=ratingsFixture(5,store);
  assert.equal(restarted.provider.status().analysisSession.phase,'active');
  assert.equal(restarted.provider.status().running,false);
  assert.equal((await restarted.provider.tick()).status,'not_started');
  assert.equal(restarted.calls(),0);
});

function response() {
  return {model:'typesafe/jev-1.14',usage:{cost:0.001,input_tokens:100},answers:{
    action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},
    settlement_yes:{type:'noul',noul:.806},
    strength:{type:'score',score:7,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))},
  }};
}
test('forecast distinguishes verified empty payouts from missing, stale, future or malformed history',async()=>{
  const f=fixture(),packet=f.getContext(),requests=[];
  const valid={checkedAt:BASE-899999,last14Days:{wins:0,losses:0,coverage:'complete'},
    latest100:{wins:1,losses:0,coverage:'partial'}};
  async function request(data){
    const count=requests.length;
    await requestForecast({...packet,matchedPayouts:data},'synthetic-only',new AbortController().signal,
      async(_url,options)=>{requests.push(JSON.parse(options.body));return new Response(JSON.stringify(response()));});
    assert.equal(requests.length,count+1);
    return requests.at(-1).state;
  }
  assert.deepEqual((await request(valid)).matchedPayouts,{
    last14Days:{wins:0,losses:0,sample:0,actualRate:null,coverage:'complete'},
    latest100:{wins:1,losses:0,sample:1,actualRate:1,coverage:'partial'}});
  const interval={index:8,payoutProbability:.5,verified:0,simulated:30,groups:['PRIVATE_MARKER'],netCents:12345};
  for(const payoutProbability of [0,1,15/31,.5,.845]){
    const result=await request({...valid,interval:{...interval,payoutProbability}});
    assert.deepEqual(result.entryIntervalEstimate,{index:8,payoutProbability});
  }
  for(const change of [{index:7},{index:9},{payoutProbability:'PRIVATE_MARKER'},{payoutProbability:1.01},
    {payoutProbability:-.01},{payoutProbability:null},{payoutProbability:undefined,estimateNetCents:1}]){
    const result=await request({...valid,interval:{...interval,...change}});
    assert.equal(result.entryIntervalEstimate,undefined);
    assert.equal(result.matchedPayouts.latest100.sample,1);
  }
  const unknown={wins:null,losses:null,sample:null,actualRate:null,coverage:'unknown'};
  const first=await request({checkedAt:BASE,interval});
  assert.deepEqual(first.matchedPayouts,{last14Days:unknown,latest100:unknown});
  assert.deepEqual(first.entryIntervalEstimate,{index:8,payoutProbability:.5});
  assert.equal((await request({checkedAt:BASE,interval:{index:8,payoutProbability:.6}})).entryIntervalEstimate,undefined);
  const noPayouts={...valid,latest100:valid.last14Days};
  assert.deepEqual((await request({...noPayouts,interval})).entryIntervalEstimate,{index:8,payoutProbability:.5});
  assert.equal((await request({...noPayouts,interval:{index:8,payoutProbability:.6}})).entryIntervalEstimate,undefined);
  for(const data of [undefined,null,{...valid,checkedAt:BASE-900000},{...valid,checkedAt:BASE+1},
    {...valid,last14Days:null},...[{wins:'PRIVATE_MARKER'},{losses:-1},{wins:1.5},{losses:100},{coverage:'PRIVATE_MARKER'}]
      .map(change=>({...valid,latest100:{...valid.latest100,...change}}))]){
    const result=await request(data);
    assert.deepEqual(result.matchedPayouts,{last14Days:unknown,latest100:unknown});
    assert.equal(result.entryIntervalEstimate,undefined);
  }
  assert.doesNotMatch(JSON.stringify(requests),/PRIVATE_MARKER/);
});

test('DEC25 cadence observes overdue busy and safety waits without another request',async t=>{
  const {provider,start,f,safety,calls,respond}=ratingsFixture(3);
  t.after(()=>provider.stop());
  provider.updateSettings({...provider.status().settings,intervalSeconds:24});
  provider.control(start);
  const pending=provider.tick();
  f.advance(24001);
  assert.equal((await provider.tick()).status,'busy');
  assert.deepEqual(provider.status().cadence.lastDueWait,{at:new Date(f.now()).toISOString(),reason:'busy',overdueMs:1});
  safety.ratingsOnlyReady=false;safety.ratingsOnlyMarket.boundary=true;
  assert.equal((await provider.tick()).status,'waiting_for_current_data');
  assert.equal(provider.status().cadence.lastDueWait.reason,'safety_wait');
  respond();assert.equal((await pending).status,'discarded');
  assert.equal(provider.status().lastForecast,null);assert.equal(calls(),1);
});

test('DEC25 cadence separates late capture eligibility from duplicate calls at 24 seconds',async t=>{
  const f=fixture(),sent=[];let cycle=1,issued=1;
  const provider=createProviderSession({now:f.now,requireLive:true,appendForecast:()=>{},
    getContext(settings){
      const at=f.current().observedAt,health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
      return f.history.packet({...f.current(),sourceHealth:health,acquisition:{
        generation:'fixture',cycleId:cycle,status:'paired',capturedAt:at,eventReadAt:at,spotReadAt:at}},
      {price:'$63,800.00',observedAt:at,...health},f.now(),settings);
    },
    requestReady:packet=>packet.current.usable&&cycle===issued,
    fetchImpl:async()=>{sent.push(f.now());return new Response(JSON.stringify(response()));}});
  t.after(()=>provider.stop());
  provider.updateSettings({...provider.status().settings,intervalSeconds:24});enable(provider);
  const advance=ms=>{f.advance(ms);f.quoteTime();f.spot('$63,800.00');};
  assert.equal((await provider.tick()).status,'forecast_recorded');
  issued++;advance(23999);await provider.tick();
  assert.equal(provider.status().cadence.lastDueWait,null);
  advance(1);assert.equal((await provider.tick()).status,'waiting_for_current_data');
  assert.equal(provider.status().cadence.lastDueWait.reason,'request_not_ready');
  advance(16082);await provider.tick();
  const wait={at:new Date(BASE+40082).toISOString(),reason:'request_not_ready',overdueMs:16082};
  assert.deepEqual(provider.status().cadence.lastDueWait,wait);
  assert.equal(provider.status().estimateValidity.forecastCurrent,false);
  cycle=issued;advance(1);
  const pending=provider.tick();assert.equal((await provider.tick()).status,'busy');
  assert.equal((await pending).status,'forecast_recorded');
  assert.deepEqual(provider.status().cadence,{lastStartedAt:new Date(BASE+40083).toISOString(),lastGapMs:40083,lastDueWait:wait});
  advance(24000);await provider.tick();
  assert.equal(provider.status().cadence.lastDueWait.reason,'duplicate_capture');
  assert.deepEqual(sent,[BASE,BASE+40083]);assert.equal(provider.status().reportedCost,.002);
  provider.control({action:'stop',commandId:3});provider.control({action:'start',newSession:true,commandId:4});
  assert.deepEqual(provider.status().cadence,{lastStartedAt:null,lastGapMs:null,lastDueWait:null});
});

test('one-second captures keep an accepted WAIT rating visible until its original expiry on a 30-second Jev cadence',async t=>{
  const f=fixture(),sent=[];let capture=1,issued=1,trusted=true;
  const recorded=packet=>trusted && packet.current.liveUsable && packet.current.observation.acquisition?.generation==='fixture'
    && packet.current.observation.acquisition.cycleId===capture;
  const provider=createProviderSession({now:f.now,requireLive:true,
    getContext(settings){
      const at=f.current().observedAt,health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
      return f.history.packet({...f.current(),sourceHealth:health,acquisition:{
        generation:'fixture',cycleId:capture,status:'paired',capturedAt:at,eventReadAt:at,spotReadAt:at}},
      {price:'$63,800.00',observedAt:at,...health},f.now(),settings);
    },
    requestReady:packet=>recorded(packet)&&capture===issued,ratingsPublishReady:recorded,
    getEligibility:()=>({state:'none',hold:false}),appendForecast:()=>{},
    fetchImpl:async()=>{sent.push(f.now());const result=response();
      result.answers.action={type:'choice',choice:'WAIT',confidence:.9,probabilities:{WAIT:.9,YES:.05,NO:.05}};
      return new Response(JSON.stringify(result));}});
  t.after(()=>provider.stop());
  provider.updateSettings({...provider.status().settings,intervalSeconds:30});enable(provider);
  assert.equal((await provider.tick()).status,'forecast_recorded');
  const original=provider.status().lastForecast;assert.equal(original.modelAction,'WAIT');
  const end=Date.parse(original.expiresAt);assert.equal(end,f.now()+30000);
  await provider.tick();assert.equal(provider.status().estimateValidity.forecastCurrent,true,'duplicate delivery');
  for(let second=1;second<30;second++){
    f.advance(1000);issued++;await provider.tick();
    const current=provider.status();
    assert.equal(current.estimateValidity.forecastCurrent,true,'fresh recorded pair during capture '+second);
    assert.equal(current.lastForecast.inputHash,original.inputHash);assert.equal(current.lastForecast.expiresAt,original.expiresAt);
    assert.equal(current.recommendation,null,'issuing a new capture does not authorize an order');
    trusted=false;assert.equal(provider.status().estimateValidity.forecastCurrent,false);trusted=true;
    capture=issued;f.quoteTime();f.spot('$63,800.00');
    assert.equal((await provider.tick()).status,'not_due');
  }
  f.advance(1000);issued++;await provider.tick();
  assert.deepEqual(sent,[BASE]);assert.equal(provider.status().estimateValidity.forecastCurrent,false);
  capture=issued;f.quoteTime();f.spot('$63,800.00');
  assert.equal((await provider.tick()).status,'forecast_recorded');assert.deepEqual(sent,[BASE,end]);
  provider.stop();assert.equal(provider.status().estimateValidity.forecastCurrent,false);
});

test('running cost estimate reaches decision math and shadow without changing saved settings',async()=>{
  const f=fixture(),events=[];
  const estimate={status:'assumed',value:2,source:'user-baseline-per-round'};
  const s=createProviderSession({getContext:f.getContext,now:f.now,appendForecast:()=>{},getRunningCost:()=>estimate,
    onUsage:(kind,event)=>events.push({kind,...event}),fetchImpl:async()=>new Response(JSON.stringify(response()))});
  enable(s);assert.equal((await s.tick()).status,'forecast_recorded');
  assert.equal(s.simulationState().decisionCosts.runningCostPerRoundCents,2);
  assert.equal(s.status().decisionMath.costs.runningCostPerRoundCents.value,2);
  assert.equal(s.status().settings.decisionCosts.runningCostPerRoundCents,null);
  assert.deepEqual(events.map(x=>x.kind),['request','complete']);
  assert.equal(events[0].id,events[1].id);assert.equal(events[1].reportedCostDollars,.001);
  assert.doesNotMatch(JSON.stringify(events),/fake-test-key-only|Authorization|answers|holdings/);s.stop();
});

test('responses first delivered after Stop remain unread and record unknown billing once',async()=>{
  for(const fail of [false,true]){
    const f=fixture(),events=[],records=[];let finish;
    const s=createProviderSession({getContext:f.getContext,now:f.now,appendForecast:record=>records.push(record),onUsage:(kind,event)=>events.push({kind,...event}),
      fetchImpl:()=>new Promise((resolve,reject)=>{finish=()=>fail?reject(Error('request failed')):resolve(new Response(JSON.stringify(response())));})});
    enable(s);const pending=s.tick();s.stop();finish();assert.equal((await pending).status,'discarded');
    assert.deepEqual(events.map(x=>x.kind),['request','unknown']);
    assert.equal(events[0].id,events[1].id);
    assert.equal(events[1].reportedCostDollars,undefined);assert.equal(s.status().reportedCost,0);assert.equal(records.length,0);
  }
});
function session(f, fetchImpl, records=[]) {
  return createProviderSession({getContext:f.getContext,now:f.now,fetchImpl,
    getEligibility:()=>({state:'none',hold:false}),appendForecast(record){records.push(PublicRecords.sanitize(record));}});
}
function enable(s) {s.configure({key:'fake-test-key-only',commandId:1});s.control({action:'start',commandId:2});}

test('new sessions recheck the recovered public market even without prior orders',()=>{
  const f=fixture(),market={roundKey:'current',sourceUrl:'event',instrumentId:'instrument',eventId:'series',symbol:'symbol'};
  const safety={state:'paused',ready:false,resumeAvailable:true,ratingsOnlyReady:false,persistence:'durable',
    observerGeneration:'worker',incidentId:'gap',reasons:['round_unverified'],recoveredPublicMarket:market};
  const proof=PublicRecords.publicFeedResumeProof(safety),resumes=[];
  const provider=createProviderSession({getContext:f.getContext,now:f.now,
    getSafety:()=>resumes.length?{...safety,ready:true,state:'healthy',reasons:[],incidentId:null}:safety,
    resumeSafety:(id,evidence)=>{resumes.push([id,evidence]);return true;},
    appendForecast:()=>assert.fail('unexpected forecast'),fetchImpl:()=>assert.fail('unexpected request')});
  provider.configure({key:'synthetic-key-only',commandId:1});
  provider.updateSettings({...provider.status().settings,roundLimit:5});
  const control={action:'start',newSession:true,acknowledgedIncidentId:'gap',autoContinuation:true};
  const good={...control,currentMarketResume:proof};
  assert.equal(provider.canCaptureCostStart({...control,commandId:2}),false);
  assert.throws(()=>provider.control({...control,commandId:2}),/public feed start/);
  assert.equal(provider.canCaptureCostStart({...good,commandId:3}),true);
  safety.recoveredPublicMarket={...market,instrumentId:'changed'};
  assert.throws(()=>provider.control({...good,commandId:3}),/public feed start/);
  assert.equal(resumes.length,0);
  safety.recoveredPublicMarket=market;
  assert.equal(provider.control({...good,commandId:4}).running,true);
  assert.deepEqual(resumes,[['gap',proof]]);
  provider.stop();
});

test('a prior-market Manual provider Start keeps its source-only acknowledgement bound across the usage read and final safety check',async()=>{
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  for(const change of ['unchanged','archive','execution','extra public reason','different incident','different observer','newer Stop','at final resume']){
    const f=fixture(),at=new Date(f.now()).toISOString(),usage=pendingForecastIo(),reading=pendingForecastIo();
    const supervisor=createSafetySupervisor({now:f.now,store:{supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}}});
    const input={connection:{connected:true,generation:'original'},executionUncertain:false,snapshot:{...f.current(),
      spotContext:{observedAt:at},acquisition:{generation:'original'},liveUsable:true,logStatus:'recording',
      quoteStatus:{YES:{status:'fresh',ask:40,observedAt:at}}}};
    const disconnect=()=>supervisor.observe({...input,connection:{...input.connection,connected:false}});
    const archiveFault=()=>{supervisor.observe({...input,snapshot:{...input.snapshot,logStatus:'unavailable'}});supervisor.observe(input);};
    assert.equal(supervisor.observe(input).ready,true);disconnect();const prior=supervisor.observe(input);
    const proof={incidentId:prior.incidentId,observerGeneration:'original',reasons:['capture_unpaired','transport_disconnected']};
    assert.deepEqual(PublicRecords.publicFeedResumeProof(prior),proof);
    const control={action:'start',newSession:true,commandId:2,manualPublicFeedResume:proof,acknowledgedIncidentId:prior.incidentId};
    let resumeCalls=0;
    const provider=createProviderSession({getContext:f.getContext,now:f.now,getSafety:()=>supervisor.status(),
      resumeSafety:(id,bound)=>{resumeCalls++;if(change==='at final resume')archiveFault();return supervisor.resume(id,bound);},
      appendForecast:()=>assert.fail('unexpected forecast'),fetchImpl:()=>assert.fail('unexpected forecast request'),
      usageFetchImpl:()=>{reading.resolve();return usage.promise;}});
    provider.configure({key:'synthetic-key-only',commandId:1});
    if(change==='unchanged'){
      for(const invalid of [null,false,{},[],{...proof,observerGeneration:null},{...proof,reasons:[]},{...proof,extra:true}]){
        assert.equal(provider.canCaptureCostStart({...control,manualPublicFeedResume:invalid}),false);
      }
      assert.equal(provider.canCaptureCostStart({...control,purpose:'ratings_only'}),false);
      assert.equal(provider.canCaptureCostStart({...control,acknowledgedIncidentId:'other'}),false);
      provider.updateSettings({...provider.status().settings,roundLimit:5});
      const mixed={...control,autoContinuation:true};
      assert.equal(provider.canCaptureCostStart(mixed),false);
      assert.throws(()=>provider.control(mixed),/invalid public feed start/);
      assert.equal(provider.canCaptureCostStart({...control,currentMarketResume:proof}),false);
      assert.equal(supervisor.status().incidentId,prior.incidentId);
    }
    assert.equal(provider.canCaptureCostStart(control),true,change);
    const waiting=provider.captureCostBoundary('start','2');await reading.promise;
    if(change==='archive')archiveFault();
    if(change==='execution'){supervisor.observe({...input,executionUncertain:true});supervisor.observe(input);}
    if(change==='extra public reason'){
      supervisor.observe({...input,snapshot:{...input.snapshot,observedAt:new Date(f.now()-6000).toISOString()}});supervisor.observe(input);
    }
    if(change==='different incident'){assert.equal(supervisor.resume(prior.incidentId),true);disconnect();supervisor.observe(input);}
    if(change==='different observer')supervisor.observe({...input,connection:{connected:true,generation:'replacement'},
      snapshot:{...input.snapshot,acquisition:{generation:'replacement'}}});
    if(change==='newer Stop')provider.control({action:'stop',commandId:3});
    usage.resolve(new Response(JSON.stringify({data:{usage:1}})));await waiting;
    if(change==='unchanged')assert.equal(provider.control(control).running,true,change);
    else if(change==='at final resume')assert.equal(provider.control(control).running,false,change);
    else assert.throws(()=>provider.control(control),/public feed start/,change);
    assert.equal(resumeCalls,['unchanged','at final resume'].includes(change)?1:0,change);
    assert.equal(supervisor.status().incidentId===null,change==='unchanged',change);
    if(change!=='unchanged'){
      assert.equal(supervisor.status().acknowledged,false,change);assert.equal(provider.status().running,false,change);
    }
  }
});

function continuityMarket(now,quarter,withExchangeIdentity=false){
  const at=new Date(now).toISOString(),clocks=['6:30','6:45','7:00','7:15','7:30'],from=clocks[quarter],to=clocks[quarter+1];
  const title=`BTC 15 min · ${from}–${to} PM EST`;
  const terms=Market.parseAbout(`Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${to} PM EST on November 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${from} PM EST on November 14, 2026, then the market resolves to Yes.`,title,null);
  const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at},spot={price:'$101.00',observedAt:at,...health};
  const sourceUrl='https://robinhood.com/events/synthetic-continuity-'+quarter;
  const quoteEvidence={kind:'companion-public-book',sourceUrl,roundKey:Market.roundKey(terms.window,'100.00',sourceUrl),
    eventId:'11111111-1111-4111-8111-111111111111',instrumentId:'22222222-2222-4222-8222-'+String(quarter).padStart(12,'0'),
    symbol:'KXBTC15M-SYNTHETIC-'+quarter,receivedAt:at,sourceUpdatedAt:at,validatedAt:at,identityVerifiedAt:at,metadataReceivedAt:at};
  const observation=PublicRecords.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:at,sourceHealth:health,
    acquisition:{generation:'same',cycleId:quarter+1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
    pairs:['YES','NO'].map(side=>({side,threshold:'100.00',condition:'or above',bid:40,ask:42,observedAt:at,
      ...(withExchangeIdentity?{provenance:quoteEvidence.kind,quoteEvidence}:{})}))});
  return {observation,spot};
}

test('Jev sends the successor contract and aggregate history without old market or order rows',async()=>{
  const boundary=Date.parse('2026-11-14T23:45:00Z');
  let now=boundary-35000,market=continuityMarket(now,0,true),context;
  const history=createHistory(),requests=[],accepted=[];
  const oldRound=market.observation.roundKey;
  history.ingest({type:'observation',observation:market.observation},market.observation.observedAt);
  for(let i=0;i<30;i++){
    const at=new Date(now-i*5000).toISOString();
    history.ingest({type:'spot',evidenceReceivedAt:at,spot:{...market.spot,
      price:'$'+(110+i%3).toFixed(2),observedAt:at,lastReadAt:at,lastSourceUpdateAt:at}});
  }
  const s=createProviderSession({now:()=>now,requireLive:true,getContext:settings=>{
    context=history.packet(market.observation,market.spot,now,settings);
    return {...context,ownOrders:[{id:'prior-order-sentinel'}]};
  },appendForecast:record=>history.ingest({...record,evidenceReceivedAt:record.at}),
  onAcceptedForecast:value=>accepted.push(value.forecast.roundKey),
  fetchImpl:async(_url,options)=>{
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify(response()));
  }});
  enable(s);
  try{
    assert.equal((await s.tick()).status,'forecast_recorded');
    now=boundary+1000;market=continuityMarket(now,1,true);
    assert.equal((await s.tick()).status,'forecast_recorded');
    const [oldRequest,newRequest]=requests;
    assert.equal(oldRequest.state.current.observation.roundKey,oldRound);
    assert.equal(newRequest.state.current.observation.roundKey,market.observation.roundKey);
    assert.deepEqual(accepted,[oldRound,market.observation.roundKey]);
    assert.equal(context.roundHistory.priorObservedRounds[0].roundKey,oldRound);
    assert.equal(context.roundHistory.forecastsAtIssuance[0].roundKey,oldRound);
    assert.ok(context.priceHistory.hourMinuteBars.values.length>0);
    assert.deepEqual(newRequest.state.decisionMath.movement.volatility,context.decisionMath.movement.volatility);
    assert.ok(newRequest.state.decisionMath.movement.volatility.logSigmaPerSqrtSecond>0);
    const wire=JSON.stringify(newRequest);
    assert.ok(!wire.includes(oldRound));
    assert.doesNotMatch(wire,/synthetic-continuity-0|prior-order-sentinel|forecastsAtIssuance|laterOutcomes|priorObservedRounds|lastMinuteSamples|hourMinuteBars|previous_response_id|conversation/);
    assert.equal(newRequest.state.packetBudget.serializedBytes,Buffer.byteLength(JSON.stringify(newRequest.state)));
  }finally{s.stop();}
});

test('ordinary forecast cannot publish after the market rolls while its archive write is pending',async()=>{
  const boundary=Date.parse('2026-11-14T23:45:00Z');
  let now=boundary-1000,market=continuityMarket(now,0,true);
  const history=createHistory(),archive=pendingForecastIo(),appended=[],published=[];
  const s=createProviderSession({now:()=>now,requireLive:true,getContext:settings=>history.packet(market.observation,market.spot,now,settings),
    fetchImpl:async()=>new Response(JSON.stringify(response())),
    appendForecast(record){appended.push(record.forecast.roundKey);if(appended.length===1)return archive.promise;},
    onAcceptedForecast:value=>published.push(value.forecast.roundKey)});
  enable(s);const pending=s.tick();
  try{
    await flushForecastIo();
    assert.deepEqual(appended,[market.observation.roundKey]);assert.deepEqual(published,[]);
    now=boundary+5000;market=continuityMarket(now,1,true);
    archive.resolve();
    assert.equal((await pending).status,'discarded');assert.deepEqual(published,[]);
    assert.equal(s.status().lastForecast,null);
    now=boundary+31000;market=continuityMarket(now,1,true);
    assert.equal((await s.tick()).status,'forecast_recorded');
    assert.deepEqual(published,[market.observation.roundKey]);
  }finally{archive.resolve();await pending;s.stop();}
});

function useTargetMarket(market){
  const o=market.observation;
  const about='Will BTC be at or above the $100.00 target price at the end of the 15-minute window (6:45 PM - 7:00 PM EST)? '
    +"The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "
    +"Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 7:00 PM EST on Saturday, November 14, 2026.";
  const terms=Market.parseAbout(about,o.title,o.window);
  assert.ok(terms);
  market.observation=PublicRecords.sanitizeObservation({...o,terms,pairs:o.pairs.map(row=>({...row,
    quoteEvidence:{...row.quoteEvidence,symbol:'BTC15M-26NOV141900-00'}}))});
}

function manualContinuationFixture(options={}){
  const end=Date.parse('2026-11-14T23:45:00Z');
  let now=end-9000,market=continuityMarket(now,0,true),calls=0,heldRound;
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs'),history=createHistory();
  const supervisor=createSafetySupervisor({now:()=>now,store:{supported:true,load:require('../companion/incident-store.cjs').emptyState,save(){}}});
  const connection={connected:true,instanceId:'worker',generation:'same',disconnectSequence:0,hardDisconnectSequence:0},override={};
  const safety=()=>({...supervisor.observe({connection:{...connection},collectorStopped:false,executionUncertain:!!heldRound,executionIssueRound:heldRound,
    snapshot:PublicRecords.snapshot(market.observation,market.spot,false,'recording',now)}),...override});
  const provider=createProviderSession({now:()=>now,getSafety:safety,getObserverConnection:()=>connection,
    recoverSafetyData:supervisor.recoverData,ratingsPublishReady:options.ratingsPublishReady,stateStore:options.stateStore,
    getContext:s=>history.packet(market.observation,market.spot,now,s),
    scopePriorOrderStart:proof=>{
      options.onScope?.(proof);
      if(!options.scopePriorOrders||!supervisor.scopePriorOrderStart(proof,market.observation,true))return false;
      heldRound=undefined;
      options.afterScope?.();
      return true;
    },
    appendForecast:options.appendForecast||(()=>{}),fetchImpl:async()=>{calls++;return new Response(JSON.stringify(response()));}});
  function at(time,quarter,source){
    now=time;market=continuityMarket(now,quarter,true);
    if(source==='target')useTargetMarket(market);
    if(source==='reconnected')market.observation.acquisition.generation=connection.generation;
    if(source==='btc_missing')market.spot=null;
    if(source==='missing')market.observation=null;
    if(source==='unpaired')market.observation={...market.observation,acquisition:null};
  }
  const start=(optIn=true,limit=5,mode='manual')=>{
    provider.configure({key:'synthetic-offline-key',commandId:1});
    provider.updateSettings({...provider.status().settings,roundLimit:limit,intervalSeconds:30});
    const continuation=mode==='auto'?{autoContinuation:true}:{manualContinuation:true};
    return provider.control({action:'start',newSession:true,...(optIn?continuation:{}),commandId:2});
  };
  const successor=()=>{
    const {roundKey,window,exchangeContractId}=market.observation;
    return {roundKey,start:window.start,end:window.end,exchangeContractId};
  };
  const priorOrderStart=pause=>{
    const o=market.observation,{eventId,instrumentId,symbol}=o.pairs[0].quoteEvidence;
    return {incidentId:pause.ratingsIncidentId,observerGeneration:pause.observerGeneration,roundKey:o.roundKey,
      contractFingerprint:PublicRecords.contractFingerprint(o),eventId,instrumentId,symbol,
      priorOrderMarkets:[{roundKey:pause.roundKey,start:pause.windowStart,end:pause.windowEnd}]};
  };
  return {provider,start,end,at,now:()=>now,connection,override,successor,priorOrderStart,calls:()=>calls,hold(){
    heldRound=market.observation.roundKey;provider.reconcileContext();return provider.status();
  }};
}

for(const reader of ['isRunning','entryResearchRunning','simulationState']){
  test('Manual 3 expires on the first '+reader+' read while disconnected with the timer delayed',()=>{
    let saved;
    const stateStore={supported:true,load:()=>null,save:value=>{saved=structuredClone(value);}};
    const {provider,start,connection,at,end,calls}=manualContinuationFixture({stateStore});
    const running=()=>reader==='simulationState'?provider.simulationState().running:provider[reader]();
    try{
      const initial=start(true,3);
      assert.equal(initial.analysisSession.deadline,'2026-11-15T00:15:00.000Z');
      at(end+1799999,2);
      assert.equal(running(),true);
      Object.assign(connection,{connected:false,generation:null,disconnectSequence:1,lastDisconnectReason:'capture_ack_timeout'});
      at(end+1800000,3,'missing');
      assert.equal(running(),false);
      assert.equal(saved.analysisSession.phase,'completed');
      const status=provider.status();
      assert.equal(status.analysisSession.phase,'completed');
      assert.equal(status.analysisSession.elapsedWindows,3);
      assert.equal(status.analysisSession.deadline,initial.analysisSession.deadline);
      assert.equal(status.analysisResumePending,false);
      assert.equal(calls(),0);
    }finally{provider.stop();}
  });
}

for(const outcome of ['resume','stop','expired']){
  test('Manual 3 at 24s across BTC gaps with a delayed continuation receipt: '+outcome,async()=>{
    const stop=outcome==='stop';
    const Workflow=require('../extension/workflow-session.js');
    const {provider,hold,at,end,now,calls}=manualContinuationFixture();
    const actions=[],receipt=pendingForecastIo(),sent=pendingForecastIo();
    let commandId=1;
    const flow=Workflow.create({now,automatic:require('../extension/auto-session.js').create({now}),
      readProvider:()=>provider.status(),configureProvider:settings=>provider.updateSettings(settings),
      prepareManualContinuation:()=>true,
      controlProvider:async body=>{
        actions.push(body.action);
        const result=provider.control({...body,commandId:++commandId});
        if(body.action==='continue_manual_ratings'){sent.resolve();await receipt.promise;}
        return result;
      }});
    const check=(cycles,state)=>{
      const status=flow.status();
      assert.equal(status.mode,'manual');
      assert.equal(status.automatic.state,'disarmed');
      assert.equal(status.deadline,'2026-11-15T00:15:00.000Z');
      assert.equal(status.remainingCycles,cycles);
      assert.equal(status.state,state);
    };
    try{
      provider.configure({key:'synthetic-offline-key',commandId});
      provider.updateSettings({intervalSeconds:24});
      await flow.start({mode:'manual',cycleLimit:3,limits:{...Workflow.defaults,roundLimit:3},requireStopped:true});
      check(3,'running');
      assert.equal((await provider.tick()).status,'forecast_recorded');
      assert.ok(hold().safety.reasons.includes('execution_uncertain'));
      assert.equal((await flow.refresh()).reason,'pending_next_cycle');
      check(3,'paused');
      at(end+500,1,'btc_missing');
      assert.equal((await flow.refresh()).reason,'pending_next_cycle');
      assert.equal((await provider.tick()).status,'not_started');
      assert.deepEqual(actions,['start']);
      check(2,'paused');
      at(end+1000,1);
      const pending=flow.refresh();
      await Promise.race([sent.promise,pending.then(()=>assert.fail('missing continuation'))]);
      at(end+4000,1);
      if(stop)await flow.stop();
      if(outcome==='expired')at(end+1800000,3,'missing');
      receipt.resolve();
      await pending;
      if(outcome!=='resume'){
        if(stop)check(2,'stopped');
        assert.equal((await provider.tick()).status,'not_started');
        assert.equal(calls(),1);
      }else{
        check(2,'running');
        assert.equal(flow.status().purpose,'ratings_only');
        assert.equal(flow.check({action:'BUY'}),'own_submission_unresolved');
        for(const offset of [15000,39000]){
          at(end+offset-1,1);
          assert.equal((await provider.tick()).status,'not_due');
          at(end+offset,1);
          assert.equal((await provider.tick()).status,'forecast_recorded');
          assert.equal(provider.status().recommendation,null);
        }
        at(end+900100,2,'btc_missing');
        assert.equal((await flow.refresh()).reason,'source_recovery_wait');
        check(1,'paused');
        assert.equal((await provider.tick()).status,'waiting_for_current_data');
        assert.equal(calls(),3);
        at(end+906000,2);
        await flow.refresh();
        check(1,'running');
        assert.equal((await provider.tick()).status,'forecast_recorded');
        assert.equal(flow.check({action:'BUY'}),'own_submission_unresolved');
        assert.equal(calls(),4);
      }
      at(end+1800000,3,'missing');
      await flow.refresh();
      assert.equal(flow.publicStatus().remainingCycles,0);
      check(0,stop?'stopped':'completed');
      assert.equal(flow.status().reason,stop?'user_stopped':'countdown_complete');
      assert.equal(provider.status().analysisSession.phase,'completed');
      assert.equal((await provider.tick()).status,'not_started');
      assert.equal(calls(),stop||outcome==='expired'?1:4);
      assert.deepEqual(actions,['start','continue_manual_ratings','stop']);
    }finally{receipt.resolve();provider.stop();}
  });
}

for(const outcome of ['ratings','Stop','missing proof']){
  test('Manual 3 execution hold during second-round feed loss: '+outcome,async()=>{
    const Workflow=require('../extension/workflow-session.js'),scopes=[],actions=[];
    const {provider,hold,at,end,now,priorOrderStart,calls}=manualContinuationFixture({scopePriorOrders:true,onScope:p=>scopes.push(p)});
    let commandId=1;
    const flow=Workflow.create({now,automatic:require('../extension/auto-session.js').create({now}),
      readProvider:()=>provider.status(),configureProvider:settings=>provider.updateSettings(settings),
      prepareManualContinuation:pause=>outcome==='missing proof'?false:{priorOrderStart:priorOrderStart(pause),accept:()=>true},
      controlProvider:body=>{actions.push(body.action);return provider.control({...body,commandId:++commandId});}});
    try{
      provider.configure({key:'synthetic-offline-key',commandId});
      const started=await flow.start({mode:'manual',cycleLimit:3,limits:{...Workflow.defaults,roundLimit:3},requireStopped:true});
      assert.equal(started.state,'running');
      at(end+479000,1);
      assert.equal((await flow.refresh()).remainingCycles,2);
      at(end+480000,1,'btc_missing');
      const paused=hold();
      assert.ok(paused.safety.reasons.includes('execution_uncertain'));
      assert.ok(paused.safety.reasons.includes('btc_missing'));
      assert.equal(paused.safety.ratingsOnlyReady,false);
      await flow.refresh();await flushForecastIo();
      assert.equal(flow.status().reason,'pending_next_cycle');
      assert.equal(flow.status().recoveryPending,true);
      at(end+490000,1);
      assert.equal((await flow.refresh()).reason,'pending_next_cycle');
      assert.equal((await provider.tick()).status,'not_started');
      if(outcome==='Stop')await flow.stop();
      at(end+901000,2,'unpaired');
      await flow.refresh();
      assert.equal(provider.status().running,false);
      assert.equal(calls(),0);
      at(end+902000,2);
      const result=await flow.refresh();
      assert.equal(result.deadline,started.deadline);
      assert.equal(result.remainingCycles,1);
      assert.equal(result.automatic.state,'disarmed');
      assert.deepEqual(scopes,[]);
      assert.equal(provider.status().safety.incidentId,paused.safety.incidentId);
      if(outcome==='ratings'){
        assert.equal(result.purpose,'ratings_only');assert.equal(result.state,'running');
        assert.equal(flow.check({action:'BUY'}),'own_submission_unresolved');
        assert.deepEqual(actions,['start','continue_manual_ratings']);
        assert.equal((await provider.tick()).status,'forecast_recorded');
        assert.equal(provider.status().recommendation,null);
      }else{
        assert.equal(result.reason,outcome==='Stop'?'user_stopped':'pending_next_cycle');
        assert.equal(provider.status().running,false);assert.equal(calls(),0);
        assert.ok(!actions.includes('continue_manual_ratings'));
      }
    }finally{provider.stop();}
  });
}

test('Execution with a missing feed cannot inherit an unverified Manual quarter or change Auto',()=>{
  for(const fault of ['Auto','missing transport','changed generation','different contract','old incident','mixed incident','expired']){
    const {provider,start,at,end,hold,connection,override,successor}=manualContinuationFixture();
    try{
      if(fault==='missing transport')delete connection.hardDisconnectSequence;
      start(true,3,fault==='Auto'?'auto':'manual');
      at(end+479000,1);assert.equal(provider.status().safety.ready,true);
      if(fault==='changed generation')connection.generation='replacement';
      if(fault==='old incident')override.firstSeenAt=new Date(end-1000).toISOString();
      if(fault==='mixed incident')override.reasons=['execution_uncertain','capture_unpaired','archive_unavailable'];
      if(fault==='different contract')override.ratingsOnlyMarket={...successor(),exchangeContractId:'other'};
      at(fault==='expired'?end+901000:end+480000,1,'btc_missing');
      const paused=hold();
      assert.equal(paused.state,'safety_paused',fault);
      assert.equal(paused.manualRatingsPause,undefined,fault);
    }finally{provider.stop();}
  }
});

test('Manual countdown retains a second-market execution pause after earlier same-worker recovery',async()=>{
  const {provider,start,end,at,hold,connection,successor}=manualContinuationFixture();
  try{
    const original=start(true,3);
    Object.assign(connection,{connected:false,generation:null,disconnectSequence:1,lastDisconnectReason:'capture_ack_timeout'});
    at(end-7000,0,'unpaired');
    assert.equal(provider.status().analysisResumePending,true);
    Object.assign(connection,{connected:true,generation:'reconnected'});
    at(end-3000,0,'reconnected');
    assert.equal(provider.status().safety.ready,true);
    assert.equal((await provider.tick()).status,'forecast_recorded');
    at(end+60000,1,'reconnected');
    assert.equal((await provider.tick()).status,'forecast_recorded');
    const second=successor(),paused=hold();
    assert.equal(paused.running,false);
    assert.equal(paused.safety.ratingsOnlyReady,true);
    assert.equal(paused.manualRatingsPause?.roundKey,second.roundKey);
    assert.equal(paused.manualRatingsPause.observerGeneration,'reconnected');
    assert.equal(paused.manualPauseOriginGeneration,'same');
    assert.equal(paused.manualRatingsPause.deadline,original.analysisSession.deadline);
    at(end+901000,2,'reconnected');
    const result=provider.control({action:'continue_manual_ratings',commandId:3,...paused.manualRatingsPause,successor:successor()});
    assert.equal(result.purpose,'ratings_only');
    assert.equal(result.safety.ready,false);
    assert.equal(result.analysisSession.deadline,original.analysisSession.deadline);
    assert.equal(result.recommendation,null);
    assert.equal(result.manualPauseOriginGeneration,undefined);
  }finally{provider.stop();}
});

for(const fault of ['replacement','hard disconnect','missing origin','missing counter','no disconnect','reversed time','unverified pair','Stop','Auto']){
  test('Manual pause cannot inherit a recovered generation after '+fault,()=>{
    const {provider,start,end,at,hold,connection}=manualContinuationFixture({ratingsPublishReady:()=>fault!=='unverified pair'});
    try{
      if(fault==='missing origin')delete connection.hardDisconnectSequence;
      start(true,3,fault==='Auto'?'auto':'manual');
      Object.assign(connection,{connected:false,generation:null,disconnectSequence:1,lastDisconnectReason:'capture_ack_timeout'});
      at(end-7000,0,'unpaired');
      assert.equal(provider.status().analysisResumePending,true);
      if(fault==='Stop')provider.control({action:'stop',commandId:3});
      if(fault==='missing origin')connection.hardDisconnectSequence=0;
      if(fault==='replacement')connection.instanceId='different';
      if(fault==='hard disconnect')connection.hardDisconnectSequence++;
      if(fault==='missing counter')delete connection.hardDisconnectSequence;
      if(fault==='no disconnect')connection.disconnectSequence=0;
      Object.assign(connection,{connected:true,generation:'reconnected'});
      at(fault==='reversed time'?end-8000:end-3000,0,'reconnected');
      provider.status();
      at(end+60000,1,'reconnected');provider.status();
      const paused=hold();
      assert.equal(paused.running,false);
      assert.equal(paused.safety.ready,false);
      assert.equal(paused.manualRatingsPause,undefined);
      assert.equal(paused.manualPauseOriginGeneration,undefined);
      assert.equal(paused.autoPauseOriginGeneration,undefined);
    }finally{provider.stop();}
  });
}

test('Manual pause keeps its original generation through a second disconnect and rejects a replay',async()=>{
  for(const next of ['third','same']){
    const {provider,start,end,at,hold,connection,successor}=manualContinuationFixture();
    try{
      const original=start(true,3);
      Object.assign(connection,{connected:false,generation:null,disconnectSequence:1,lastDisconnectReason:'capture_ack_timeout'});
      at(end-7000,0,'unpaired');provider.reconcileContext();
      Object.assign(connection,{connected:true,generation:'second'});
      at(end-3000,0,'reconnected');provider.reconcileContext();
      at(end+60000,1,'reconnected');
      assert.equal((await provider.tick()).status,'forecast_recorded');
      const paused=hold();
      assert.equal(paused.manualPauseOriginGeneration,'same');
      assert.equal(paused.manualRatingsPause.observerGeneration,'second');
      Object.assign(connection,{connected:false,generation:null,disconnectSequence:2,lastDisconnectReason:'socket_closed'});
      at(end+62000,1,'unpaired');
      assert.equal(provider.status().manualPauseAwaitingPair,true);
      Object.assign(connection,{connected:true,generation:next});
      at(end+901000,2,'reconnected');
      const restored=provider.status();
      if(next==='same'){
        assert.equal(restored.manualRatingsPause,undefined);
        assert.equal(restored.running,false);
        continue;
      }
      assert.equal(restored.manualPauseOriginGeneration,'same');
      assert.deepEqual(restored.manualRatingsPause,{...paused.manualRatingsPause,observerGeneration:'third'});
      const stale=provider.control({action:'continue_manual_ratings',commandId:3,...paused.manualRatingsPause,successor:successor()});
      assert.equal(stale.running,false);
      const result=provider.control({action:'continue_manual_ratings',commandId:4,...restored.manualRatingsPause,successor:successor()});
      assert.equal(result.purpose,'ratings_only');
      assert.equal(result.analysisSession.deadline,original.analysisSession.deadline);
    }finally{provider.stop();}
  }
});

test('Manual workflow and companion recover a held countdown only after the new generation has a fresh pair',async()=>{
  const Workflow=require('../extension/workflow-session.js');
  for(const outcome of ['verified','Stop','zero','worker','unknown transport']){
    const {provider,connection,now,at,end,hold,calls}=manualContinuationFixture();
    let commandId=1;
    const actions=[],flow=Workflow.create({now,readProvider:()=>provider.status(),
      configureProvider:settings=>provider.updateSettings(settings),
      controlProvider:body=>{actions.push(body.action);return provider.control({...body,commandId:++commandId});},
      automatic:{status:()=>({state:'disarmed'}),disarm(){}},
      prepareManualContinuation:(pause,successor,current)=>current()&&pause.observerGeneration==='reconnected'});
    try{
      provider.configure({key:'synthetic-offline-key',commandId});
      provider.updateSettings({...provider.status().settings,intervalSeconds:30});
      const started=await flow.start({mode:'manual',cycleLimit:2,limits:{...Workflow.defaults,roundLimit:2},requireStopped:true});
      assert.equal(started.state,'running');
      hold();assert.equal((await flow.refresh()).reason,'pending_next_cycle');
      Object.assign(connection,{connected:false,generation:null,disconnectSequence:1,lastDisconnectReason:'capture_ack_timeout'});
      at(end-1000,0,'unpaired');assert.equal((await flow.refresh()).recoveryPending,true);
      at(end+225000,1,'missing');
      const waiting=await flow.refresh();
      assert.equal(waiting.remainingCycles,1);assert.equal(waiting.stopPending,false);
      assert.equal(waiting.reason,'pending_next_cycle');assert.equal(waiting.deadline,started.deadline);
      assert.equal((await provider.tick()).status,'not_started');assert.equal(calls(),0);
      if(outcome==='Stop')await flow.stop();
      if(outcome==='zero'){
        at(end+900000,2,'missing');
        const expired=await flow.refresh();
        assert.equal(expired.remainingCycles,0);assert.equal(expired.reason,'countdown_complete');
        assert.equal(provider.status().analysisSession.phase,'completed');
      }
      if(outcome==='worker')connection.instanceId='other';
      if(outcome==='unknown transport')delete connection.hardDisconnectSequence;
      Object.assign(connection,{connected:true,generation:'reconnected'});
      await flow.refresh();assert.equal(actions.includes('continue_manual_ratings'),false);
      at(outcome==='zero'?end+901000:end+230000,outcome==='zero'?2:1,'reconnected');
      const result=await flow.refresh();
      assert.equal(result.state==='running',outcome==='verified',outcome);
      assert.equal(result.deadline,started.deadline);
      assert.equal(provider.status().settings.intervalSeconds,30);
      if(outcome==='verified'){
        assert.equal(result.purpose,'ratings_only');assert.equal(result.remainingCycles,1);
        assert.equal(flow.check({action:'BUY'}),'own_submission_unresolved');
        assert.deepEqual(actions,['start','continue_manual_ratings']);
        assert.equal((await provider.tick()).status,'forecast_recorded');
        assert.equal(calls(),1);
      }else{
        assert.equal(actions.includes('continue_manual_ratings'),false);
        assert.equal(provider.status().running,false);assert.equal(calls(),0);
      }
    }finally{provider.stop();}
  }
});

test('Manual extended continuation requires an original transport record',()=>{
  const {provider,start,end,at,hold,successor,connection}=manualContinuationFixture();
  try{
    start();
    delete connection.hardDisconnectSequence;
    const pause=hold().manualRatingsPause;
    at(end+268000,1);
    const refused=provider.control({action:'continue_manual_ratings',commandId:3,...pause,successor:successor()});
    assert.equal(refused.running,false);
    assert.equal(refused.manualRatingsPause,undefined);
  }finally{provider.stop();}
});

test('Manual execution hold continues ratings only in the adjacent quarter on the original countdown and cadence',async()=>{
  const {provider,start,end,at,hold,successor,calls}=manualContinuationFixture();
  try{
    const started=start();
    assert.equal((await provider.tick()).status,'forecast_recorded');
    const paused=hold(),proof=paused.manualRatingsPause;
    assert.ok(proof,'the active Manual clock must retain its public research continuation');
    assert.equal(proof.anchorStart,started.analysisSession.anchorStart);assert.equal(proof.deadline,started.analysisSession.deadline);
    for(const field of ['running','requestInFlight','analysisResumePending','forecastRefreshPending'])assert.equal(paused[field],false);
    const resume={action:'continue_manual_ratings',...proof};
    assert.equal(provider.control({...resume,successor:successor(),commandId:3}).running,false,'same market is ineligible');
    at(end-7000,0,'unpaired');assert.deepEqual(provider.status().manualRatingsPause,proof);
    at(end+200,1,'missing');assert.deepEqual(provider.status().manualRatingsPause,proof);
    assert.equal((await provider.tick()).status,'not_started');assert.equal(calls(),1);
    at(end+1000,1);
    const match=successor();
    for(const [i,wrong] of [{...match,roundKey:'wrong-round'},{...match,exchangeContractId:'wrong-instrument'},{...match,end:match.start}].entries()){
      assert.equal(provider.control({...resume,successor:wrong,commandId:4+i}).running,false);
      assert.equal((await provider.tick()).status,'not_started');assert.equal(calls(),1);
    }
    const continued=provider.control({...resume,successor:match,commandId:7});
    assert.equal(continued.running,true);assert.equal(continued.purpose,'ratings_only');assert.equal(continued.safety.ready,false);
    assert.equal(continued.manualRatingsPause,undefined);assert.equal(continued.lastForecast,null);
    assert.equal(continued.analysisSession.deadline,proof.deadline);assert.equal(continued.analysisSession.anchorStart,proof.anchorStart);
    assert.equal((await provider.tick()).status,'not_due');assert.equal(calls(),1);
    at(end+21000,1);
    assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(calls(),2);assert.equal(provider.status().recommendation,null);
    at(end+895000,1,'unpaired');
    assert.equal(provider.status().ratingsRolloverWaiting,true);assert.equal(provider.status().lastForecast,null);
    at(end+901000,2,'missing');assert.equal(provider.status().ratingsRolloverWaiting,true);
    assert.equal((await provider.tick()).status,'waiting_for_current_data');assert.equal(calls(),2);
    at(end+902000,2);assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(calls(),3);
    assert.equal(provider.status().analysisSession.deadline,proof.deadline);
    at(Date.parse(proof.deadline),2);assert.equal((await provider.tick()).status,'not_started');assert.equal(calls(),3);
  }finally{provider.stop();}
});

for(const mode of ['manual','auto'])test('P0 '+mode+' target rollover requires the same live pause and a matching mode audit',async()=>{
  for(const fault of ['none','other audit','other mode','expired','wrong hold','stop','stop during scope','reversed clock','stale confirmation']){
    let scopes=0;
    const f=manualContinuationFixture({scopePriorOrders:true,onScope(){scopes++;},afterScope(){
      if(fault==='stop during scope')f.provider.control({action:'stop',commandId:4});
      if(fault==='reversed clock')f.at(f.end+999,1,'target');
      if(fault==='stale confirmation')f.at(f.end+5000,1,'target');
    }});
    try{
      const initial=f.start(true,3,mode);
      assert.equal((await f.provider.tick()).status,'forecast_recorded');
      const pause=f.hold().manualRatingsPause;
      f.at(f.end+1000,1,'target');
      const entry=f.priorOrderStart(pause),other=mode==='auto'?'manual':'auto';
      entry.currentEntryAudit={schema:(fault==='other audit'?other:mode)+'-current-entry-audit/v1',
        roundKey:entry.roundKey,contractFingerprint:entry.contractFingerprint,
        coverageStartedAt:Date.parse(pause.windowStart)+60000,validatedAt:f.end};
      if(fault==='expired')entry.currentEntryAudit.validatedAt-=5000;
      if(fault==='wrong hold')entry.priorOrderMarkets=[];
      const body={action:'continue_manual_ratings',...pause,commandId:3,successor:f.successor(),priorOrderStart:entry,
        ...((fault==='other mode'?other:mode)==='auto'?{autoContinuation:true}:{})};
      if(fault==='stop')f.provider.stop();
      const result=f.provider.control(body);
      assert.equal(result.analysisSession.deadline,initial.analysisSession.deadline);
      assert.equal(result[other+'EntryContinuation'],undefined);
      if(fault==='none'){
        assert.deepEqual(result[mode+'EntryContinuation'],body.successor);
        assert.equal(result.running,true);
        assert.equal(result.lastForecast,null);
        assert.equal((await f.provider.tick()).status,'not_due');
        assert.equal(f.provider.control({...body,commandId:5})[mode+'EntryContinuation'],undefined);
        assert.equal(scopes,1);
      }else{
        assert.equal(result[mode+'EntryContinuation'],undefined,fault);
        assert.equal(result.running,false,fault);
        assert.equal(scopes,['stop during scope','reversed clock','stale confirmation'].includes(fault)?1:0,fault);
      }
      assert.equal(f.calls(),1);
    }finally{f.provider.stop();}
  }
});

test('Manual continuation scopes an earlier order only for the exact successor and keeps its original cadence',async()=>{
  for(const fault of ['none','foreign event','wrong historical order','wrong successor','explicit Stop']){
    const scopeCalls=[];
    const f=manualContinuationFixture({scopePriorOrders:true,onScope:value=>scopeCalls.push(value)});
    const {provider,start,end,at,hold,successor,priorOrderStart,calls}=f;
    try{
      const original=start();
      assert.equal((await provider.tick()).status,'forecast_recorded');
      const pause=hold().manualRatingsPause;
      assert.ok(pause);
      if(fault==='explicit Stop')provider.control({action:'stop',commandId:3});
      at(end+1000,1);
      const next=successor(),proof=priorOrderStart(pause);
      if(fault==='foreign event')proof.eventId='11111111-1111-4111-8111-111111111112';
      if(fault==='wrong historical order')proof.priorOrderMarkets[0].roundKey='foreign-round';
      const result=provider.control({action:'continue_manual_ratings',...pause,commandId:4,priorOrderStart:proof,
        successor:fault==='wrong successor'?{...next,exchangeContractId:'foreign-instrument'}:next});
      assert.equal(scopeCalls.length,['none','foreign event'].includes(fault)?1:0,fault);
      assert.equal(result.running,['none','foreign event'].includes(fault),fault);
      if(fault==='none'){
        assert.equal(result.purpose,null);assert.equal(result.safety.ready,true);assert.equal(result.safety.incidentId,null);
        assert.deepEqual(result.manualEntryContinuation,next);
        assert.equal(result.analysisSession.anchorStart,original.analysisSession.anchorStart);
        assert.equal(result.analysisSession.deadline,original.analysisSession.deadline);
        assert.equal(result.analysisSession.limit,original.analysisSession.limit);
        assert.equal(result.settings.intervalSeconds,30);
        assert.equal((await provider.tick()).status,'not_due');assert.equal(calls(),1);
        at(end+21000,1);assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(calls(),2);
        assert.equal(provider.status().analysisSession.deadline,original.analysisSession.deadline);
      }else{
        assert.equal(result.manualEntryContinuation,undefined,fault);assert.equal(result.safety.ready,false,fault);
        assert.equal(result.purpose,fault==='foreign event'?'ratings_only':null,fault);
      }
    }finally{provider.stop();}
  }
});

for(const mode of ['auto','manual'])for(const fault of ['none','hard disconnect','wrong worker','wrong incident','no disconnect proof','stopped','stale proof','backward clock','unknown disconnect','replayed generation'])
  test(mode+' retains only the same observer across an interrupted execution hold: '+fault,async()=>{
    const {provider,start,end,at,hold,successor,priorOrderStart,calls,connection,override}=manualContinuationFixture({scopePriorOrders:true});
    try{
      const started=start(true,5,mode);
      assert.equal((await provider.tick()).status,'forecast_recorded');
      const original=hold().manualRatingsPause;
      assert.ok(original);
      Object.assign(connection,{connected:false,generation:null,disconnectSequence:1,lastDisconnectReason:'capture_ack_timeout'});
      at(end-6500,0,'unpaired');
      const disconnected=provider.status();
      assert.deepEqual(disconnected.manualRatingsPause,original);
      assert.equal(disconnected.autoPauseOriginGeneration,undefined);
      if(mode==='manual')assert.equal(disconnected.manualPauseAwaitingPair,true);
      assert.equal((await provider.tick()).status,'not_started');
      if(fault==='stopped')provider.control({action:'stop',commandId:3});
      if(fault==='wrong worker')connection.instanceId='other';
      if(fault==='wrong incident')override.incidentId='other';
      if(fault==='hard disconnect')connection.hardDisconnectSequence++;
      if(fault==='no disconnect proof')connection.disconnectSequence=0;
      if(fault==='unknown disconnect')connection.lastDisconnectReason='unknown';
      Object.assign(connection,{connected:true,generation:fault==='replayed generation'?'same':'reconnected'});
      at(fault==='backward clock'?end-7500:end+1000,1,'missing');
      assert.equal(provider.status().autoPauseOriginGeneration,undefined);
      if(mode==='manual'&&fault==='none')assert.equal(provider.status().manualPauseAwaitingPair,true);
      at(end+268000,1,'reconnected');
      const bound=provider.status(),pause=bound.manualRatingsPause;
      assert.equal(bound.running,false);assert.equal(calls(),1);
      if(!['none','stale proof'].includes(fault)){
        assert.equal(pause,undefined);
        return;
      }
      assert.deepEqual(pause,{...original,observerGeneration:'reconnected'});
      const origin=mode+'PauseOriginGeneration';
      assert.equal(bound[origin],'same');
      assert.equal(bound.manualPauseAwaitingPair,undefined);
      const proof=fault==='stale proof'?original:pause;
      const resumed=provider.control({action:'continue_manual_ratings',commandId:4,...proof,...(mode==='auto'?{autoContinuation:true}:{}),
        successor:successor(),priorOrderStart:priorOrderStart(proof)});
      assert.equal(resumed.running,fault==='none');
      if(fault==='none'){
        assert.equal(resumed[origin],undefined);
        assert.deepEqual(resumed[mode+'EntryContinuation'],successor());
        assert.equal(resumed.analysisSession.deadline,started.analysisSession.deadline);
        assert.equal((await provider.tick()).status,'forecast_recorded');
        assert.equal(calls(),2);
      }
    }finally{provider.stop();}
  });

for(const mode of ['auto','manual'])for(const fault of ['none','stopped','hard disconnect','skipped window','different incident']){
  test(mode+' keeps the delayed post-buy successor idle until verified: '+fault,async()=>{
    const {provider,start,end,at,hold,connection,override,successor,priorOrderStart,calls}=manualContinuationFixture({scopePriorOrders:true});
    try{
      const started=start(true,5,mode);
      assert.equal((await provider.tick()).status,'forecast_recorded');
      const proof=hold().manualRatingsPause;
      assert.ok(proof);
      for(const delay of [1000,120000,268000]){
        at(end+delay,1,'missing');
        assert.deepEqual(provider.status().manualRatingsPause,proof);
        assert.equal((await provider.tick()).status,'not_started');
        assert.equal(calls(),1);
      }
      if(fault==='stopped')provider.control({action:'stop',commandId:3});
      if(fault==='hard disconnect')connection.hardDisconnectSequence++;
      if(fault==='different incident')override.incidentId='other';
      if(fault==='skipped window')at(end+900000,2);
      else at(end+275000,1);
      const result=provider.control({action:'continue_manual_ratings',commandId:4,...proof,...(mode==='auto'?{autoContinuation:true}:{}),
        successor:successor(),priorOrderStart:priorOrderStart(proof)});
      assert.equal(result.running,fault==='none');
      assert.equal(result.analysisSession.deadline,started.analysisSession.deadline);
      if(fault==='none'){
        assert.deepEqual(result[mode+'EntryContinuation'],successor());
        assert.equal(result.lastForecast,null);
        assert.equal((await provider.tick()).status,'forecast_recorded');
        assert.equal(calls(),2);
      }else assert.equal(calls(),1);
    }finally{provider.stop();}
  });
}

test('Auto provider continuation requires scoped order proof and retains its original countdown',async()=>{
  for(const fault of ['none','Manual mode request','missing proof','foreign proof','prior Stop']){
    const scopeCalls=[];
    const {provider,start,end,at,hold,successor,priorOrderStart,calls}=manualContinuationFixture({scopePriorOrders:true,onScope:value=>scopeCalls.push(value)});
    try{
      const original=start(true,5,'auto');
      assert.equal((await provider.tick()).status,'forecast_recorded');
      const pause=hold().manualRatingsPause;
      assert.ok(pause,fault);
      assert.equal(pause.autoContinuation,undefined);
      if(fault==='prior Stop')provider.control({action:'stop',commandId:3});
      at(end+1000,1);
      const next=successor(),proof=priorOrderStart(pause);
      if(fault==='foreign proof')proof.eventId='11111111-1111-4111-8111-111111111112';
      const resumed=provider.control({action:'continue_manual_ratings',...pause,commandId:4,successor:next,
        ...(fault==='Manual mode request'?{}:{autoContinuation:true}),...(fault==='missing proof'?{}:{priorOrderStart:proof})});
      assert.equal(scopeCalls.length,['none','foreign proof'].includes(fault)?1:0,fault);
      assert.equal(resumed.running,fault==='none',fault);
      assert.equal(resumed.purpose,null,fault);
      assert.equal(resumed.manualEntryContinuation,undefined,fault);
      if(fault==='none'){
        assert.deepEqual(resumed.autoEntryContinuation,next);
        assert.equal(resumed.safety.ready,true);assert.equal(resumed.safety.incidentId,null);
        assert.equal(resumed.analysisSession.anchorStart,original.analysisSession.anchorStart);
        assert.equal(resumed.analysisSession.deadline,original.analysisSession.deadline);
        assert.equal(resumed.analysisSession.limit,original.analysisSession.limit);
        assert.equal((await provider.tick()).status,'not_due');assert.equal(calls(),1);
      }else assert.equal(resumed.autoEntryContinuation,undefined,fault);
    }finally{provider.stop();}
  }
});

for(const fault of ['stop','disconnect','key','new session','changed generation','changed instance','changed incident',
  'mixed safety','persistence','past grace','backward time','different market','wrong receipt','wrong limit','ordinary','in-flight']){
  test('Manual execution hold denies continuation after '+fault,async()=>{
    const gate=pendingForecastIo();
    const {provider,start,end,at,hold,successor,calls,connection,override}=manualContinuationFixture(fault==='in-flight'?{appendForecast:()=>gate.promise}:{});
    let pending;
    try{
      start(fault!=='ordinary'&&fault!=='wrong limit',fault==='wrong limit'?0:5);
      if(fault==='in-flight'){pending=provider.tick();await flushForecastIo();}
      const proof=hold().manualRatingsPause;
      if(fault==='ordinary'||fault==='wrong limit'){assert.equal(proof,undefined);return;}
      assert.ok(proof);
      const body={action:'continue_manual_ratings',...proof,commandId:4};
      if(fault==='stop')provider.control({action:'stop',commandId:3});
      if(fault==='disconnect')provider.control({action:'disconnect',commandId:3});
      if(fault==='key')provider.configure({key:'replacement-test-key',commandId:3});
      if(fault==='new session')provider.control({action:'start',newSession:true,commandId:3});
      if(fault==='changed generation')connection.generation='replacement';
      if(fault==='changed instance')connection.instanceId='replacement';
      if(fault==='changed incident')override.incidentId='other';
      if(fault==='mixed safety')override.reasons=['execution_uncertain','archive_unavailable'];
      if(fault==='persistence')override.persistence='unavailable';
      if(fault==='wrong receipt')body.anchorStart=proof.windowStart+'x';
      const time=fault==='past grace'?end+900000:fault==='backward time'?end-10000:end+1000;
      at(time,fault==='different market'?2:1);
      const resumed=provider.control({...body,successor:successor()});
      assert.equal(resumed.running,false);assert.notEqual(resumed.purpose,'ratings_only');
      assert.equal(calls(),fault==='in-flight'?1:0);
      if(fault!=='wrong receipt'&&fault!=='in-flight')assert.equal(resumed.manualRatingsPause,undefined);
    }finally{gate.resolve();if(pending)await pending;provider.stop();}
  });
}

test('R2 actual safety provider and workflow preserve bounded and legacy rollover intent in both modes',async()=>{
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs'),Workflow=require('../extension/workflow-session.js');
  const boundary=Date.parse('2026-11-14T23:45:00Z'),worker='11111111-1111-4111-8111-111111111111';
  const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{assert.fail('live network is forbidden');};
  try{for(const mode of ['manual','auto'])for(const kind of ['next_first','crosses','user_stop','expired','old_later']){
    let now=boundary-60000,current,command=1,calls=0,arms=0,auto={state:'disarmed',recoveryPending:false};const commands=[],history=createHistory();
    function input(quarter,bad=false){
      const {observation,spot}=continuityMarket(now,quarter),at=observation.observedAt;
      const snapshot=PublicRecords.snapshot(observation,spot,false,'recording',now);
      if(bad){snapshot.liveUsable=false;snapshot.liveMissing=['event source freshness unverified'];}
      current={observation,spot};history.ingest({type:'observation',at,evidenceReceivedAt:at,observation});
      return {connection:{connected:true,generation:'same',instanceId:worker,disconnectSequence:0,hardDisconnectSequence:0},collectorStopped:false,snapshot};
    }
    const safety=createSafetySupervisor({now:()=>now});assert.equal(safety.observe(input(0)).ready,true);
    const provider=createProviderSession({now:()=>now,getContext:settings=>history.packet(current.observation,current.spot,now,settings),
      getSafety:()=>safety.status(),resumeSafety:id=>safety.resume(id),recoverSafetyData:proof=>safety.recoverData(proof),appendForecast:()=>{},
      schedule:()=>({unref(){}}),cancelSchedule:()=>{},fetchImpl:async()=>{calls++;const data=response();data.usage.cost=0;return new Response(JSON.stringify(data));}});
    provider.configure({key:'synthetic-offline-key',commandId:command++});
    const flow=Workflow.create({now:()=>now,delay:async ms=>{now+=ms;},ensureObservations:async()=>{},pauseActions:async()=>true,
      readProvider:async()=>provider.status(),configureProvider:async settings=>provider.updateSettings(settings),
      controlProvider:async body=>{commands.push(body.action);provider.control({...body,commandId:command++});if(body.action==='start')await provider.tick();return provider.status();},
      automatic:{status:()=>({...auto}),arm:async()=>{arms++;auto={state:'armed',recoveryPending:false};return auto;},disarm:reason=>{auto={state:'disarmed',reason,recoveryPending:false};},
        pauseRecovery:()=>{if(auto.state==='armed'||auto.recoveryPending)auto={state:'paused',recoveryPending:true,reason:'source_recovery_wait'};}}});
    const limit=kind==='expired'?1:5;
    try{
      assert.equal((await flow.start({mode,cycleLimit:limit,limits:{...Workflow.defaults,roundLimit:limit}})).state,'running');
      const deadline=flow.status().deadline;
      now=boundary-6000;safety.observe(input(0));provider.reconcileContext();await provider.tick();
      if(kind==='crosses'){now=boundary-1000;safety.observe(input(0,true));provider.reconcileContext();await flow.refresh();}
      now=boundary+20000;const waiting=safety.observe(input(kind==='old_later'?0:1,true));assert.equal(waiting.dataRecoveryEligible,true);
      provider.reconcileContext();await flow.refresh();
      if(kind==='user_stop')await flow.stop();
      const before=calls;
      now=boundary+(kind==='old_later'?901000:32000);safety.observe(input(kind==='old_later'?2:1));provider.reconcileContext();await flow.refresh();
      if(kind==='user_stop'||kind==='expired'){
        assert.equal((await provider.tick()).status,'not_started');assert.equal(calls,before);assert.equal(provider.status().running,false);
        await flow.refresh();assert.equal(flow.status().state,kind==='user_stop'?'stopped':'completed');
        assert.equal(flow.status().remainingCycles,kind==='expired'?0:4);assert.equal(flow.status().recoveryPending,false);
      }else{
        assert.equal(provider.status().running,true);assert.equal(provider.status().forecastRefreshPending,true);
        assert.equal(flow.status().recoveryPending,true);assert.equal(flow.check({action:'BUY'}),'workflow_not_running');
        assert.equal((await provider.tick()).status,'forecast_recorded');await flow.refresh();
        if(mode==='auto'){assert.equal(flow.status().state,'paused','independent Auto validation is still required');auto={state:'armed',recoveryPending:false};}
        await flow.refresh();assert.equal(flow.status().state,'running');assert.equal(flow.status().mode,mode);assert.equal(flow.status().remainingCycles,kind==='old_later'?3:4);
        assert.equal(flow.status().deadline,deadline);assert.deepEqual(commands,['start']);assert.equal(arms,mode==='auto'?1:0);assert.equal(calls,before+1);
      }
      assert.equal(commands.filter(action=>action==='start').length,1);assert.equal(arms,mode==='auto'?1:0,'public recovery never re-arms Auto');
    }finally{provider.stop();}
  }}finally{globalThis.fetch=originalFetch;}
});

test('a current running default permits research after model latency without declaring an account state',async()=>{
  const f=fixture(),records=[];let running=false,ack=null,s;
  const entry=()=>({roundKey:f.current().roundKey,state:ack?.state??'unknown',hold:ack?.hold??true,
    origin:ack?'user':'default',researchRunning:running,asOf:new Date(f.now()).toISOString()});
  s=createProviderSession({getContext:f.getContext,now:f.now,getEligibility:entry,appendForecast:r=>records.push(r),
    fetchImpl:async()=>{f.advance(1000);return new Response(JSON.stringify(response()));}});
  enable(s);running=true;assert.equal((await s.tick()).status,'forecast_recorded');
  assert.equal(records[0].forecast.recommendation.action,'BUY YES');assert.equal(s.status().recommendation.action,'BUY YES');
  assert.equal(entry().state,'unknown');assert.equal(entry().hold,true);
  ack={state:'unknown',hold:true};assert.equal(s.status().recommendation.action,'WAIT');
  s.control({action:'stop',commandId:3});running=false;s.control({action:'start',commandId:4});running=true;
  assert.equal(s.status().recommendation.action,'WAIT','Start must not erase the explicit research hold');
  s.stop();running=false;assert.equal(s.status().recommendation,null);
});

test('runtime state enforces safety and the original deadline without constructing model context',()=>{
  const f=fixture();let packets=0,safety={state:'healthy',ready:true,resumeAvailable:true};
  const s=createProviderSession({getContext:settings=>{packets++;return f.getContext(settings);},now:f.now,
    getSafety:()=>safety,appendForecast:()=>{},schedule:()=>({unref(){}}),cancelSchedule:()=>{}});
  s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:1});enable(s);
  assert.equal(s.status().analysisSession.phase,'active');packets=0;
  assert.deepEqual(s.runtimeState(),{state:'running',running:true});assert.equal(packets,0);
  safety={state:'paused',ready:false,resumeAvailable:false,reasons:['event_stale']};
  assert.deepEqual(s.runtimeState(),{state:'safety_paused',running:false});assert.equal(packets,0);
  safety={state:'healthy',ready:true,resumeAvailable:true};s.control({action:'start',commandId:3});packets=0;
  f.advance(11*60000);
  assert.deepEqual(s.runtimeState(),{state:'configured_stopped',running:false});assert.equal(packets,0);
  const full=s.status();assert.equal(full.state,'configured_stopped');assert.equal(full.running,false);
  assert.equal(full.analysisSession.phase,'completed');assert.equal(full.analysisSession.deadline,'2026-11-14T23:45:00.000Z');
});

test('explicit run billing snapshots read current-key usage without leaking private response fields',async()=>{
  const f=fixture();let metadataCalls=0,usage=1;
  const s=createProviderSession({getContext:f.getContext,now:f.now,appendForecast:()=>{},
    usageFetchImpl:async(url,options)=>{metadataCalls++;assert.equal(url,'https://openrouter.ai/api/v1/key');assert.equal(options.method,'GET');
      assert.equal(options.redirect,'error');assert.ok(options.signal);return new Response(JSON.stringify({data:{usage,label:'PRIVATE_CANARY',limit_remaining:500,organization_id:'PRIVATE_CANARY'}}));},
    fetchImpl:async()=>new Response(JSON.stringify(response()))});
  s.configure({key:'fake-test-key-only',commandId:1});assert.equal(s.canCaptureCostStart({action:'start',newSession:true,commandId:2}),true);
  assert.equal(s.canCaptureCostStart({action:'start',commandId:2}),false);
  await s.captureCostBoundary('start','2');s.control({action:'start',newSession:true,commandId:2});
  assert.equal(s.canCaptureCostStart({action:'start',newSession:true,commandId:2}),false);
  await s.tick();usage=1.001;s.control({action:'stop',commandId:3});await s.captureCostBoundary('end');
  const value=s.status().costStudy;assert.equal(metadataCalls,2);assert.equal(value.reconciled,true);assert.equal(value.requestDelta,1);
  assert.equal(value.keyUsageDeltaObserved,true);assert.equal(value.billingVerified,false);
  assert.doesNotMatch(JSON.stringify(value),/PRIVATE_CANARY|limit_remaining|organization_id|fake-test-key-only|Authorization/);
});

test('a replacement key invalidates the old run billing baseline before its late response',async()=>{
  const f=fixture();let release;
  const s=createProviderSession({getContext:f.getContext,now:f.now,appendForecast:()=>{},usageFetchImpl:()=>new Promise(r=>{release=r;})});
  s.configure({key:'fake-test-key-only',commandId:1});const pending=s.captureCostBoundary('start','2');await new Promise(setImmediate);
  s.configure({key:'different-fake-test-key',commandId:3});
  release(new Response(JSON.stringify({data:{usage:50}})));await pending;
  assert.equal(s.status().costStudy.state,'invalidated');assert.equal(s.status().costStudy.keyUsageDeltaDollars,null);
  assert.equal(s.status().running,false);
});

test('fractional strength evidence survives public recording without changing the rounded action gate',async()=>{
  const f=fixture(),records=[],data=response();
  data.answers.strength={type:'score',score:4.25,confidence:.35,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[String(i),i===4?.75:i===5?.25:0]))};
  const s=session(f,async()=>new Response(JSON.stringify(data)),records);enable(s);
  assert.equal((await s.tick()).status,'forecast_recorded');
  const expected={score:4.25,confidence:.35,probabilities:data.answers.strength.probabilities};
  assert.equal(s.status().lastForecast.strength,5);
  assert.equal(s.status().lastForecast.actionConfidence,.9,'action confidence is distinct from score confidence');
  assert.deepEqual(s.status().lastForecast.strengthEvidence,expected);
  assert.deepEqual(records[0].forecast.strengthEvidence,expected);
  const replay=PublicRecords.sanitize(JSON.parse(JSON.stringify(records[0])));
  assert.deepEqual(replay.forecast.strengthEvidence,expected);
  f.history.ingest(replay);
  assert.equal(JSON.stringify(f.getContext({}).roundHistory).includes('strengthEvidence'),false,'past score bins are not repeated in the decision packet');
  const legacy=structuredClone(replay);delete legacy.forecast.strengthEvidence;
  assert.equal('strengthEvidence' in PublicRecords.sanitize(legacy).forecast,false);
  const extra=structuredClone(replay);extra.forecast.strengthEvidence.privateKey='PRIVATE_CANARY';
  assert.doesNotMatch(JSON.stringify(PublicRecords.sanitize(extra)),/PRIVATE_CANARY|privateKey/);
  for(const mutate of [x=>x.score=10,x=>x.confidence=2,x=>x.probabilities[4]=.5,x=>x.score=7]){
    const bad=structuredClone(replay);mutate(bad.forecast.strengthEvidence);assert.throws(()=>PublicRecords.sanitize(bad));
  }
  assert.equal(s.status().recommendation.action,'WAIT');s.stop();
});

test('model planning expenses retain declared zero and unknown while flooring finite exit assumptions',async()=>{
  for(const declared of [0,.02,2,5,null]){
    const f=fixture();let request,calls=0;
    const s=session(f,async(_url,options)=>{calls++;request=JSON.parse(options.body);return new Response(JSON.stringify(response()));});
    s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,decisionCosts:{runningCostPerRoundCents:2,settlementFeeCents:declared}});
    enable(s);assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,1);
    const expected=declared===null?null:Math.max(2,declared),math=request.state.decisionMath;
    assert.equal(s.status().settings.decisionCosts.settlementFeeCents,declared);
    assert.equal(math.costs.settlementFeeCents.value,expected);
    assert.equal(math.costs.settlementFeeCents.status,declared===null?'unknown':'assumed');
    assert.equal(request.state.planningCostBasis.declaredSettlementFeeCents,declared);
    assert.equal(request.state.planningCostBasis.effectiveSettlementFeeCents,expected);
    assert.equal(request.state.planningCostBasis.actualFeeStatus,'unknown');
    assert.equal(s.simulationState().decisionCosts.settlementFeeCents,expected);
    assert.equal(s.simulationState().planningCostBasis.declaredSettlementFeeCents,declared);
    if(declared===null)assert.equal(math.sides.YES.entry.netAfterAllCostsCents,null);
    assert.ok(Buffer.byteLength(JSON.stringify(request.state))<=49152);s.stop();
  }
});

test('candidate facts use only their as-of math and the final state budget counts added evidence',async()=>{
  const f=fixture();let request,base;
  const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
  const s=createProviderSession({getContext:settings=>{base=freeze(f.getContext(settings));return base;},now:f.now,
    getEligibility:()=>({state:'none',hold:false}),appendForecast:()=>{},
    fetchImpl:async(_url,options)=>{request=JSON.parse(options.body);return new Response(JSON.stringify(response()));}});
  enable(s);assert.equal((await s.tick()).status,'forecast_recorded');
  const packet=request.state,facts=packet.candidateFacts,math=packet.decisionMath;
  assert.equal(packet.packetBudget.serializedBytes,Buffer.byteLength(JSON.stringify(packet)));
  assert.equal(facts.asOf,packet.asOf);assert.equal(facts.secondsToCutoff,math.round.secondsToCutoff);
  assert.equal(facts.contextRelation,math.round.relation);assert.equal(facts.coveredSeconds,math.movement.coverage.coveredSeconds);
  assert.equal(facts.movementStatus,math.movement.status);
  for(const side of ['YES','NO'])assert.deepEqual(facts.conditionalContextProxy[side],{
    quoteStatus:math.sides[side].quote.status,askCents:math.sides[side].quote.askCents,
    probabilityProxy:math.sides[side].probabilityProxy,netAfterTradingCostsCents:math.sides[side].entry.netAfterTradingCostsCents,
    jevExpenseCents:math.costs.runningCostPerRoundCents.value,netAfterAllCostsCents:math.sides[side].entry.netAfterAllCostsCents});
  assert.equal(facts.settlementProbability,'unverified');assert.equal(facts.fillProbability,'unknown');assert.equal(facts.profitabilityVerified,false);
  assert.doesNotMatch(JSON.stringify(facts),/strength|recommendation|probabilityYes|forecast|PRIVATE/);
  assert.equal(base.candidateFacts,undefined,'the history packet remains unchanged');
  const exact=structuredClone(packet);exact.padding='';exact.padding='x'.repeat(49152-Buffer.byteLength(JSON.stringify(exact)));
  assert.equal(Buffer.byteLength(JSON.stringify(exact)),49152);assert.doesNotThrow(()=>forecastRequest(exact));
  exact.padding+='x';assert.throws(()=>forecastRequest(exact),/invalid context/);s.stop();
});

test('near-limit raw context stays local while Jev receives current facts and aggregate math',async()=>{
  const f=fixture(),base=f.getContext({});let request,calls=0;
  base.priceHistory.lastMinuteSamples=Array.from({length:100},(_,i)=>({observedAt:new Date(BASE-100000+i*1000).toISOString(),priceUsd:63800,padding:'x'.repeat(200)}));
  base.priceHistory.lastMinuteSamples[0].padding+='x'.repeat(49000-Buffer.byteLength(JSON.stringify(base)));
  const original=structuredClone(base);assert.equal(Buffer.byteLength(JSON.stringify(base)),49000);
  const s=createProviderSession({getContext:()=>base,now:f.now,appendForecast:()=>{},fetchImpl:async(_url,options)=>{
    calls++;request=JSON.parse(options.body);return new Response(JSON.stringify(response()));}});
  enable(s);assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,1);
  const packet=request.state;assert.ok(Buffer.byteLength(JSON.stringify(packet))<=49152);
  assert.equal(packet.packetBudget.serializedBytes,Buffer.byteLength(JSON.stringify(packet)));
  assert.deepEqual(packet.current.observation,original.current.observation);
  assert.deepEqual(packet.current.quoteStatus,original.current.quoteStatus);
  assert.deepEqual(packet.decisionMath,original.decisionMath);
  assert.ok(packet.candidateFacts);assert.equal(packet.contextRetention,undefined);
  assert.equal(packet.priceHistory,undefined);assert.equal(packet.roundHistory,undefined);
  assert.deepEqual(base,original,'retention never mutates the history owner');s.stop();
});

test('an oversized mandatory context fails closed without a provider request',async()=>{
  const f=fixture(),base=f.getContext({});let calls=0;
  base.priceHistory.lastMinuteSamples=[];base.priceHistory.hourMinuteBars.values=[];base.priceHistory.fiveMinuteShortBars.values=[];
  base.padding='';base.padding='x'.repeat(49000-Buffer.byteLength(JSON.stringify(base)));
  const s=createProviderSession({getContext:()=>base,now:f.now,appendForecast:()=>{},fetchImpl:async()=>{calls++;throw Error('must not send');}});
  enable(s);assert.deepEqual(await s.tick(),{status:'context_unavailable',reason:'context_budget_exceeded'});
  assert.equal(s.status().state,'waiting_for_current_data');assert.equal(s.status().lastForecast,null);assert.equal(calls,0);s.stop();
});

async function liveManualGap({mode='manual',age=0,after=5000}={}){
  const history=createHistory(),connection={connected:true,generation:'same',instanceId:'worker'};
  let now=BASE,market=continuityMarket(now-age,0,true),cycle=1,calls=0,appends=0,accepted=0;
  const supervisor=require('../companion/safety-supervisor.cjs').createSafetySupervisor({now:()=>now});
  const gates={request:true,publish:true};
  const provider=createProviderSession({requireLive:true,now:()=>now,
    getContext:settings=>history.packet(market.observation,market.spot,now,settings),
    getSafety:()=>supervisor.observe({connection,executionUncertain:gates.incident===true,
      snapshot:PublicRecords.snapshot(market.observation,market.spot,false,'recording',now)}),
    requestReady:p=>gates.request&&p.current.liveUsable&&p.current.observation.acquisition.cycleId===cycle,
    ratingsPublishReady:p=>gates.publish&&p.current.liveUsable,
    appendForecast:()=>{appends++;},onAcceptedForecast:()=>{accepted++;},
    fetchImpl:async()=>{calls++;return new Response(JSON.stringify(response()));}});
  provider.configure({key:'synthetic-offline-key',commandId:1});
  provider.updateSettings({...provider.status().settings,roundLimit:5,intervalSeconds:30});
  provider.control({action:'start',newSession:true,commandId:2,[mode+'Continuation']:true});
  assert.equal((await provider.tick()).status,'forecast_recorded');
  const original=structuredClone(provider.status().lastForecast);
  function gap(offset){
    now=BASE+offset;
    market.observation.observedAt=market.spot.observedAt=new Date(now).toISOString();
    provider.reconcileContext();
    const blocked=provider.status();
    assert.equal(blocked.safety.acquisitionGrace,true);
    assert.deepEqual(blocked.safety.reasons.sort(),['capture_unpaired','quotes_stale','source_unverified']);
    assert.equal(blocked.lastForecast,null);assert.equal(blocked.estimate,null);assert.equal(blocked.recommendation,null);
    assert.equal(blocked.estimateValidity.forecastCurrent,false);assert.equal(provider.simulationState().forecast,null);
    assert.deepEqual(blocked.lastSuccessfulForecast,original);
  }
  function pair(offset,change){
    now=BASE+offset;market=continuityMarket(now,0,true);
    market.observation.acquisition.cycleId=++cycle;
    change?.(market.observation);
  }
  gap(after);
  return {provider,original,gap,pair,connection,gates,counts:()=>[calls,appends,accepted]};
}

test('live Manual acquisition grace restores only the same unexpired forecast on a fresh verified pair',async()=>{
  const {provider,original,gap,pair,gates,counts}=await liveManualGap();
  try{
    assert.equal((await provider.tick()).status,'waiting_for_current_data');
    pair(6000);assert.equal(provider.status().lastForecast,null);
    gates.request=false;assert.equal((await provider.tick()).status,'waiting_for_current_data');
    assert.equal(provider.status().lastForecast,null);
    gates.request=true;gates.publish=false;assert.equal((await provider.tick()).status,'not_due');
    assert.equal(provider.status().state,'waiting_for_current_data');assert.equal(provider.status().lastForecast,null);
    gates.publish=true;pair(7000);assert.equal((await provider.tick()).status,'not_due');
    assert.deepEqual(provider.status().lastForecast,original);assert.equal(provider.status().estimateValidity.forecastCurrent,true);
    gap(12000);pair(13000);assert.equal((await provider.tick()).status,'not_due');
    assert.deepEqual(provider.simulationState().forecast,original);
    pair(29999);assert.equal((await provider.tick()).status,'not_due');
    assert.deepEqual(provider.status().lastForecast,original);assert.deepEqual(counts(),[1,1,1]);
    pair(30000);assert.equal(provider.status().estimateValidity.forecastCurrent,false);
    assert.equal((await provider.tick()).status,'forecast_recorded');assert.deepEqual(counts(),[2,2,2]);
  }finally{provider.stop();}
});

test('live Manual acquisition grace discards interrupted, unverified, expired and non-Manual results',async t=>{
  const cases=[
    ['Stop',{},f=>f.provider.stop()],
    ['new command',{},f=>f.provider.control({action:'start',commandId:3})],
    ['incident',{},f=>{f.gates.incident=true;f.provider.reconcileContext();f.gates.incident=false;}],
    ['generation',{},f=>{f.connection.generation='new';f.provider.reconcileContext();f.connection.generation='same';}],
    ['observer',{},f=>{f.connection.instanceId='new';f.provider.reconcileContext();f.connection.instanceId='worker';}],
    ['changed contract',{},null,o=>{
      o.exchangeContractId='33333333-3333-4333-8333-333333333333';
      for(const p of o.pairs)p.quoteEvidence.instrumentId=o.exchangeContractId;
    }],
    ['changed exchange event',{},null,o=>{for(const p of o.pairs)p.quoteEvidence.eventId='33333333-3333-4333-8333-333333333333';}],
    ['changed symbol seen only at status',{},f=>{
      f.pair(5500,o=>{for(const p of o.pairs)p.quoteEvidence.symbol='KXBTC15M-OTHER';});
      assert.equal(f.provider.status().lastForecast,null);
    }],
    ['missing exchange evidence',{},null,o=>{for(const p of o.pairs)delete p.quoteEvidence;}],
    ['replayed acquisition',{},null,o=>{o.acquisition.cycleId=1;}],
    ['expired original input',{age:2000,after:27000}],
    ['grace deadline',{recovery:10000}],
    ['Auto',{mode:'auto'}]
  ];
  for(const [name,options,interrupt,change] of cases)await t.test(name,async()=>{
    const f=await liveManualGap(options),recovery=options.recovery??(options.after??5000)+1000;
    try{
      interrupt?.(f);f.pair(recovery,change);await f.provider.tick();
      assert.equal(f.provider.status().lastForecast,null);
      f.pair(recovery+500);await f.provider.tick();
      assert.equal(f.provider.status().lastForecast,null);assert.equal(f.provider.status().recommendation,null);
      assert.deepEqual(f.counts(),[1,1,1]);
    }finally{f.provider.stop();}
  });
});

test('acquisition recovery clears the forecast, makes no paid calls, resumes fresh and respects Stop',async()=>{
  const f=fixture();let calls=0,safety={state:'healthy',ready:true,resumeAvailable:true};
  const s=createProviderSession({getContext:f.getContext,now:f.now,getSafety:()=>safety,appendForecast:()=>{},
    fetchImpl:async()=>{calls++;return new Response(JSON.stringify(response()));}});
  enable(s);await s.tick();assert.equal(calls,1);assert.ok(s.status().lastForecast);
  safety={state:'syncing',ready:false,acquisitionGrace:true,reasons:['quotes_stale']};
  s.reconcileContext();assert.equal(s.status().running,true);assert.equal(s.status().lastForecast,null);
  assert.equal((await s.tick()).status,'waiting_for_current_data');assert.equal(calls,1);
  f.advance(15000);f.spot('$63,800.00');f.quoteTime();safety={state:'healthy',ready:true};
  assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,2);
  safety={state:'syncing',ready:false,acquisitionGrace:true,reasons:['quotes_stale']};s.reconcileContext();s.stop();
  safety={state:'healthy',ready:true};assert.equal((await s.tick()).status,'not_started');assert.equal(calls,2);
});

test('successful display history is immutable while current forecasts clear across recovery and session boundaries',async()=>{
  const f=fixture();let calls=0,blocked=false,safety={state:'healthy',ready:true,resumeAvailable:true};
  const s=createProviderSession({getContext:settings=>{if(blocked)throw Error('context budget exceeded');return f.getContext(settings);},
    now:f.now,getSafety:()=>safety,appendForecast:()=>{},fetchImpl:async()=>{calls++;return new Response(JSON.stringify(response()));}});
  s.updateSettings({intervalSeconds:30,screenshotEnabled:false,missingScanThreshold:2});enable(s);
  try{
    assert.equal((await s.tick()).status,'forecast_recorded');
    const original=structuredClone(s.status().lastForecast);
    assert.deepEqual(s.status().lastSuccessfulForecast,original);
    const exposed=s.status().lastSuccessfulForecast;
    exposed.inputAsOf='mutated';exposed.inputObservation.pairs[0].ask=1;
    assert.deepEqual(s.status().lastSuccessfulForecast,original,'returned history cannot mutate the accepted snapshot');

    safety={state:'syncing',ready:false,acquisitionGrace:true,reasons:['quotes_stale']};s.reconcileContext();
    assert.equal(s.status().lastForecast,null);
    assert.deepEqual(s.status().lastSuccessfulForecast,original);
    f.advance(1000);f.spot('$63,800.00');f.quoteTime();safety={state:'healthy',ready:true,resumeAvailable:true};
    assert.equal((await s.tick()).status,'not_due');
    assert.equal(s.status().estimateValidity.forecastCurrent,false);
    assert.equal(s.status().estimate,null);assert.equal(s.status().recommendation,null);
    assert.deepEqual(s.status().lastSuccessfulForecast,original);assert.equal(calls,1);

    blocked=true;assert.equal((await s.tick()).status,'context_unavailable');blocked=false;
    assert.equal((await s.tick()).status,'not_due');
    assert.equal(s.status().lastForecast,null);assert.deepEqual(s.status().lastSuccessfulForecast,original);
    f.advance(30000);f.spot('$63,810.00');f.quoteTime();
    assert.equal((await s.tick()).status,'forecast_recorded');
    const next=s.status().lastSuccessfulForecast;
    assert.equal(next.inputAsOf,'2026-11-14T23:34:31.000Z');
    assert.notEqual(next.expiresAt,original.expiresAt);assert.equal(calls,2);

    f.advance(30001);f.spot('$63,810.00');f.quoteTime();
    assert.equal(s.status().estimateValidity.expired,true);
    assert.deepEqual(s.status().lastSuccessfulForecast,next,'fresh sources do not renew historical expiry');
    s.control({action:'stop',commandId:3});
    assert.equal((await s.tick()).status,'not_started');assert.equal(s.status().estimateValidity.forecastCurrent,false);
    assert.deepEqual(s.status().lastSuccessfulForecast,next);
    s.control({action:'start',newSession:true,commandId:4});
    assert.equal(s.status().lastForecast,null);assert.equal(s.status().recommendation,null);
    assert.equal(s.status().estimateValidity.forecastCurrent,false);
    assert.deepEqual(s.status().lastSuccessfulForecast,next);
    s.control({action:'disconnect',commandId:5});
    s.configure({key:'replacement-offline-test-key',commandId:6});
    assert.equal(s.status().running,false);assert.equal(s.status().lastForecast,null);
    assert.deepEqual(s.status().lastSuccessfulForecast,next);assert.equal(calls,2);
  }finally{s.stop();}
});

test('transport recovery uses the original RAM worker intent and never sends its identity to Jev',async()=>{
  const f=fixture(),instanceId='11111111-1111-4111-8111-111111111111';let calls=0,proof;
  let safety={state:'healthy',ready:true,resumeAvailable:true,observerInstanceId:instanceId,observerGeneration:'first'};
  const s=createProviderSession({getContext:f.getContext,now:f.now,getSafety:()=>safety,appendForecast:()=>{},
    recoverSafetyData:value=>{proof=value;safety={...safety,state:'healthy',ready:true};return true;},
    fetchImpl:async(_url,options)=>{calls++;assert.doesNotMatch(options.body,/11111111-1111|observerInstanceId/);return new Response(JSON.stringify(response()));}});
  enable(s);await s.tick();safety={...safety,state:'paused',ready:false,resumeAvailable:false,dataRecoveryEligible:true,observerGeneration:null};
  s.reconcileContext();assert.equal(s.status().analysisResumePending,true);assert.equal(s.status().lastForecast,null);
  assert.equal((await s.tick()).status,'not_started');assert.equal(calls,1);
  f.advance(1000);f.spot('$63,800.00');f.quoteTime();
  safety={...safety,resumeAvailable:true,observerGeneration:'second'};
  assert.equal(s.status().running,true);assert.equal(proof.instanceId,instanceId);assert.equal(proof.generation,'first');
  assert.equal((await s.tick()).status,'not_due');assert.equal(calls,1);assert.equal(s.status().lastForecast,null);
  f.advance(14000);f.spot('$63,800.00');f.quoteTime();
  assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,2);s.stop();
});

test('key configuration never starts requests or exposes key; explicit start records an uncalibrated forecast',async()=>{
  const f=fixture(), records=[];let calls=0;
  const s=session(f,async(url,options)=>{calls++;assert.equal(url,'https://openrouter.ai/api/alpha/decisions');
    const body=JSON.parse(options.body);assert.equal(body.questions.settlement_yes.type,'noul');
    assert.equal(body.state.schemaVersion,'btc-context/v1');assert.doesNotMatch(options.body,/fake-test-key-only|logDestination/);
    return new Response(JSON.stringify(response()));},records);
  assert.equal(s.configure({key:'fake-test-key-only',commandId:1}).running,false);
  assert.equal((await s.tick()).status,'not_started');assert.equal(calls,0);
  s.control({action:'start',commandId:2});
  assert.equal((await s.tick()).status,'forecast_recorded');
  assert.equal(records[0].forecast.probabilityYes,.806);
  assert.equal(s.status().recommendation.limitCents,73);
  assert.doesNotMatch(JSON.stringify(records)+JSON.stringify(s.status()),/fake-test-key-only|Authorization/);
  s.control({action:'disconnect',commandId:3});assert.equal(s.status().configured,false);
});

test('Stop cancels publication of a late provider response without a backlog',async()=>{
  const f=fixture(),records=[];let resolve;
  const s=session(f,()=>new Promise(done=>{resolve=done;}),records);enable(s);
  const pending=s.tick();assert.equal((await s.tick()).status,'busy');
  s.control({action:'stop',commandId:3});
  resolve(new Response(JSON.stringify(response())));
  assert.equal((await pending).status,'discarded');assert.equal(records.length,0);
  assert.equal(s.status().recommendation,null);assert.equal(s.status().running,false);
});

test('original input expiry is immutable while live prices can change',async()=>{
  const f=fixture();f.spot('$63,800.00',BASE-20000);
  const s=session(f,async()=>new Response(JSON.stringify(response())));enable(s);await s.tick();
  const expiry=s.status().lastForecast.expiresAt;
  assert.equal(expiry,'2026-11-14T23:34:10.000Z');
  f.advance(5000);f.spot('$63,800.00');
  assert.equal(s.status().recommendation.action,'WAIT');assert.equal(s.status().estimateValidity.forecastCurrent,true);
  assert.equal(s.status().estimateValidity.expired,false);
  assert.equal(s.status().lastForecast.expiresAt,expiry);f.quoteTime();
  assert.equal(s.status().recommendation.limitCents,73);assert.equal(s.status().lastForecast.expiresAt,expiry);
  f.spot('$63,700.00');assert.equal(s.status().estimateValidity.forecastCurrent,true);
  assert.equal(s.status().estimateValidity.inputsMatch,false);
  assert.equal(s.status().lastForecast.expiresAt,expiry);
  f.spot('$63,800.00');f.advance(6000);f.spot('$63,800.00');f.quoteTime();
  assert.equal(s.status().recommendation,null);
});

test('changed spot while a request is in flight retains a bounded as-of forecast',async()=>{
  const f=fixture();let resolve;const records=[];
  const s=session(f,()=>new Promise(done=>{resolve=done;}),records);enable(s);
  const pending=s.tick();f.spot('$63,600.00');resolve(new Response(JSON.stringify(response())));
  assert.equal((await pending).status,'forecast_recorded');assert.equal(records.length,1);
  assert.equal(records[0].forecast.inputObservation.spotContext.price,'$63,800.00');
  assert.equal(s.status().estimateValidity.inputsMatch,false);
});

test('eligibility and actual two-sided scenario edges constrain Jev independently',()=>{
  const packet=fixture().getContext({});const result=parseForecast(response());
  assert.equal(recommendation(result,packet,{state:'filled',hold:false}).action,'WAIT');
  assert.equal(recommendation(result,packet,{state:'none',hold:true}).action,'WAIT');
  assert.equal(recommendation(result,packet).action,'WAIT');
  packet.current.observation.pairs=[{side:'YES',ask:50},{side:'NO',ask:5}];
  packet.current.liveQuoteStatus=PublicRecords.quoteStatuses(packet.current.observation,BASE,5000);
  assert.equal(recommendation({...result,choice:'NO'},packet,{state:'none',hold:false}).action,'WAIT');
  packet.current.observation.pairs=[{side:'NO',ask:5}];
  packet.current.liveQuoteStatus=PublicRecords.quoteStatuses(packet.current.observation,BASE,5000);
  const partial=recommendation({...result,choice:'NO'},packet,{state:'none',hold:false});
  assert.equal(partial.action,'BUY NO');assert.match(partial.comparison,/partial/);
});

test('invalid Score probabilities, confidence and negative token counts are rejected',()=>{
  for(const mutate of [r=>r.answers.strength.confidence=-1,r=>r.answers.strength.probabilities[0]=2,r=>r.usage.input_tokens=-1]){
    const data=response();mutate(data);assert.throws(()=>parseForecast(data));
  }
});

test('fractional zero-based Score boundaries preserve the existing one-based display conversion',()=>{
  for(const [score,expected]of [[0,1],[4.49,5],[4.5,6],[9,10]]){
    const data=response(),low=Math.floor(score),high=Math.ceil(score);
    data.answers.strength.score=score;
    data.answers.strength.probabilities=Object.fromEntries(Array.from({length:10},(_,i)=>[String(i),
      low===high?(i===low?1:0):i===low?high-score:i===high?score-low:0]));
    const value=parseForecast(data);assert.equal(value.strength,expected);assert.equal(value.strengthEvidence.score,score);
    assert.deepEqual(value.strengthEvidence.probabilities,data.answers.strength.probabilities);
  }
});
test('safety failure aborts an in-flight request, discards late output and requires explicit acknowledgement to resume',async()=>{
  const f=fixture(),records=[];let finish,signal;
  let safety={state:'healthy',ready:true,resumeAvailable:true,reasons:[]};
  const s=createProviderSession({getContext:f.getContext,now:f.now,getSafety:()=>safety,
    resumeSafety:id=>{if(id!=='test-incident')return false;safety={state:'healthy',ready:true,resumeAvailable:true,reasons:[]};return true;},
    getEligibility:()=>({state:'none',hold:false}),appendForecast:r=>records.push(r),
    fetchImpl:(_url,options)=>{signal=options.signal;return new Promise(resolve=>finish=resolve);}});
  // The initial healthy start has no latch to acknowledge.
  safety=null;s.configure({key:'fake-safety-test',commandId:1});s.control({action:'start',commandId:2});
  const pending=s.tick();assert.equal(signal.aborted,false);
  safety={state:'paused',ready:false,resumeAvailable:false,reasons:['quotes_stale'],incidentId:'test-incident'};
  s.reconcileContext();assert.equal(signal.aborted,true);assert.equal(s.status().running,false);assert.equal(s.status().lastForecast,null);
  finish(new Response(JSON.stringify(response())));assert.equal((await pending).status,'discarded');assert.equal(records.length,0);
  safety.resumeAvailable=true;assert.equal(s.control({action:'start',commandId:3}).running,false);
  assert.equal(s.control({action:'start',commandId:4,acknowledgedIncidentId:'test-incident'}).running,true);
});

test('reconciliation without an image or grant skips context work while safety and the existing session deadline still apply',()=>{
  for(const screenshotEnabled of [false,true]){
    const f=fixture();let contextCalls=0,safetyCalls=0,deadlineCallback=null,networkCalls=0;
    let safety={state:'healthy',ready:true,resumeAvailable:true};
    const s=createProviderSession({getContext:settings=>{contextCalls++;return f.getContext(settings);},now:f.now,
      getSafety:()=>{safetyCalls++;return safety;},appendForecast:()=>assert.fail('unexpected forecast'),
      fetchImpl:()=>{networkCalls++;throw Error('unexpected network');},
      schedule:callback=>{deadlineCallback=callback;return {unref(){}};},cancelSchedule:()=>{deadlineCallback=null;}});
    s.updateSettings({intervalSeconds:5,screenshotEnabled,missingScanThreshold:10,roundLimit:1});enable(s);
    const active=s.status();assert.equal(active.analysisSession.phase,'active');assert.equal(active.screenshot.captureToken,null);
    contextCalls=0;safetyCalls=0;
    s.reconcileContext();s.reconcileContext();
    assert.equal(contextCalls,0);assert.equal(safetyCalls,2);assert.equal(s.isRunning(),true);
    safety={state:'paused',ready:false,resumeAvailable:false,reasons:['quotes_stale'],incidentId:'synthetic-incident'};
    s.reconcileContext();assert.equal(s.isRunning(),false);assert.equal(contextCalls,0);assert.equal(safetyCalls,3);
    f.advance(Date.parse(active.analysisSession.deadline)-f.now());assert.equal(typeof deadlineCallback,'function');deadlineCallback();
    assert.equal(contextCalls,0);s.reconcileContext();assert.equal(contextCalls,0);assert.equal(safetyCalls,4);
    const completed=s.status();assert.equal(completed.analysisSession.phase,'completed');assert.equal(completed.running,false);
    assert.equal(completed.analysisSession.anchorStart,active.analysisSession.anchorStart);
    assert.equal(completed.analysisSession.deadline,active.analysisSession.deadline);assert.equal(networkCalls,0);
  }
});

test('a pending capture grant still reads context and is invalidated when that context becomes unavailable',()=>{
  const f=fixture();let contextCalls=0,unavailable=false;
  const s=createProviderSession({getContext:settings=>{
    contextCalls++;if(unavailable)throw Error('synthetic context unavailable');
    const packet=f.getContext(settings);packet.incompleteScans.thresholdReached=true;return packet;
  },now:f.now,appendForecast:()=>assert.fail('unexpected forecast'),fetchImpl:()=>assert.fail('unexpected network')});
  enable(s);const ready=s.updateSettings({intervalSeconds:5,screenshotEnabled:true,missingScanThreshold:2});
  assert.match(ready.screenshot.captureToken,/^[a-f0-9]{64}$/);
  contextCalls=0;s.reconcileContext();assert.equal(contextCalls,1);
  unavailable=true;contextCalls=0;s.reconcileContext();assert.equal(contextCalls,1);
  contextCalls=0;s.reconcileContext();assert.equal(contextCalls,0);
  const status=s.status();assert.equal(status.screenshot.captureToken,null);assert.equal(status.screenshot.available,false);
});
module.exports={fixture,response};
test('cost assumptions reach actual provider packet and status; explicit zero differs from unknown',async()=>{
  const f=fixture();let request;
  const s=session(f,async(_url,options)=>{request=JSON.parse(options.body);return new Response(JSON.stringify(response()));});
  assert.deepEqual(s.status().settings.decisionCosts,{runningCostPerRoundCents:null,settlementFeeCents:null});
  s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,
    decisionCosts:{runningCostPerRoundCents:1.25,settlementFeeCents:0}});
  enable(s);assert.equal((await s.tick()).status,'forecast_recorded');
  assert.deepEqual(request.state.decisionMath.costs.runningCostPerRoundCents,{status:'assumed',value:1.25});
  assert.deepEqual(request.state.decisionMath.costs.settlementFeeCents,{status:'assumed',value:2});
  assert.equal(request.state.planningCostBasis.declaredSettlementFeeCents,0);
  assert.equal(s.status().settings.decisionCosts.settlementFeeCents,0);
  assert.equal(request.state.decisionMath.skippedWindowProjection.netAfterAllCostsCents,-12.5);
  assert.equal(s.status().lastForecast.modelAction,'YES');assert.equal(s.status().lastForecast.actionConfidence,.9);
  assert.equal(s.status().decisionMath.roundKey,f.current().roundKey);
  const snapshot=s.status();snapshot.settings.decisionCosts.runningCostPerRoundCents=999;
  assert.equal(s.status().settings.decisionCosts.runningCostPerRoundCents,1.25);
  for(const invalid of [-1,Infinity,1000001,'0'])assert.throws(()=>s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,
    decisionCosts:{runningCostPerRoundCents:invalid,settlementFeeCents:null}}));
});
test('changing costs invalidates prior forecasts and a pending response without starting a request',async()=>{
  const f=fixture();let resolve,calls=0;
  const s=session(f,async()=>{calls++;return calls===1?new Response(JSON.stringify(response())):new Promise(done=>{resolve=done;});});
  enable(s);await s.tick();assert.ok(s.status().lastForecast);
  s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,
    decisionCosts:{runningCostPerRoundCents:0,settlementFeeCents:null}});
  assert.equal(s.status().lastForecast,null);assert.equal(calls,1);assert.equal(s.status().running,true);
  assert.equal((await s.tick()).status,'not_due');f.advance(15000);f.quoteTime();f.spot('$63,800.00');
  const pending=s.tick();assert.equal(calls,2);
  s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,
    decisionCosts:{runningCostPerRoundCents:null,settlementFeeCents:null}});
  resolve(new Response(JSON.stringify(response())));assert.equal((await pending).status,'discarded');
  assert.equal(s.status().lastForecast,null);assert.equal(calls,2);
});

// J1: every provider is a synthetic double; no credential or state store is opened.
const freshFailureInput=f=>{f.spot('$63,800.00');f.quoteTime();};
function failureSettings(s,roundLimit=0){s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit});}
test('rejected authentication, access, payment and request responses hold until explicit Start without replacing the key',async()=>{
  for(const [http,code]of [[400,'provider_request_rejected'],[401,'provider_authentication_required'],[402,'provider_payment_required'],[403,'provider_access_denied'],[404,'provider_request_rejected'],[422,'provider_request_rejected']]){
    const f=fixture();let calls=0,healthy=false;const s=session(f,async()=>{calls++;return healthy?new Response(JSON.stringify(response())):new Response('sensitive raw provider failure',{status:http});});
    try{
      failureSettings(s,2);enable(s);const original=s.status().analysisSession;
      const first=await s.tick();assert.equal(first.code,code);assert.equal(first.status,'provider_blocked');
      for(let i=0;i<3;i++){f.advance(15000);freshFailureInput(f);await s.tick();}
      const blocked=s.status();assert.equal(calls,1);assert.equal(blocked.running,true);assert.equal(blocked.configured,true);
      assert.deepEqual(blocked.lastError,{code,firstAt:new Date(BASE).toISOString(),at:new Date(BASE).toISOString(),consecutiveFailures:1,recovery:'manual',retryAt:null});
      assert.equal(blocked.lastForecast,null);assert.equal(blocked.retryAt,null);assert.equal(blocked.analysisSession.deadline,original.deadline);
      assert.doesNotMatch(JSON.stringify(blocked),/sensitive raw|fake-test-key-only/);
      healthy=true;s.control({action:'start',commandId:3});assert.equal((await s.tick()).status,'forecast_recorded');
      assert.equal(calls,2);assert.equal(s.status().lastError,null);assert.equal(s.status().analysisSession.anchorStart,original.anchorStart);
      assert.equal(s.status().analysisSession.deadline,original.deadline);
    }finally{s.stop();}
  }
});
test('transient episode backoff enters cooldown then probes automatically in the same Unlimited intent',async()=>{
  const f=fixture(BASE-240000);let calls=0,healthy=false;
  const s=session(f,async()=>{calls++;return healthy?new Response(JSON.stringify(response())):new Response('',{status:429});});
  try{
    enable(s);const original=s.status().analysisSession;
    for(const [index,delay]of [30000,60000,120000,240000,300000].entries()){
      const issued=f.now();assert.equal((await s.tick()).code,'provider_rate_limited');
      const failure=s.status().lastError;assert.equal(failure.consecutiveFailures,index+1);assert.equal(Date.parse(failure.retryAt)-issued,delay);
      assert.equal(failure.recovery,index===4?'cooldown':'retry');assert.equal(s.status().state,'provider_backoff');
      f.advance(delay-1);freshFailureInput(f);await s.tick();assert.equal(calls,index+1);
      f.advance(1);freshFailureInput(f);
    }
    healthy=true;assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,6);
    assert.equal(s.status().lastError,null);assert.equal(s.status().analysisSession.anchorStart,original.anchorStart);assert.equal(s.status().analysisSession.deadline,null);
  }finally{s.stop();}
});
test('Retry-After seconds and HTTP dates are honored without shortening longer waits or renewing countdown',async()=>{
  for(const header of ['180',new Date(BASE+180000).toUTCString(),'nonsense']){
    const f=fixture();let calls=0;
    const s=session(f,async()=>{calls++;return new Response('',{status:503,headers:{'Retry-After':header}});});
    try{failureSettings(s,1);enable(s);const deadline=s.status().analysisSession.deadline;await s.tick();
      const delay=header==='nonsense'?30000:180000;assert.equal(Date.parse(s.status().retryAt),BASE+delay);
      f.advance(delay-1);freshFailureInput(f);await s.tick();assert.equal(calls,1);
      f.advance(1);freshFailureInput(f);await s.tick();assert.equal(calls,2);assert.equal(s.status().analysisSession.deadline,deadline);
    }finally{s.stop();}
  }
  const f=fixture();let calls=0;const s=session(f,async()=>{calls++;return new Response('',{status:429,headers:{'Retry-After':'999999'}});});
  try{failureSettings(s,1);enable(s);const deadline=s.status().analysisSession.deadline;await s.tick();
    assert.equal(Date.parse(s.status().retryAt),BASE+999999000);f.advance(Date.parse(deadline)-f.now());freshFailureInput(f);
    assert.equal((await s.tick()).status,'not_started');assert.equal(calls,1);assert.equal(s.status().running,false);assert.equal(s.status().retryAt,null);
    assert.equal(s.status().analysisSession.deadline,deadline);
  }finally{s.stop();}
});
test('network, server, malformed JSON and semantic failures expose only safe transient codes and retain known billing',async()=>{
  const cases=[['provider_network_unavailable',()=>{throw Error('private provider text');},0],
    ['provider_server_unavailable',()=>new Response('',{status:500}),0],
    ['provider_response_invalid',()=>new Response('{private invalid json'),0],
    ['provider_response_invalid',()=>new Response(JSON.stringify({usage:{cost:.007},answers:{private:'do not log'}})),.007],
    ['provider_rate_limited',()=>new Response(JSON.stringify({error:{code:429,message:'private provider text'},usage:{cost:.003}})),.003],
    ['provider_authentication_required',()=>new Response(JSON.stringify({error:{code:401,message:'private provider text'}})),0]];
  for(const [code,result,cost]of cases){const f=fixture(),events=[];let calls=0;
    const s=createProviderSession({getContext:f.getContext,now:f.now,appendForecast:()=>assert.fail('invalid response cannot append'),onUsage:kind=>events.push(kind),fetchImpl:async()=>{calls++;return result();}});
    try{enable(s);assert.equal((await s.tick()).code,code);assert.equal(s.status().lastError.code,code);assert.equal(s.status().reportedCost,cost);
      assert.deepEqual(events,['request',cost?'complete':'unknown']);assert.equal(s.status().lastForecast,null);
      f.advance(15000);freshFailureInput(f);await s.tick();assert.equal(calls,1);assert.doesNotMatch(JSON.stringify(s.status()),/private provider text|do not log/);
    }finally{s.stop();}
  }
});
test('archive append failure preserves paid cost and prior display history but holds new requests until explicit retry',async()=>{
  const f=fixture();let rejectAppend=false,calls=0;
  const s=createProviderSession({getContext:f.getContext,now:f.now,appendForecast:()=>{if(rejectAppend)throw Error('private archive path');},fetchImpl:async()=>{calls++;return new Response(JSON.stringify(response()));}});
  try{enable(s);assert.equal((await s.tick()).status,'forecast_recorded');const history=s.status().lastSuccessfulForecast;
    rejectAppend=true;f.advance(15000);freshFailureInput(f);assert.equal((await s.tick()).code,'archive_append_failed');
    assert.equal(s.status().reportedCost,.002);assert.equal(s.status().lastForecast,null);assert.deepEqual(s.status().lastSuccessfulForecast,history);
    for(let i=0;i<3;i++){f.advance(15000);freshFailureInput(f);await s.tick();}assert.equal(calls,2);
    rejectAppend=false;s.control({action:'start',commandId:3});assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,3);assert.equal(s.status().lastError,null);
  }finally{s.stop();}
});
test('late 401, 429 and append rejection after Stop or key change cannot mutate newer intent or failure state',async()=>{
  for(const kind of ['401','429','append'])for(const transition of ['stop','key']){
    const f=fixture(),events=[];let finish,enteredAppend,appendReady=new Promise(resolve=>enteredAppend=resolve),calls=0;
    const s=createProviderSession({getContext:f.getContext,now:f.now,onUsage:kind=>events.push(kind),
      fetchImpl:async()=>{calls++;return kind==='append'?new Response(JSON.stringify(response())):new Promise(resolve=>finish=()=>resolve(new Response('',{status:Number(kind)})));},
      appendForecast:()=>{enteredAppend();return new Promise((_resolve,reject)=>finish=()=>reject(Error('private archive failure')));}});
    try{enable(s);const old=s.tick();if(kind==='append')await appendReady;
      if(transition==='key'){s.configure({key:'other-synthetic-key',commandId:3});s.control({action:'start',commandId:4});}else s.control({action:'stop',commandId:3});
      const before=s.status();finish();assert.equal((await old).status,'discarded');const after=s.status();
      assert.equal(after.lastError,null);assert.equal(after.retryAt,null);assert.equal(after.running,transition==='key');assert.equal(after.state,transition==='key'?'running':'configured_stopped');
      assert.equal(typeof before.analysisResumePending,'boolean');assert.equal(after.analysisResumePending,before.analysisResumePending);assert.equal(calls,1);
      assert.deepEqual(events,['request',kind==='append'?'complete':'unknown']);assert.equal(after.reportedCost,kind==='append'?.001:0);
    }finally{s.stop();}
  }
});
test('backoff cannot bypass fresh input checks and Stop cancels its future probe',async()=>{
  const f=fixture();let calls=0;const s=session(f,async()=>{calls++;return new Response('',{status:429});});
  try{enable(s);await s.tick();f.advance(30000);assert.equal((await s.tick()).status,'waiting_for_current_data');assert.equal(calls,1);
    freshFailureInput(f);assert.equal((await s.tick()).code,'provider_rate_limited');assert.equal(calls,2);
    s.control({action:'stop',commandId:3});f.advance(120000);freshFailureInput(f);assert.equal((await s.tick()).status,'not_started');
    assert.equal(calls,2);assert.equal(s.status().lastError,null);assert.equal(s.status().analysisResumePending,false);
  }finally{s.stop();}
});

test('server Retry-After survives Start, Stop-Start, identical-key save and genuine key replacement',async()=>{
  for(const transition of ['none','start','stop_start','same_key','new_key']){
    const f=fixture();let calls=0;const s=session(f,async()=>{calls++;return calls===1
      ?new Response('',{status:429,headers:{'Retry-After':'600'}}):new Response(JSON.stringify(response()));});
    try{failureSettings(s,2);enable(s);const original=s.status().analysisSession;await s.tick();const until=s.status().retryAt;
      assert.equal(Date.parse(until),BASE+600000);f.advance(15000);freshFailureInput(f);
      if(transition==='start')s.control({action:'start',commandId:3});
      if(transition==='stop_start'){s.control({action:'stop',commandId:3});assert.equal(s.status().lastError,null);s.control({action:'start',commandId:4});}
      if(transition==='same_key'||transition==='new_key'){
        s.configure({key:transition==='same_key'?'fake-test-key-only':'different-synthetic-key',commandId:3});
        assert.equal(s.status().running,false);s.control({action:'start',commandId:4});
      }
      assert.equal((await s.tick()).status,'provider_backoff');assert.equal(calls,1,transition);assert.equal(s.status().retryAt,until);
      assert.equal(s.status().lastError.code,'provider_rate_limited');assert.equal(s.status().analysisSession.anchorStart,original.anchorStart);
      assert.equal(s.status().analysisSession.deadline,original.deadline);assert.doesNotMatch(JSON.stringify(s.status()),/fake-test-key-only|different-synthetic-key/);
      f.advance(584999);freshFailureInput(f);await s.tick();assert.equal(calls,1,`${transition} remains blocked one millisecond before the floor`);
      f.advance(1);freshFailureInput(f);assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,2);
      assert.equal(s.status().retryAt,null);assert.equal(s.status().lastError,null);
    }finally{s.stop();}
  }
});
test('Stop never schedules a floor probe and manual authentication retry ignores an irrelevant Retry-After header',async()=>{
  for(const action of ['stop','authentication']){
    const f=fixture();let calls=0;const s=session(f,async()=>{calls++;return calls===1
      ?new Response('',{status:action==='stop'?429:401,headers:{'Retry-After':'600'}}):new Response(JSON.stringify(response()));});
    try{enable(s);await s.tick();
      if(action==='stop'){
        s.control({action:'stop',commandId:3});f.advance(600000);freshFailureInput(f);
        assert.equal((await s.tick()).status,'not_started');assert.equal(calls,1);assert.equal(s.status().running,false);
      }else{
        f.advance(15000);freshFailureInput(f);s.control({action:'start',commandId:3});assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,2);
      }
    }finally{s.stop();}
  }
});
test('a late old-generation Retry-After cannot inhibit a newer explicitly started key session',async()=>{
  for(const transition of ['stop_start','new_key']){
    const f=fixture();let finish,calls=0;const s=session(f,async()=>{calls++;return calls===1?new Promise(resolve=>finish=()=>resolve(new Response('',{status:429,headers:{'Retry-After':'600'}})))
      :new Response(JSON.stringify(response()));});
    try{enable(s);const old=s.tick();
      if(transition==='new_key')s.configure({key:'new-synthetic-key-only',commandId:3});else s.control({action:'stop',commandId:3});
      s.control({action:'start',commandId:4});finish();assert.equal((await old).status,'discarded');assert.equal(s.status().lastError,null);
      f.advance(15000);freshFailureInput(f);assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(calls,2);assert.equal(s.status().retryAt,null);
    }finally{s.stop();}
  }
});


function ratingsEntryFixture(limit=5,{mutateSnapshot=s=>s,withExchangeIdentity=true,promotion={},manualRatingsCountdown=false,delayedCycles=1,restoreSupervisor=false,target=false,reconnect=false}={}){
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs'),history=createHistory();
  let now=Date.parse('2026-11-14T23:44:59Z'),market=continuityMarket(now,0,withExchangeIdentity),held=true,calls=0,scopes=0;
  const original={roundKey:market.observation.roundKey,...market.observation.window},connection={connected:true,instanceId:'worker',generation:'same',disconnectSequence:0,hardDisconnectSequence:0};
  let persisted=require('../companion/incident-store.cjs').emptyState();
  const store={supported:true,load:()=>structuredClone(persisted),save:value=>{persisted=structuredClone(value);}};
  const createSupervisor=()=>createSafetySupervisor({now:()=>now,store});
  let supervisor=createSupervisor();
  const safety=()=>supervisor.observe({connection:{...connection},collectorStopped:false,executionUncertain:held,executionIssueRound:held?original.roundKey:undefined,
    snapshot:mutateSnapshot(PublicRecords.snapshot(market.observation,market.spot,false,'recording',now))});
  safety();
  if(restoreSupervisor)supervisor=createSupervisor();
  now+=2000+(delayedCycles-1)*900000;market=continuityMarket(now,delayedCycles,withExchangeIdentity);
  if(target)useTargetMarket(market);
  const heldSafety=safety();
  if(target)assert.equal(heldSafety.ratingsOnlyReady,true,JSON.stringify(heldSafety.reasons));
  const records=[],provider=createProviderSession({now:()=>now,getSafety:safety,getObserverConnection:()=>reconnect?connection:null,getContext:s=>{
      if(promotion.contextUnavailable)throw Error('synthetic context unavailable');
      return history.packet(market.observation,market.spot,now,s);
    },ratingsPublishReady:packet=>promotion.publishReady!==false&&(!reconnect||connection.connected&&packet.current.observation?.acquisition?.generation===connection.generation),
    scopePriorOrderStart:(proof,reportRefusal)=>{
      scopes++;
      if(promotion.scopeRefusal){reportRefusal?.(promotion.scopeRefusal);return false;}
      if(promotion.confirmationFailed)return true;
      if(!supervisor.scopePriorOrderStart(proof,market.observation,true,reportRefusal))return false;held=false;return true;
    },
    getEligibility:()=>({state:'none',hold:false}),appendForecast:r=>records.push(r),fetchImpl:async()=>{
      calls++;if(promotion.fetchWait)await promotion.fetchWait;return new Response(JSON.stringify(response()));
    }});
  provider.configure({key:'synthetic-offline-key',commandId:1});provider.updateSettings({...provider.status().settings,roundLimit:limit,intervalSeconds:30});
  const started=provider.control({action:'start',newSession:true,purpose:'ratings_only',ratingsIncidentId:heldSafety.incidentId,observerGeneration:'same',commandId:2,
    ...(manualRatingsCountdown?{manualRatingsCountdown:true}:{})});
  assert.equal(started.purpose,'ratings_only');assert.equal(started.running,true);
  const body=mode=>{const status=provider.status(),o=market.observation,e=o.pairs[0].quoteEvidence;
    return {action:'promote_ratings_entry',mode,commandId:3,anchorStart:status.analysisSession.anchorStart,deadline:status.analysisSession.deadline,limit,
      incidentId:heldSafety.incidentId,observerGeneration:'same',observerInstanceId:'worker',priorOrderStart:{incidentId:heldSafety.incidentId,
        observerGeneration:'same',roundKey:o.roundKey,contractFingerprint:PublicRecords.contractFingerprint(o),eventId:e.eventId,instrumentId:e.instrumentId,symbol:e.symbol,priorOrderMarkets:[original]}};};
  return {provider,body,records,connection,original,incidents:()=>supervisor.incidents(),scopes:()=>scopes,calls:()=>calls,
    advance(ms,quarter=1){now+=ms;market=continuityMarket(now,quarter,withExchangeIdentity);},
    at(time,quarter,missing=false,generation='same'){now=time;market=continuityMarket(now,quarter,withExchangeIdentity);if(missing)market.observation=null;else market.observation.acquisition.generation=generation;},
    hold(){held=true;provider.reconcileContext();return provider.status();}};
}

function manualCheck(f){
  const request=f.body('manual'),proof=request.priorOrderStart;
  proof.currentEntryAudit={schema:'manual-current-entry-audit/v1',roundKey:proof.roundKey,contractFingerprint:proof.contractFingerprint,
    coverageStartedAt:Date.parse(f.original.start),validatedAt:Date.parse(request.anchorStart)+1000};
  return {...request,action:'recheck_manual_entry'};
}

test('explicit Manual Buy recheck holds the same countdown and requires a new forecast',async()=>{
  const f=ratingsEntryFixture(3,{manualRatingsCountdown:true,target:true});
  const before=f.provider.status().analysisSession;
  assert.equal((await f.provider.tick()).status,'forecast_recorded');
  const request=manualCheck(f),status=f.provider.control(request);
  assert.equal(status.promotionRefusal,undefined);
  assert.equal(status.purpose,null);
  assert.equal(status.safety.ready,true);
  assert.equal(status.forecastRefreshPending,true);
  assert.equal(status.lastForecast,null);
  assert.deepEqual(status.analysisSession,before);
  assert.equal(f.scopes(),1);
  assert.equal((await f.provider.tick()).status,'not_due');
  assert.equal(f.calls(),1);
  assert.equal(f.provider.control(request).promotionRefusal,'promotion_superseded');
  assert.equal(f.provider.control({...request,commandId:4}).promotionRefusal,'promotion_inactive');
  assert.equal(f.scopes(),1);
  f.provider.control({action:'stop',commandId:5});
  assert.equal(f.provider.control({...request,commandId:6}).running,false);
});

test('explicit Manual Buy recheck rejects substituted sessions, actions and incomplete proofs',()=>{
  for(const [name,change] of Object.entries({
    auto:b=>b.mode='auto', implicit:b=>b.action='promote_ratings_entry', stale:b=>b.priorOrderStart.currentEntryAudit.validatedAt-=5000,
    autoProof:b=>b.priorOrderStart.currentEntryAudit.schema='auto-current-entry-audit/v1',
    missing:b=>delete b.priorOrderStart.currentEntryAudit, ordinary:b=>b.priorOrderStart.currentEntryAudit.schema='current-entry-audit/v1',
    deadline:b=>b.deadline=null, generation:b=>b.observerGeneration='other', incident:b=>b.incidentId='other',
    extra:b=>b.intent='start', instrument:b=>b.priorOrderStart.instrumentId='other'
  })){
    const f=ratingsEntryFixture(3,{manualRatingsCountdown:true,target:true});
    const request=manualCheck(f);change(request);
    const status=f.provider.control(request);
    assert.ok(status.promotionRefusal,name);assert.equal(f.scopes(),0,name);
    assert.equal(status.purpose,'ratings_only',name);assert.equal(status.running,true,name);
    assert.equal(f.calls(),0,name);
  }
  for(const direct of [true,false]){
    const f=ratingsEntryFixture(3,{manualRatingsCountdown:direct,target:true});
    const request=manualCheck(f);
    request.priorOrderStart.currentEntryAudit.coverageStartedAt++;
    request.priorOrderStart.priorOrderMarkets=[];
    const status=f.provider.control(request);
    assert.equal(status.promotionRefusal,direct?'promotion_scope_history':'promotion_inactive');
    assert.equal(status.purpose,'ratings_only');assert.equal(f.scopes(),direct?1:0);
  }
});

test('P0 Manual mid-window recheck requires a matched prior attempt with timely coverage',()=>{
  for(const scenario of ['covered','late','missing']){
    const f=ratingsEntryFixture(3,{manualRatingsCountdown:true,target:true});
    try{
      const request=manualCheck(f),proof=request.priorOrderStart,session=f.provider.status().analysisSession;
      proof.currentEntryAudit.coverageStartedAt=scenario==='late'?Date.parse(f.incidents()[0].firstSeenAt)+1:Date.parse(f.original.start)+60000;
      if(scenario==='missing')proof.priorOrderMarkets=[];
      const result=f.provider.control(request);
      assert.deepEqual(result.analysisSession,session);
      assert.equal(result.purpose,scenario==='covered'?null:'ratings_only');
      assert.equal(result.promotionRefusal,scenario==='covered'?undefined:'promotion_scope_history');
      assert.equal(result.forecastRefreshPending,scenario==='covered');
      assert.equal(f.calls(),0);
    }finally{f.provider.stop();}
  }
});

test('P0 Auto target proof cannot promote a generic or Manual ratings session',()=>{
  for(const direct of [true,false]){
    const f=ratingsEntryFixture(3,{manualRatingsCountdown:direct,target:true});
    try{
      const body=manualCheck(f);
      body.mode='auto';
      body.priorOrderStart.currentEntryAudit.schema='auto-current-entry-audit/v1';
      if(!direct)body.action='promote_ratings_entry';
      const result=f.provider.control(body);
      assert.equal(result.promotionRefusal,'promotion_proof_mismatch');
      assert.equal(result.purpose,'ratings_only');
      assert.equal(f.scopes(),0);
      assert.equal(f.calls(),0);
    }finally{f.provider.stop();}
  }
});

test('ENTRY promotion preserves the original countdown and cadence and restores later-order continuation for both modes',async()=>{
  for(const mode of ['manual','auto']){
    const f=ratingsEntryFixture(),before=f.provider.status();assert.equal((await f.provider.tick()).status,'forecast_recorded');
    const body=f.body(mode),promoted=f.provider.control(body);
    assert.equal(promoted.running,true);assert.equal(promoted.purpose,null);assert.equal(promoted.safety.ready,true);
    assert.equal(promoted.lastForecast,null);assert.equal(promoted.forecastRefreshPending,true);
    assert.deepEqual(promoted.analysisSession,before.analysisSession);assert.equal(f.scopes(),1);assert.equal(f.calls(),1);
    assert.equal((await f.provider.tick()).status,'not_due');assert.equal(f.calls(),1);
    assert.equal(f.provider.control({...body,commandId:4}).purpose,null);assert.equal(f.scopes(),1);
    f.advance(30000);assert.equal((await f.provider.tick()).status,'forecast_recorded');assert.equal(f.calls(),2);
    const ordinary=f.provider.status();assert.equal(ordinary.forecastRefreshPending,false);assert.equal(ordinary.estimateValidity.forecastCurrent,true);
    const held=f.hold();assert.equal(held.running,false);assert.ok(held.manualRatingsPause,'promoted '+mode+' retains existing next-quarter continuation');
    assert.equal(held.manualRatingsPause.anchorStart,before.analysisSession.anchorStart);assert.equal(held.manualRatingsPause.deadline,before.analysisSession.deadline);
    f.provider.stop();
  }
});

test('Manual and Auto preserve Countdown 3 while history for an explicitly older execution is delayed',async()=>{
  for(const mode of ['manual','auto'])for(const delay of [2,3]){
    const f=ratingsEntryFixture(3,{delayedCycles:delay,restoreSupervisor:true});
    try{
      const before=f.provider.status(),oldIncident=f.incidents()[0];
      assert.equal(oldIncident.executionRoundKey,f.original.roundKey);
      assert.equal(Date.parse(before.analysisSession.anchorStart)-Date.parse(f.original.start),delay*900000);
      assert.equal((await f.provider.tick()).status,'forecast_recorded');
      const body=f.body(mode),proof=body.priorOrderStart;
      proof.priorOrderMarkets=[];
      if(delay===3){
        const unrelated=continuityMarket(Date.parse(f.original.start)+2*900000+1000,2,true).observation;
        proof.priorOrderMarkets.push({roundKey:unrelated.roundKey,...unrelated.window});
      }
      const held=f.provider.control(body);
      assert.equal(held.purpose,'ratings_only');
      assert.equal(held.safety.incidentId,oldIncident.id);
      const capturedAt=Date.parse(before.safety.ratingsOnlyMarket.capturedAt);
      const audit={schema:'current-entry-audit/v1',roundKey:proof.roundKey,contractFingerprint:proof.contractFingerprint,
        coverageStartedAt:Date.parse(f.original.start),validatedAt:capturedAt};
      const promote=(commandId,currentEntryAudit)=>f.provider.control({...body,commandId,priorOrderStart:{...proof,currentEntryAudit}});
      for(const [n,invalid] of [{...audit,roundKey:f.original.roundKey},{...audit,validatedAt:capturedAt-5000}].entries()){
        const rejected=promote(4+n,invalid);
        assert.equal(rejected.purpose,'ratings_only');
        assert.equal(rejected.safety.incidentId,oldIncident.id);
        assert.deepEqual(rejected.analysisSession,before.analysisSession);
      }
      const ordinary=promote(6,audit);
      assert.equal(ordinary.promotionRefusal,undefined);
      assert.equal(ordinary.purpose,null);
      assert.equal(ordinary.running,true);
      assert.equal(ordinary.safety.ready,true);
      assert.deepEqual(ordinary.analysisSession,before.analysisSession);
      const retained=f.incidents().find(i=>i.id===oldIncident.id);
      assert.equal(retained.executionRoundKey,oldIncident.executionRoundKey);
      assert.deepEqual(retained.window,oldIncident.window);
      assert.ok(retained.resolvedAt);
      assert.equal((await f.provider.tick()).status,'not_due');
      f.advance(30000,delay);
      assert.equal((await f.provider.tick()).status,'forecast_recorded');
      assert.equal(f.provider.status().lastForecast.roundKey,proof.roundKey);
    }finally{f.provider.stop();}
  }
});

test('PROMOTION refusal codes are response-only and preserve guard and scope effects',()=>{
  for(const [fault,expected,scopeCalls] of [
    ['superseded','promotion_superseded',0],['inactive','promotion_inactive',0],
    ['session','promotion_session_mismatch',0],['market','promotion_market_unverified',0],
    ['context','promotion_context_unavailable',0],['proof','promotion_proof_mismatch',0],
    ['confirmation','promotion_confirmation_failed',1],
    ...['promotion_scope_refused','promotion_scope_incident','promotion_scope_capture','promotion_scope_market',
      'promotion_scope_history','promotion_scope_persistence'].map(code=>[code,code,1]),
    ['PRIVATE_CANARY','promotion_scope_refused',1]
  ]){
    const promotion={},f=ratingsEntryFixture(5,{promotion}),body=f.body('manual');
    try{
      if(fault==='superseded')body.commandId=2;
      if(fault==='inactive'){f.provider.control({action:'stop',commandId:4});body.commandId=5;}
      if(fault==='session')body.anchorStart='2026-11-14T23:30:00.000Z';
      if(fault==='market')promotion.publishReady=false;
      if(fault==='context')promotion.contextUnavailable=true;
      if(fault==='proof')body.priorOrderStart.roundKey=f.original.roundKey;
      if(fault==='confirmation')promotion.confirmationFailed=true;
      if(fault.startsWith('promotion_scope_')||fault==='PRIVATE_CANARY')promotion.scopeRefusal=fault;
      const before=f.provider.status(),result=f.provider.control(body),{promotionRefusal,...state}=result;
      assert.equal(promotionRefusal,expected,fault);
      assert.deepEqual(state,before,fault);
      assert.equal(f.scopes(),scopeCalls,fault);assert.equal(f.calls(),0,fault);
      assert.equal(Object.hasOwn(f.provider.status(),'promotionRefusal'),false,fault);
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE_CANARY/,fault);
    }finally{f.provider.stop();}
  }
});

test('PROMOTION busy refusal does not scope or cancel the existing request and success has no refusal',async()=>{
  let release;const promotion={fetchWait:new Promise(resolve=>{release=resolve;})},f=ratingsEntryFixture(5,{promotion});
  const body=f.body('auto'),pending=f.provider.tick();
  try{
    for(let turn=0;turn<100&&!f.calls();turn++)await new Promise(setImmediate);
    assert.equal(f.calls(),1,'the ratings request reached the mocked provider');
    const result=f.provider.control(body);
    assert.equal(result.promotionRefusal,'promotion_busy');assert.equal(result.requestInFlight,true);
    assert.equal(result.running,true);assert.equal(result.purpose,'ratings_only');assert.equal(f.scopes(),0);
  }finally{release();}
  try{
    assert.equal((await pending).status,'forecast_recorded');
    const promoted=f.provider.control({...body,commandId:4});
    assert.equal(promoted.purpose,null);assert.equal(promoted.running,true);assert.equal(f.scopes(),1);
    assert.equal(Object.hasOwn(promoted,'promotionRefusal'),false);
    assert.equal(Object.hasOwn(f.provider.status(),'promotionRefusal'),false);
  }finally{f.provider.stop();}
});

test('ENTRY promotion rejects session identity, limits, current proof, unknown shape and earlier Stop without scope writes',()=>{
  for(const fault of ['anchor','deadline','limit','incident','generation','instance','mode','extra','old-market','Stop','expired','clock-reversed']){
    const f=ratingsEntryFixture(),body=f.body('auto');
    if(fault==='anchor')body.anchorStart='2026-11-14T23:30:00.000Z';
    if(fault==='deadline')body.deadline='2026-11-15T01:15:00.000Z';
    if(fault==='limit')body.limit=6;
    if(fault==='incident')body.incidentId='foreign';
    if(fault==='generation')body.observerGeneration='foreign';
    if(fault==='instance')body.observerInstanceId='foreign';
    if(fault==='mode')body.mode='unknown';
    if(fault==='extra')body.authority=true;
    if(fault==='old-market')body.priorOrderStart.roundKey=f.original.roundKey;
    if(fault==='Stop')f.provider.control({action:'stop',commandId:4});
    if(fault==='expired')f.advance(5*900000);
    if(fault==='clock-reversed')f.advance(-1000);
    const result=f.provider.control(body);assert.equal(result.running&&result.purpose===null,false,fault+' cannot become ordinary');
    assert.equal(f.scopes(),0,fault);assert.equal(f.calls(),0,fault);
    if(['Stop','expired'].includes(fault))assert.equal(result.running,false,fault);
    f.provider.stop();
  }
});


test('DEC09 ratings wait retains the original session through a transient expired-market snapshot',async()=>{
  const end=Date.parse('2026-11-15T00:00:00Z');
  for(const variant of ['replay','last-millisecond','at-expiry','early-gap','foreign-worker','foreign-generation','hard-fault',
    'changed-instrument','unknown-original-instrument','Stop','countdown-expired','nonadjacent']){
    let dropPair=false;
    const f=ratingsEntryFixture(variant==='countdown-expired'?1:10,{withExchangeIdentity:variant!=='unknown-original-instrument',
      mutateSnapshot:s=>dropPair?{...s,acquisition:null,liveUsable:false,
        ...(variant==='changed-instrument'?{exchangeContractId:'33333333-3333-4333-8333-333333333333'}:{})}:s});
    try{
      f.at(end-(variant==='early-gap'?5001:500),1);
      const original=f.provider.status();assert.equal(original.running,true,variant);
      f.at(end+36114,2,true);
      const waiting=f.provider.status();
      if(variant==='early-gap'||variant==='countdown-expired')assert.equal(waiting.running,false,variant);
      else assert.deepEqual([waiting.running,waiting.purpose,waiting.state],[true,'ratings_only','waiting_for_current_data'],variant);
      if(variant==='Stop')f.provider.control({action:'stop',commandId:3});
      if(variant==='foreign-worker')f.connection.instanceId='replacement-worker';
      if(variant==='foreign-generation')f.connection.generation='replacement-generation';
      if(variant==='hard-fault')f.connection.hardDisconnectSequence=1;
      f.at(end+42588,1);dropPair=true;
      const transition=f.provider.status();
      const retained=['replay','last-millisecond','at-expiry','nonadjacent'].includes(variant);
      assert.equal(transition.running,retained,variant);
      if(retained){
        assert.deepEqual([transition.purpose,transition.state,transition.safety.ratingsOnlyReady,transition.lastForecast],
          ['ratings_only','waiting_for_current_data',false,null],variant);
        assert.equal(transition.safety.ratingsOnlyMarket?.boundary,true,variant);
        assert.equal(transition.safety.ratingsOnlyMarket?.capturedAt,null,variant);
        await f.provider.tick();
      }
      dropPair=false;f.at(end+49000,2,true);f.provider.status();
      f.at(end+(variant==='last-millisecond'?119999:variant==='at-expiry'?120000:55199),variant==='nonadjacent'?3:2);
      const after=f.provider.status(),resumed=['replay','last-millisecond'].includes(variant);
      assert.equal(after.running,resumed,variant);
      if(resumed){
        assert.equal(after.purpose,'ratings_only',variant);
        assert.equal(after.safety.ratingsOnlyReady,true,variant);
        assert.equal(after.analysisSession.anchorStart,original.analysisSession.anchorStart,variant);
        assert.equal(after.analysisSession.deadline,original.analysisSession.deadline,variant);
        assert.equal(after.analysisSession.limit,10,variant);assert.equal(after.analysisSession.elapsedWindows,2,variant);
      }
      assert.deepEqual([f.calls(),f.records.length,f.scopes()],[0,0,0],variant);
      if(resumed){assert.equal((await f.provider.tick()).status,'forecast_recorded',variant);assert.equal(f.calls(),1,variant);}
    }finally{f.provider.stop();}
  }
});

for(const kind of ['direct','without Manual intent'])test('SIMPLE ratings reconnect '+kind+' holds or revokes the current analysis',async()=>{
  const f=ratingsEntryFixture(3,{manualRatingsCountdown:kind==='direct',reconnect:true});
  try{
    const start=f.provider.status(),mark=Date.parse(start.analysisSession.anchorStart),now=mark+62000;
    f.at(now-100,1);
    assert.equal((await f.provider.tick()).status,'forecast_recorded');
    assert.equal(f.provider.status().estimateValidity.forecastCurrent,true);
    f.at(now,1,true);
    Object.assign(f.connection,{connected:false,generation:null,lastDisconnectedAt:new Date(now).toISOString(),
      lastDisconnectReason:'capture_ack_timeout',disconnectSequence:1});
    const paused=f.provider.status();
    if(kind!=='direct'){
      assert.equal(paused.running,false);
      assert.equal(paused.manualRatingsReconnectPending,undefined);
      return;
    }
    assert.equal(paused.running,true);
    assert.equal(paused.purpose,'ratings_only');
    assert.equal(paused.manualRatingsReconnectPending,true);
    assert.equal(paused.state,'waiting_for_current_data');
    assert.equal(paused.lastForecast,null);
    assert.deepEqual(paused.analysisSession,start.analysisSession);
    assert.equal((await f.provider.tick()).status,'waiting_for_current_data');
    assert.equal(f.calls(),1);
    Object.assign(f.connection,{connected:true,generation:'next'});
    f.at(now+105000,1,false,'same');
    assert.equal(f.provider.status().manualRatingsReconnectPending,true);
    assert.equal((await f.provider.tick()).status,'waiting_for_current_data');
    assert.equal(f.calls(),1);
    f.at(now+106000,1,false,'next');
    const rebound=f.provider.status();
    assert.equal(rebound.manualRatingsReconnectFromGeneration,'same');
    assert.equal(rebound.manualRatingsReconnectPending,undefined);
    assert.equal(rebound.safety.observerGeneration,'next');
    assert.equal(rebound.safety.incidentId,start.safety.incidentId);
    assert.deepEqual(rebound.analysisSession,start.analysisSession);
    assert.equal((await f.provider.tick()).status,'forecast_recorded');
    assert.equal(f.calls(),2);
    assert.equal(f.provider.status().recommendation,null);
    assert.equal(f.provider.status().manualRatingsReconnectFromGeneration,'same');
    assert.equal(f.scopes(),0);
  }finally{f.provider.stop();}
});

for(const scenario of ['adjacent','skipped','late','old generation','unverified sequence','unverified hard sequence','hard disconnect','unverified time','foreign worker','Stop','deadline','clock reversal'])test('SIMPLE ratings reconnect '+scenario,async()=>{
  const f=ratingsEntryFixture(scenario==='deadline'?1:3,{manualRatingsCountdown:true,reconnect:true});
  try{
    const initial=f.provider.status(),start=Date.parse(initial.analysisSession.anchorStart),end=start+900000;
    const lost=scenario==='skipped'?end+895000:end-3000;
    f.at(lost-1000,1);
    if(scenario!=='skipped')assert.equal((await f.provider.tick()).status,'forecast_recorded');
    const before=f.calls();
    Object.assign(f.connection,{connected:false,generation:null,lastDisconnectedAt:new Date(lost).toISOString(),
      lastDisconnectReason:'capture_ack_timeout',disconnectSequence:1});
    if(scenario==='unverified sequence')delete f.connection.disconnectSequence;
    if(scenario==='unverified hard sequence')delete f.connection.hardDisconnectSequence;
    if(scenario==='unverified time')delete f.connection.lastDisconnectedAt;
    if(scenario==='hard disconnect')f.connection.hardDisconnectSequence=1;
    if(scenario==='foreign worker')f.connection.instanceId='other-worker';
    const disconnected=['unverified sequence','unverified hard sequence','unverified time','hard disconnect','foreign worker','skipped'].includes(scenario);
    f.at(lost,1,true);
    const waiting=f.provider.status();
    assert.equal(waiting.running,!disconnected);
    assert.equal(waiting.manualRatingsReconnectPending,disconnected?undefined:true);
    if(scenario==='Stop')assert.equal(f.provider.control({action:'stop',commandId:3}).running,false);
    Object.assign(f.connection,{connected:true,generation:scenario==='old generation'?'same':'new-generation'});
    const at=scenario==='skipped'?end+901000:scenario==='late'?lost+120000:scenario==='clock reversal'?lost-1:end+1000;
    f.at(at,scenario==='skipped'?3:scenario==='clock reversal'?1:2,false,f.connection.generation);
    const result=f.provider.status();
    const accepted=scenario==='adjacent';
    assert.equal(result.running,accepted);
    assert.equal(result.manualRatingsReconnectFromGeneration,accepted?'same':undefined);
    assert.equal(result.manualRatingsReconnectPending,undefined);
    assert.equal(result.analysisSession.deadline,initial.analysisSession.deadline);
    assert.equal((await f.provider.tick()).status,accepted?'not_due':'not_started');
    assert.equal(f.calls(),before);
    if(accepted){
      f.at(lost-1000+30000,2,false,'new-generation');
      assert.equal((await f.provider.tick()).status,'forecast_recorded');
      assert.equal(f.provider.status().purpose,'ratings_only');
    }
  }finally{f.provider.stop();}
});

test('SIMPLE ratings reconnect drops an in-flight response from the old generation',async()=>{
  const gate=pendingForecastIo(),promotion={fetchWait:gate.promise};
  const f=ratingsEntryFixture(3,{manualRatingsCountdown:true,reconnect:true,promotion});
  const start=Date.parse(f.provider.status().analysisSession.anchorStart),lost=start+10000;
  const pending=f.provider.tick();
  try{
    assert.equal(f.calls(),1);
    Object.assign(f.connection,{connected:false,generation:null,lastDisconnectedAt:new Date(lost).toISOString(),
      lastDisconnectReason:'capture_ack_timeout',disconnectSequence:1});
    f.at(lost,1,true);
    assert.equal(f.provider.status().manualRatingsReconnectPending,true);
    assert.equal((await pending).status,'discarded');
    Object.assign(f.connection,{connected:true,generation:'next'});
    f.at(lost+5000,1,false,'next');
    assert.equal(f.provider.status().manualRatingsReconnectFromGeneration,'same');
    gate.resolve();await flushForecastIo();
    assert.equal(f.provider.status().lastForecast,null);
    assert.equal(f.records.length,0);
    assert.equal(f.calls(),1);
    assert.equal((await f.provider.tick()).status,'not_due');
  }finally{gate.resolve();await pending;f.provider.stop();}
});

test('DEC25 Manual ratings countdown waits through missing quotes on the same clock',async()=>{
  const end=Date.parse('2026-11-15T00:00:00Z');
  for(const fault of ['none','late','observer','stop','clock','recovered','promotion','identity']){
    const f=ratingsEntryFixture(3,{manualRatingsCountdown:true}),initial=f.provider.status().analysisSession;
    try{
      f.at(end-104000,1);
      assert.equal((await f.provider.tick()).status,'forecast_recorded');
      for(const t of [end-100000,end-92000,end-1000,end+1000]){
        f.at(t,t>=end?2:1,true);
        const s=f.provider.status();
        assert.equal(s.state,'waiting_for_current_data',fault+' '+t);
        assert.equal(s.purpose,'ratings_only');assert.equal(s.running,true);assert.equal(s.lastForecast,null);
        assert.equal(s.ratingsRolloverWaiting,true);
        assert.equal(s.analysisSession.deadline,initial.deadline);
        await f.provider.tick();assert.equal(f.calls(),1);
        if(fault==='recovered'&&t===end-92000){
          f.at(t+1000,1);assert.equal(f.provider.status().state,'running');
        }
      }
      if(fault==='observer')f.connection.generation='different';
      if(fault==='stop')f.provider.control({action:'stop',commandId:4});
      f.at(fault==='late'?end+120000:fault==='clock'?end+999:end+63000,fault==='identity'?3:2);
      const next=f.provider.status();
      if(['none','recovered','promotion'].includes(fault)){
        assert.equal(next.running,true);assert.equal(next.purpose,'ratings_only');
        assert.equal(next.analysisSession.elapsedWindows,2);
        assert.equal(next.analysisSession.anchorStart,initial.anchorStart);
        assert.equal(next.analysisSession.deadline,initial.deadline);
        if(fault==='promotion')assert.equal(f.provider.control(f.body('manual')).promotionRefusal,'promotion_inactive');
        assert.equal((await f.provider.tick()).status,'forecast_recorded');
        assert.equal((await f.provider.tick()).status,'not_due');
        f.at(end+901000,3);assert.equal((await f.provider.tick()).status,'forecast_recorded');
        f.advance(899000,3);assert.equal(f.provider.status().analysisSession.phase,'completed');
        assert.equal(f.provider.status().running,false);assert.equal(f.calls(),3);
      }else assert.equal(next.running,false,fault);
      assert.equal(f.scopes(),0);
    }finally{f.provider.stop();}
  }
});

test('ENTRY ratings refresh straddles one cutoff only for a fresh exact successor on the original session',()=>{
  const end=Date.parse('2026-11-15T00:00:00Z');
  for(const fault of ['none','same-expired','old-anchor','late-boundary','foreign-generation','Stop']){
    const f=ratingsEntryFixture(),original=f.provider.status().analysisSession;
    try{
      const gap=fault==='same-expired'?end-30000:end-4000;
      f.at(gap-(fault==='old-anchor'?8000:2000),1);assert.equal(f.provider.status().running,true,fault);
      f.at(gap,1,true);const waiting=f.provider.status();
      assert.equal(waiting.running,true,fault);assert.equal(waiting.state,'waiting_for_current_data',fault);
      if(fault==='same-expired'){f.at(gap+5000,1,true);assert.equal(f.provider.status().running,false);continue;}
      if(fault==='Stop')f.provider.control({action:'stop',commandId:4});
      if(fault==='foreign-generation')f.connection.generation='replacement';
      f.at(fault==='late-boundary'?end+120000:end+1000,2,true);
      const boundary=f.provider.status();
      if(fault==='none'){
        assert.equal(boundary.running,true);assert.equal(boundary.purpose,'ratings_only');
        assert.equal(boundary.state,'waiting_for_current_data');
        f.at(end+2000,2);const successor=f.provider.status();
        assert.equal(successor.running,true);assert.equal(successor.purpose,'ratings_only');assert.equal(successor.state,'running');
        assert.equal(successor.analysisSession.anchorStart,original.anchorStart);assert.equal(successor.analysisSession.deadline,original.deadline);
        assert.equal(successor.analysisSession.limit,5);assert.equal(successor.analysisSession.elapsedWindows,2);
      }else assert.equal(boundary.running,false,fault);
      assert.equal(f.scopes(),0);assert.equal(f.calls(),0);
    }finally{f.provider.stop();}
  }
});


test('ENTRY unlimited promotion preserves the exact null deadline without inventing a finite continuation grant',()=>{
  for(const mode of ['manual','auto']){
    const f=ratingsEntryFixture(0),before=f.provider.status();
    try{
      const result=f.provider.control(f.body(mode));
      assert.equal(result.running,true);assert.equal(result.purpose,null);assert.equal(result.safety.ready,true);
      assert.equal(result.analysisSession.limit,0);assert.equal(result.analysisSession.deadline,null);
      assert.equal(result.analysisSession.anchorStart,before.analysisSession.anchorStart);assert.equal(f.scopes(),1);
      const paused=f.hold();assert.equal(paused.running,false);assert.equal(paused.manualRatingsPause,undefined);
    }finally{f.provider.stop();}
  }
});

test('a recently read spot with a delayed price update keeps the ratings countdown idle across cutoff',async()=>{
  const end=Date.parse('2026-11-15T00:00:00Z');
  for(const fault of ['none','old price','old read','wrong source','hard disconnect','user stop']){
    let at=end-1100,delay=false;
    const f=ratingsEntryFixture(3,{mutateSnapshot:s=>{
      if(!delay||!s.spotContext)return s;
      const time=n=>new Date(at-n).toISOString();
      return {...s,liveUsable:false,spotContext:{...s.spotContext,
        sourceStatus:fault==='wrong source'?'stale':'fresh',
        observedAt:time(5100),lastReadAt:time(fault==='old read'?30000:5100),
        lastSourceUpdateAt:time(fault==='old price'?30000:6250)}};
    }});
    try{
      f.at(at,1);const before=f.provider.status();assert.equal(before.running,true);
      at=end+23000;f.at(at,1);
      if(fault==='hard disconnect')f.connection.hardDisconnectSequence++;
      if(fault==='user stop')f.provider.control({action:'stop',commandId:3});
      delay=true;
      const waiting=f.provider.status();assert.equal(waiting.running,fault==='none',fault);
      assert.equal(waiting.lastForecast,null);assert.equal(waiting.safety.ratingsOnlyReady,false);
      if(fault==='none'){assert.equal(waiting.state,'waiting_for_current_data');assert.equal(waiting.safety.ratingsOnlyMarket?.boundary,true);}
      await f.provider.tick();assert.equal(f.calls(),0);assert.equal(f.scopes(),0);
      at=end+54802;delay=false;f.at(at,2);const after=f.provider.status();
      assert.equal(after.running,fault==='none',fault);assert.equal(after.analysisSession.deadline,before.analysisSession.deadline);
      if(fault==='none'){
        assert.equal(after.analysisSession.elapsedWindows,2);assert.equal(after.purpose,'ratings_only');
        assert.equal(after.recommendation,null);assert.equal((await f.provider.tick()).status,'forecast_recorded');
        assert.equal(f.calls(),1);assert.equal(f.scopes(),0);
      }
    }finally{f.provider.stop();}
  }
});

test('first retained expired label waits without spending and recovers the exact fresh successor',async()=>{
  const end=Date.parse('2026-11-15T00:00:00Z');
  for(const fault of ['none','changed instrument','unknown original','hard disconnect','expired wait','Stop']){
    let unpaired=false;
    const f=ratingsEntryFixture(3,{withExchangeIdentity:fault!=='unknown original',mutateSnapshot:s=>!unpaired?s:{...s,acquisition:null,liveUsable:false,
      ...(fault==='changed instrument'?{exchangeContractId:'33333333-3333-4333-8333-333333333333'}:{})}});
    try{
      f.at(end-500,1);const original=f.provider.status().analysisSession;
      if(fault==='hard disconnect')f.connection.hardDisconnectSequence=1;
      f.at(end+1000,1);unpaired=true;const pending=f.provider.status();
      const scoped=['none','expired wait','Stop'].includes(fault);
      assert.equal(pending.running,scoped,fault);
      assert.equal(pending.lastForecast,null);assert.equal(f.calls(),0);
      if(scoped)assert.equal(pending.state,'waiting_for_current_data');
      if(fault==='Stop')f.provider.control({action:'stop',commandId:3});
      f.at(end+(fault==='expired wait'?120000:40000),2);unpaired=false;const next=f.provider.status();
      assert.equal(next.running,fault==='none',fault);
      assert.equal(next.analysisSession.anchorStart,original.anchorStart);assert.equal(next.analysisSession.deadline,original.deadline);
      if(fault==='none'){assert.equal(next.purpose,'ratings_only');assert.equal(next.analysisSession.elapsedWindows,2);
        assert.equal((await f.provider.tick()).status,'forecast_recorded');assert.equal(f.calls(),1);}
      else assert.equal((await f.provider.tick()).status,'not_started');
      assert.equal(f.scopes(),0);
    }finally{f.provider.stop();}
  }
});
