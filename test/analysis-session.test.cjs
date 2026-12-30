const test=require('node:test'),assert=require('node:assert/strict');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {fixture,response}=require('./provider-session.test.cjs');
function storage(seed=null){let value=seed;return {supported:true,load:()=>value,save:v=>{value=structuredClone(v);},value:()=>value};}
function setup(db=storage(),options={}) {
 const f=fixture(),usage=[],records=[];let callback=null,calls=0,resolve;
 const s=createProviderSession({stateStore:db,getContext:f.getContext,now:f.now,appendForecast:record=>records.push(record),onUsage:(kind,event)=>usage.push({kind,...event}),
   schedule:fn=>{callback=fn;return {unref(){}};},cancelSchedule:()=>{callback=null;},
   fetchImpl:()=>{calls++;return new Promise(done=>{resolve=done;});},...options});
 return {s,f,db,usage,records,fire:()=>callback?.(),calls:()=>calls,resolve:()=>resolve(new Response(JSON.stringify(response())))};
}
function start(s){s.configure({key:'synthetic-key-only',commandId:1});s.control({action:'start',commandId:2});}
function nextCycle(f){
 const Market=require('../extension/market.js'),PublicRecords=require('../extension/public-records.js');
 const end=Date.parse(f.current().window.end);f.advance(end-f.now());
 const title='BTC 15 min · 6:45–7:00 PM EST';
 const about="Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 7:00 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on November 14, 2026, then the market resolves to Yes.";
 const terms=Market.parseAbout(about,title,null);
 Object.assign(f.current(),PublicRecords.sanitizeObservation({...f.current(),title,terms,window:terms.window,observedAt:new Date(f.now()).toISOString()}));
 f.spot('$63,800.00');f.quoteTime();
}

test('Jev status describes the step before Start without asserting ratings or Buy readiness',async()=>{
 const a=setup();
 a.s.configure({key:'synthetic-key-only',commandId:1});
 const before=a.s.status();
 assert.equal(before.workflowStep,'before_start');
 assert.match(before.workflowNote,/Observer collects independently/);
 assert.match(before.workflowNote,/Jev is expected to be idle/);
 assert.match(before.workflowNote,/Start Manual starts Jev/);
 assert.match(before.workflowNote,/Buy eligibility/);
 assert.equal(before.state,'configured_stopped');
 assert.equal(before.running,false);
 assert.equal(before.lastForecast,null);
 assert.equal(before.recommendation,null);
 assert.equal((await a.s.tick()).status,'not_started');
 assert.equal(a.calls(),0);
 a.s.control({action:'stop',commandId:2});
 assert.equal(a.s.status().workflowStep,'stopped');
 a.s.control({action:'start',commandId:3,newSession:true});
 assert.equal(a.s.status().workflowStep,'running');
 a.s.stop();
 assert.equal(a.s.status().workflowStep,'stopped');
});

test('Jev status retains independent safety failures and unknown inputs across Start',()=>{
 const safety={state:'paused',ready:false,resumeAvailable:false,ratingsOnlyReady:true,
   reasons:['transport_disconnected','capture_unpaired','quotes_stale']};
 let a=setup(storage(),{getSafety:()=>safety});
 a.s.configure({key:'synthetic-key-only',commandId:1});
 const blocked=a.s.status();
 assert.equal(blocked.workflowStep,'before_start');
 assert.deepEqual(blocked.safety,safety);
 assert.equal(blocked.recommendation,null);
 const refused=a.s.control({action:'start',commandId:2});
 assert.equal(refused.workflowStep,'safety_paused');
 assert.deepEqual(refused.safety,safety);
 assert.equal(refused.running,false);

 a=setup(storage(),{getContext:()=>{throw Error('synthetic unavailable context');}});
 start(a.s);
 const waiting=a.s.status();
 assert.equal(waiting.workflowStep,'waiting_for_current_data');
 assert.equal(waiting.contextStatus.status,'unavailable');
 assert.equal(waiting.recommendation,null);
 assert.equal(a.calls(),0);
 a.s.stop();
});

