const test = require('node:test');
const assert = require('node:assert/strict');
const {createProviderSession} = require('../companion/provider-session.cjs');
const {fixture,response} = require('./provider-session.test.cjs');
test('verified changed round can request before interval without overlapping calls',async()=>{
  const f=fixture(); let round='first', calls=0, resolve;
  const s=createProviderSession({now:f.now,getContext:settings=>{
    const packet=f.getContext(settings); packet.current.observation.roundKey=round; return packet;
  },appendForecast:()=>{},fetchImpl:()=>{calls++;return new Promise(done=>{resolve=done;});}});
  s.configure({key:'synthetic-key-only',commandId:1}); s.control({action:'start',commandId:2});
  const first=s.tick(); assert.equal(calls,1); round='second';
  assert.equal((await s.tick()).status,'busy'); resolve(new Response(JSON.stringify(response())));
  assert.equal((await first).status,'discarded');
  const next=s.tick(); assert.equal(calls,2); resolve(new Response(JSON.stringify(response())));
  assert.equal((await next).status,'forecast_recorded');
  assert.equal((await s.tick()).status,'not_due');
});
