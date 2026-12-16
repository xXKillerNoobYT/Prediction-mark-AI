'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHistory} = require('../companion/market-context.cjs');
const {createProviderSession} = require('../companion/provider-session.cjs');
const {sanitizeObservation} = require('../extension/public-records.js');
const {parseAbout} = require('../extension/market.js');

const start = Date.parse('2026-11-14T23:34:00Z');
const title = 'BTC 15 min · 6:30–6:45 PM EST';
const terms = parseAbout("Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);

async function session(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  const requests=[], history=createHistory();
  let time=start, cycleId=0, observation, spot;
  function capture() {
    const observedAt=new Date(time).toISOString();
    const health={sourceStatus:'fresh',lastReadAt:observedAt,lastSourceUpdateAt:observedAt};
    spot={price:'$63,800.00',observedAt,...health};
    observation=sanitizeObservation({title,terms,window:terms.window,observedAt,sourceHealth:health,
      sourceUrl:'https://robinhood.com/events/refresh',spotContext:spot,
      pairs:[{side:'YES',threshold:'63,713.28',condition:'or above',bid:59,ask:60}],
      acquisition:{generation:'test',cycleId:++cycleId,status:'paired',capturedAt:observedAt,eventReadAt:observedAt,spotReadAt:observedAt}});
  }
  async function advance(ms) {
    time+=ms;
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  }
  capture();
  const provider=createProviderSession({
    now:()=>time,requireLive:true,getContext:settings=>history.packet(observation,spot,time,settings),
    requestReady:packet=>packet.current.liveUsable,appendForecast:()=>{},
    fetchImpl:async()=>{
      requests.push(time-start);
      if(requests.length===2)await new Promise(resolve=>setTimeout(resolve,4800));
      return new Response(JSON.stringify({model:'typesafe/jev-test',usage:{cost:0},answers:{
        action:{type:'choice',choice:'WAIT',confidence:.9,probabilities:{WAIT:.9,YES:.05,NO:.05}},
        settlement_yes:{type:'noul',noul:.55},
        strength:{type:'score',score:4,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===4?1:0]))}
      }}));
    }
  });
  t.after(()=>provider.stop());
  provider.configure({key:'synthetic-only',commandId:1});
  provider.updateSettings({...provider.status().settings,intervalSeconds:24,roundLimit:1});
  provider.control({action:'start',commandId:2});
  assert.equal((await provider.tick()).status,'forecast_recorded');
  await advance(23980);
  capture();
  assert.equal((await provider.tick()).status,'not_due');
  return {provider,requests,advance,capture,
    staleSpot(){spot.lastSourceUpdateAt=new Date(time-5001).toISOString();},
    changeEvent(){observation.sourceUrl='https://robinhood.com/events/replaced';}};
}

for(const change of ['fresh','stale','different event']) {
  test('24s Jev refresh with a 4.8s response and '+change+' inputs',async t=>{
    const {provider,requests,advance,capture,staleSpot,changeEvent}=await session(t);
    const original=provider.status().lastForecast;
    assert.equal(original.expiresAt,new Date(start+30000).toISOString());
    await advance(1000);
    assert.deepEqual(requests,[0]);
    capture();
    const pending=provider.tick();
    for(let i=0;i<4;i++){
      await advance(1000);
      capture();
      assert.equal((await provider.tick()).status,'busy');
      assert.equal(provider.status().estimateValidity.forecastCurrent,true);
      assert.equal(provider.status().lastForecast.expiresAt,original.expiresAt);
    }
    if(change==='stale')staleSpot();
    if(change==='different event')changeEvent();
    await advance(800);
    assert.equal((await pending).status,change==='fresh'?'forecast_recorded':'discarded');
    const current=provider.status();
    assert.equal(current.estimateValidity.forecastCurrent,change==='fresh');
    assert.deepEqual(requests,[0,24980]);
    if(change==='fresh'){
      assert.equal(current.lastForecast.expiresAt,new Date(start+54980).toISOString());
      assert.equal(current.lastForecast.inputAsOf,new Date(start+24980).toISOString());
      capture();
      assert.equal((await provider.tick()).status,'not_due');
    }
    await advance(220);
    assert.equal(provider.status().estimateValidity.forecastCurrent,change==='fresh');
    assert.equal(requests.length,2);
  });
}