test('completed trade waits without paid calls, discards in-flight output and resumes in the next current cycle',async()=>{
 const a=setup();start(a.s);const pending=a.s.tick();assert.equal(a.calls(),1);
 const end=a.f.current().window.end;
 assert.equal(a.s.control({action:'wait_next_cycle',roundEnd:end,commandId:3}).state,'waiting_for_next_cycle');
 assert.equal(a.s.status().workflowStep,'waiting_for_next_cycle');
 assert.equal(a.s.status().running,true);a.resolve();assert.equal((await pending).status,'discarded');
 a.f.advance(10000);assert.equal((await a.s.tick()).status,'waiting_for_next_cycle');assert.equal(a.calls(),1);
 nextCycle(a.f);const next=a.s.tick();assert.equal(a.calls(),2);a.resolve();
 assert.equal((await next).status,'forecast_recorded');assert.equal(a.s.status().workflowStep,'running');a.s.stop();
});

test('countdown expiry takes priority over a next-cycle wait',async()=>{
 let safety=null;
 const a=setup(storage(),{getSafety:()=>safety});
 a.s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:1});start(a.s);
 a.s.control({action:'wait_next_cycle',roundEnd:a.f.current().window.end,commandId:3});
 nextCycle(a.f);a.fire();assert.equal(a.s.status().running,false);
 assert.equal(a.s.status().analysisSession.phase,'completed');assert.equal(a.s.status().workflowStep,'countdown_completed');
 assert.equal((await a.s.tick()).status,'not_started');assert.equal(a.calls(),0);
 // A new refusal is current evidence even while the previous countdown is still recorded.
 safety={state:'paused',ready:false,resumeAvailable:false,reasons:['transport_disconnected']};
 const refused=a.s.control({action:'start',newSession:true,commandId:4});
 assert.equal(refused.analysisSession.phase,'completed');
 assert.equal(refused.state,'safety_paused');
 assert.equal(refused.workflowStep,'safety_paused');
 assert.deepEqual(refused.safety.reasons,['transport_disconnected']);
 assert.equal(refused.running,false);
 assert.equal(a.calls(),0);
});

test('ordinary resume retains countdown but explicit new session starts a fresh cycle count',()=>{
 const a=setup();a.s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5});start(a.s);
 const old=a.s.status().analysisSession.anchorStart;a.s.control({action:'stop',commandId:3});nextCycle(a.f);
 a.s.control({action:'start',commandId:4});assert.equal(a.s.status().analysisSession.anchorStart,old);
 const fresh=a.s.control({action:'start',newSession:true,commandId:5});
 assert.equal(fresh.analysisSession.anchorStart,'2026-11-14T23:45:00.000Z');assert.equal(fresh.analysisSession.elapsedWindows,1);
 assert.equal(fresh.analysisSession.deadline,'2026-11-15T01:00:00.000Z');assert.equal(a.calls(),0);a.s.stop();
});

for(const phase of ['idle','completed'])test(`Jev reports a missing-key Start refusal with countdown phase ${phase}`,async()=>{
 const prior=setup();
 if(phase==='completed'){
  prior.s.updateSettings({roundLimit:1});start(prior.s);
  nextCycle(prior.f);prior.fire();
  assert.equal(prior.db.value().analysisSession.phase,'completed');
 }
 const safety={state:'healthy',ready:true,resumeAvailable:true,reasons:[]};
 const a=setup(prior.db,{now:prior.f.now,getContext:prior.f.getContext,getSafety:()=>safety});
 const before=a.s.status();
 assert.equal(before.configured,false);
 assert.equal(before.analysisSession.phase,phase);
 assert.equal(before.workflowStep,phase==='completed'?'countdown_completed':'before_start');
 const refused=a.s.control({action:'start',newSession:true,commandId:1});
 assert.deepEqual(refused.analysisSession,before.analysisSession);
 assert.deepEqual(refused.safety,safety);
 assert.equal(refused.state,'not_connected');
 assert.equal(refused.running,false);
 assert.equal(refused.workflowStep,'start_refused_not_connected');
 assert.equal((await a.s.tick()).status,'not_started');
 assert.equal(a.s.control({action:'stop',commandId:1}).workflowStep,'start_refused_not_connected');
 assert.equal(a.s.status().workflowStep,'start_refused_not_connected');
 const stopped=a.s.control({action:'stop',commandId:2});
 assert.equal(stopped.workflowStep,phase==='completed'?'countdown_completed':'stopped');
 assert.equal(stopped.running,false);
 assert.equal(a.s.control({action:'start',newSession:true,commandId:3}).workflowStep,'start_refused_not_connected');
 a.s.stop();
 assert.equal(a.s.status().workflowStep,stopped.workflowStep);
 a.s.configure({key:'synthetic-key-only',commandId:4});
 const started=a.s.control({action:'start',newSession:true,commandId:5});
 assert.equal(started.workflowStep,'running');
 assert.equal(started.running,true);
 assert.equal(a.calls(),0);
 a.s.stop();
});

