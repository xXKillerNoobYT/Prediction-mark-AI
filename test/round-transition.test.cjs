const test = require('node:test');
const assert = require('node:assert/strict');
const {createProviderSession} = require('../companion/provider-session.cjs');
const {fixture,response} = require('./provider-session.test.cjs');
test('a verified changed round waits for the original Jev cadence without overlapping calls',async t=>{
  const f=fixture(); let round='first', calls=0, resolve;
  const s=createProviderSession({now:f.now,getContext:settings=>{
    const packet=f.getContext(settings); packet.current.observation.roundKey=round; return packet;
  },appendForecast:()=>{},fetchImpl:()=>{calls++;return new Promise(done=>{resolve=done;});}});
  t.after(()=>s.stop());s.updateSettings({...s.status().settings,intervalSeconds:30});
  s.configure({key:'synthetic-key-only',commandId:1}); s.control({action:'start',commandId:2});
  const first=s.tick(); assert.equal(calls,1); round='second';
  assert.equal((await s.tick()).status,'busy'); resolve(new Response(JSON.stringify(response())));
  assert.equal((await first).status,'discarded');
  for(const ms of [1000,28999]){
    f.advance(ms);f.spot('$63,800.00');f.quoteTime();
    const wait=await s.tick();
    assert.equal(wait.status,'not_due');assert.equal(wait.reason,'round_changed');assert.equal(calls,1);
    assert.equal(s.status().estimateValidity.forecastCurrent,false);
  }
  f.advance(1);f.spot('$63,800.00');f.quoteTime();const next=s.tick(); assert.equal(calls,2); resolve(new Response(JSON.stringify(response())));
  assert.equal((await next).status,'forecast_recorded');
  assert.equal((await s.tick()).status,'not_due');
});
