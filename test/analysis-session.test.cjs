const test=require('node:test'),assert=require('node:assert/strict');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {fixture,response}=require('./provider-session.test.cjs');
function storage(seed=null){let value=seed;return {supported:true,load:()=>value,save:v=>{value=structuredClone(v);},value:()=>value};}
function setup(db=storage()) {
 const f=fixture();let callback=null,calls=0,resolve;
 const s=createProviderSession({stateStore:db,getContext:f.getContext,now:f.now,appendForecast:()=>{},
   schedule:fn=>{callback=fn;return {unref(){}};},cancelSchedule:()=>{callback=null;},
   fetchImpl:()=>{calls++;return new Promise(done=>{resolve=done;});}});
 return {s,f,db,fire:()=>callback?.(),calls:()=>calls,resolve:()=>resolve(new Response(JSON.stringify(response())))};
}
function start(s){s.configure({key:'synthetic-key-only',commandId:1});s.control({action:'start',commandId:2});}
test('first partial window anchors once and deadline stops idle and in-flight work',async()=>{
 const a=setup();a.s.updateSettings({intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5});start(a.s);let st=a.s.status();assert.equal(st.analysisSession.firstPartial,true);assert.equal(st.analysisSession.elapsedWindows,1);
 const anchor=st.analysisSession.anchorStart;a.s.control({action:'start',commandId:3});assert.equal(a.s.status().analysisSession.anchorStart,anchor);
 const pending=a.s.tick();assert.equal(a.calls(),1);assert.equal((await a.s.tick()).status,'busy');
 a.f.advance(71*60000);a.fire();st=a.s.status();assert.equal(st.running,false);assert.equal(st.analysisSession.phase,'completed');
 assert.equal(st.analysisSession.elapsedWindows,5);assert.ok(st.analysisSession.deadline);a.resolve();assert.equal((await pending).status,'discarded');
 assert.equal(a.s.status().reportedCost,.001);assert.equal((await a.s.tick()).status,'not_started');assert.equal(a.calls(),1);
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
 assert.equal(db.value().version,3);db.value().coverageStartedAt=null;assert.equal(setup(db).s.status().persistence.coverageStartedAt,null);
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