test('Stop or restart during a cycle wait cannot restore active Jev',async()=>{
 const a=setup();start(a.s);a.s.control({action:'wait_next_cycle',roundEnd:a.f.current().window.end,commandId:3});
 const restored=setup(a.db);assert.equal(restored.s.status().running,false);
 assert.equal(restored.s.status().workflowStep,'inactive');
 a.s.control({action:'stop',commandId:4});nextCycle(a.f);
 assert.equal((await a.s.tick()).status,'not_started');assert.equal(a.calls(),0);assert.equal(a.s.status().running,false);
});

test('cycle wait rejects an unrelated cutoff and malformed new-session controls',()=>{
 const a=setup();start(a.s);
 assert.throws(()=>a.s.control({action:'wait_next_cycle',roundEnd:'2026-11-15T00:00:00Z',commandId:3}),/invalid cycle wait/);
 assert.throws(()=>a.s.control({action:'start',newSession:'yes',commandId:4}),/invalid session control/);
 assert.equal(a.s.status().state,'running');a.s.stop();
});
test('first partial window anchors once and deadline stops idle and in-flight work',async()=>{
 const a=setup();a.s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5});start(a.s);let st=a.s.status();assert.equal(st.analysisSession.firstPartial,true);assert.equal(st.analysisSession.elapsedWindows,1);
 const anchor=st.analysisSession.anchorStart;a.s.control({action:'start',commandId:3});assert.equal(a.s.status().analysisSession.anchorStart,anchor);
 const pending=a.s.tick();assert.equal(a.calls(),1);assert.equal((await a.s.tick()).status,'busy');
 a.f.advance(71*60000);a.fire();st=a.s.status();assert.equal(st.running,false);assert.equal(st.analysisSession.phase,'completed');
 assert.equal(st.analysisSession.elapsedWindows,5);assert.ok(st.analysisSession.deadline);a.resolve();assert.equal((await pending).status,'discarded');
 assert.equal(a.s.status().reportedCost,0);assert.equal((await a.s.tick()).status,'not_started');assert.equal(a.calls(),1);
 assert.deepEqual(a.usage.map(event=>event.kind),['request','unknown']);assert.equal(a.usage[0].id,a.usage[1].id);
 assert.equal(a.usage[1].reportedCostDollars,undefined);assert.equal(a.records.length,0);assert.equal(a.s.status().lastForecast,null);
 assert.equal(a.s.status().requestInFlight,false);
});
test('paused and restored sessions remain stopped and expire without new observations',()=>{
 const a=setup();a.s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5});start(a.s);a.s.control({action:'stop',commandId:3});let old=a.s.status().analysisSession.anchorStart;
 const b=setup(a.db);assert.equal(b.s.status().running,false);assert.equal(b.s.status().analysisSession.anchorStart,old);
 b.f.advance(71*60000);b.fire();assert.equal(b.s.status().analysisSession.phase,'completed');
});
test('legacy migration defaults to until paused and preserves coverage',()=>{
 const db=storage({version:1,settings:{intervalSeconds:22,screenshotEnabled:false,missingScanThreshold:2},calls:0,discarded:0,reportedCost:0,coverageStartedAt:'2026-11-14T23:00:00.000Z'});
 const a=setup(db);assert.equal(a.s.status().settings.intervalSeconds,22);assert.equal(a.s.status().settings.roundLimit,0);
 a.s.updateSettings({intervalSeconds:22,screenshotEnabled:false,missingScanThreshold:2,roundLimit:0});start(a.s);
 a.f.advance(100*60000);assert.equal(a.s.status().analysisSession.phase,'active');assert.equal(a.s.status().analysisSession.deadline,null);
 assert.equal(db.value().version,4);db.value().coverageStartedAt=null;assert.equal(setup(db).s.status().persistence.coverageStartedAt,null);
});

