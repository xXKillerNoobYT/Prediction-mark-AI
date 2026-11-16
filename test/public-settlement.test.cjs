'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createPublicSettlementReader,sanitizeIdentity}=require('../companion/public-settlement.cjs');
const M=require('../extension/market.js'),{requestFor}=require('../companion/public-book.cjs');
const EVENT='11111111-1111-4111-8111-111111111111',ID='22222222-2222-4222-8222-222222222222';
const URL='https://robinhood.com/events/btc-settlement-test',END=Date.parse('2026-11-14T23:45:00Z'),iso=n=>new Date(n).toISOString();
function fixture(){
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const about="Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms=M.parseAbout(about,title,null),symbol='KXBTC15M-26NOV141845-45';
  const identity=sanitizeIdentity({sourceUrl:URL,eventId:EVENT,instrumentId:ID,symbol,title,window:terms.window,threshold:terms.threshold,condition:terms.condition});
  const raw={event:{id:EVENT,name:title,longDescription:about,urlSlugs:['btc-settlement-test'],state:'ARSENAL_EVENT_STATE_INACTIVE',privateCanary:'private-secret',
    eventContracts:{0:{id:ID,eventId:EVENT,symbol,displayShortName:'$100.00 or above',floorStrikeValue:'100.00',openDate:terms.window.start,
      expirationDate:terms.window.end,resolutionTime:terms.window.end,settlementTime:iso(END+4000),expirationValue:'100.00',multiplier:'1',tradability:'EVENT_CONTRACT_TRADABILITY_UNTRADABLE'}}}};
  return {identity,raw};
}
const json=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
test('public settlement uses a fixed credential-free metadata request and exact equality resolves YES',async()=>{
  const f=fixture(),calls=[];const reader=createPublicSettlementReader({now:()=>END+5000,fetchImpl:async(url,init)=>{calls.push({url,init});return json(f.raw);}});
  const result=await reader.read({...f.identity,privateCanary:'private-secret'});
  assert.equal(result.status,'settled');assert.equal(result.winner,'YES');assert.equal(result.value,'100.00');
  assert.equal(result.source,'robinhood-reported-settlement-value');assert.equal(result.resolutionTime,iso(END));
  assert.equal(calls[0].url,requestFor(URL).url);assert.equal(calls[0].init.method,'GET');assert.equal(calls[0].init.credentials,'omit');
  assert.equal(calls[0].init.redirect,'error');assert.deepEqual(calls[0].init.headers,{Accept:'application/json'});
  assert.doesNotMatch(JSON.stringify(result),/privateCanary|private-secret|Authorization|account/);
  f.raw.event.eventContracts[0].expirationValue='99.99999999';assert.equal((await reader.read(f.identity)).winner,'NO');
});
test('mismatched event, instrument, terms, time, state or incomplete settlement remain unknown',async()=>{
  const changes=[f=>f.raw.event.id=ID,f=>f.raw.event.urlSlugs=['btc-other'],f=>f.raw.event.eventContracts[0].id=EVENT,
    f=>f.raw.event.eventContracts[0].symbol='KXBTC15M-OTHER',f=>f.raw.event.eventContracts[0].floorStrikeValue='101.00',
    f=>f.raw.event.longDescription=f.raw.event.longDescription.replace('at least','greater than'),
    f=>f.raw.event.eventContracts[0].resolutionTime=iso(END+1),
    f=>f.raw.event.eventContracts[0].settlementTime=iso(END+6000),f=>f.raw.event.eventContracts[0].settlementTime=iso(END-1),
    f=>f.raw.event.state='ARSENAL_EVENT_STATE_ACTIVE',f=>f.raw.event.eventContracts[0].tradability='TRADABLE',
    f=>f.raw.event.eventContracts[0].multiplier='2',f=>delete f.raw.event.eventContracts[0].expirationValue];
  for(const change of changes){const f=fixture();change(f);const r=createPublicSettlementReader({now:()=>END+5000,fetchImpl:async()=>json(f.raw)});
    assert.equal((await r.read(f.identity)).status,'unknown');}
});
test('administrative expiration seven days later does not override the exact About and resolution cutoff',async()=>{
  const f=fixture();f.raw.event.eventContracts[0].expirationDate=iso(END+7*86400000);
  const r=createPublicSettlementReader({now:()=>END+5000,fetchImpl:async()=>json(f.raw)});
  assert.equal((await r.read(f.identity)).winner,'YES');
  f.raw.event.eventContracts[0].resolutionTime=iso(END+900000);assert.equal((await r.read(f.identity)).status,'unknown');
});
test('no request before cutoff or for a forged identity and no BTC price proxy',async()=>{
  const f=fixture();let calls=0;const r=createPublicSettlementReader({now:()=>END-1,fetchImpl:async()=>{calls++;return json(f.raw);}});
  assert.equal((await r.read(f.identity)).status,'unknown');assert.equal(calls,0);
  const after=createPublicSettlementReader({now:()=>END+5000,fetchImpl:async()=>{calls++;return json({price:'101',spot:{price:'101'}});}});
  assert.equal((await after.read({...f.identity,sourceUrl:'https://evil.example/events/btc-test'})).status,'unknown');assert.equal(calls,0);
  assert.equal((await after.read(f.identity)).status,'unknown');assert.equal(calls,1);
});
test('settlement deadline, response bounds, coalescing and close reject late asynchronous work',async()=>{
  const f=fixture();let release,calls=0;const r=createPublicSettlementReader({now:()=>END+5000,timeoutMs:10,fetchImpl:()=>{calls++;return new Promise(resolve=>{release=resolve;});}});
  const first=r.read(f.identity);assert.equal((await r.read(f.identity)).reason,'reader_busy');
  assert.equal((await first).reason,'request_timeout');release(json(f.raw));await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);
  r.close();assert.equal((await r.read(f.identity)).reason,'closed');
  const large=createPublicSettlementReader({now:()=>END+5000,fetchImpl:async()=>new Response('x'.repeat(262145),{headers:{'content-type':'application/json'}})});
  assert.equal((await large.read(f.identity)).reason,'response_too_large');
});