test('future and prematurely completed anchors are rejected and never overwritten',()=>{
 for (const [phase,anchor] of [['active','2099-01-01T00:00:00.000Z'],['completed','2099-01-01T00:00:00.000Z'],['completed','2026-11-14T23:30:00.000Z']]) {
  const original={version:2,settings:{intervalSeconds:20,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5},calls:2,discarded:0,reportedCost:0,coverageStartedAt:'2026-11-14T23:00:00.000Z',analysisSession:{phase,anchorStart:anchor,firstPartial:true}};
  const db=storage(original),a=setup(db);assert.equal(a.s.status().persistence.reason,'load_failed');
  assert.equal(a.s.status().analysisSession.phase,'idle');start(a.s);
  const fresh=a.s.status();assert.equal(fresh.running,true);assert.equal(fresh.analysisSession.phase,'active');
  assert.equal(fresh.analysisSession.anchorStart,'2026-11-14T23:30:00.000Z');assert.equal(fresh.analysisSession.limit,0);
  assert.equal(fresh.persistence.reason,'load_failed');assert.deepEqual(db.value(),original);
 }
});

test('AFTER BUY provider discards in-flight analysis and waits for a verified successor',async()=>{
 const a=setup();start(a.s);
 const pending=a.s.tick();assert.equal(a.calls(),1);
 const observation=a.f.current(),P=require('../extension/public-records.js');
 const market={roundKey:observation.roundKey,contractFingerprint:P.contractFingerprint(observation),roundEnd:observation.window.end};
 const original=a.s.status().analysisSession;
 const pause={action:'pause_entry_analysis',market,anchorStart:original.anchorStart,commandId:3};
 assert.throws(()=>a.s.control({...pause,market:{...market,contractFingerprint:'different'} }),/invalid entry analysis pause/);
 assert.equal(a.s.control({...pause,commandId:4}).state,'entry_analysis_paused');
 a.resolve();assert.equal((await pending).status,'discarded');
 a.f.advance(Date.parse(market.roundEnd)-a.f.now());
 assert.equal((await a.s.tick()).status,'entry_analysis_paused');
 assert.equal(a.calls(),1);
 nextCycle(a.f);
 const next=a.s.tick();assert.equal(a.calls(),2);a.resolve();
 assert.equal((await next).status,'forecast_recorded');
 const current=a.s.status();
 assert.equal(current.entryAnalysisPause,undefined);
 assert.equal(current.analysisSession.anchorStart,original.anchorStart);
 assert.equal(current.analysisSession.deadline,original.deadline);
 assert.notEqual(current.lastForecast.roundKey,market.roundKey);
 a.s.stop();
});

test('AFTER BUY explicit Stop and countdown expiry both fence a paused entry',async()=>{
 for(const explicit of [true,false]){
  const a=setup();a.s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:1});start(a.s);
  const o=a.f.current(),market={roundKey:o.roundKey,contractFingerprint:require('../extension/public-records.js').contractFingerprint(o),roundEnd:o.window.end};
  const pause={action:'pause_entry_analysis',market,anchorStart:a.s.status().analysisSession.anchorStart,commandId:3};
  assert.equal(a.s.control(pause).state,'entry_analysis_paused');
  if(explicit)a.s.control({action:'stop',commandId:4});
  nextCycle(a.f);
  assert.equal((await a.s.tick()).status,'not_started');
  assert.equal(a.s.status().entryAnalysisPause,undefined);
  assert.equal(a.calls(),0);
  a.s.stop();
 }
});
