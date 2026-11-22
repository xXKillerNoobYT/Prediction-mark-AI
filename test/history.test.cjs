const test=require('node:test');
const assert=require('node:assert/strict');
const {createHistory}=require('../companion/market-context.cjs');
const {parseLegendPublicFields}=require('../companion/legend-public.cjs');
const Market=require('../extension/market.js');
const T=Date.parse('2026-11-14T23:34:00Z');
function observation(at=T,extra={}) {return {sourceUrl:'https://robinhood.com/events/history',observedAt:new Date(at).toISOString(),
  window:{start:'2026-11-14T23:30:00Z',end:'2026-11-14T23:45:00Z'},
  pairs:[{side:'YES',threshold:'63,713.28',condition:'or above',bid:32,ask:33}],...extra};}
function ingest(h,o,received=o.observedAt){h.ingest({type:'observation',at:o.observedAt,evidenceReceivedAt:received,observation:o});}

test('retained hour samples and ten completed rounds survive fast current collection',()=>{
  const h=createHistory();
  for(let i=10;i>=1;i--){const end=T-i*900000;
    const o=observation(end-1000,{sourceUrl:'https://robinhood.com/events/round-'+i,
      window:{start:new Date(end-900000).toISOString(),end:new Date(end).toISOString()}});ingest(h,o);}
  for(let i=3599;i>=0;i--){const at=new Date(T-i*1000).toISOString();h.ingest({type:'spot',at,evidenceReceivedAt:at,spot:{price:'$63,800.00',observedAt:at}});}
  for(let i=899;i>=0;i--){ingest(h,observation(T-i*1000));}
  const packet=h.packet(observation(),{price:'$63,800.00',observedAt:new Date(T).toISOString()},T);
  assert.equal(packet.priceHistory.coverage.sampleCount,3600);
  assert.ok(packet.priceHistory.hourMinuteBars.values.length>=60);
  assert.equal(packet.roundHistory.priorObservedRounds.length,10);
  assert.match(packet.priceHistory.resolution,/not exchange ticks/);
  assert.ok(Buffer.byteLength(JSON.stringify(packet))<=49152);
});

test('late evidence and conflicting duplicate spot timestamps cannot leak or silently select a price',()=>{
  const h=createHistory();const observedAt=new Date(T-60000).toISOString();
  h.ingest({type:'spot',at:observedAt,evidenceReceivedAt:new Date(T+10000).toISOString(),spot:{price:'$63,800.00',observedAt}});
  assert.equal(h.packet(null,null,T).priceHistory.coverage.sampleCount,0);
  h.ingest({type:'spot',at:observedAt,evidenceReceivedAt:new Date(T+20000).toISOString(),spot:{price:'$63,900.00',observedAt}});
  assert.equal(h.packet(null,null,T+15000).priceHistory.coverage.sampleCount,1);
  const conflicted=h.packet(null,null,T+25000);
  assert.equal(conflicted.priceHistory.coverage.sampleCount,0);
  assert.deepEqual(conflicted.priceHistory.ambiguousSpotTimestamps,[observedAt]);
});

test('distinct incomplete attempts count while the round is unknown, then reset on verified transition',()=>{
  const h=createHistory();const missing=observation(T,{window:null,pairs:[]});
  ingest(h,missing);ingest(h,missing);
  ingest(h,observation(T+1000,{window:null,pairs:[]}));
  let packet=h.packet(missing,null,T+2000,{screenshotEnabled:true,missingScanThreshold:2});
  assert.equal(packet.incompleteScans.denominator,2);assert.equal(packet.incompleteScans.numerator,2);
  assert.equal(packet.screenshot.requested,true);assert.equal(packet.screenshot.available,false);
  assert.equal(packet.current.usable,false);
  const known=observation(T+3000);ingest(h,known);
  packet=h.packet(known,null,T+3000,{missingScanThreshold:2});
  assert.equal(packet.incompleteScans.denominator,1);
});

test('later outcomes do not rewrite a frozen earlier public packet',()=>{
  const h=createHistory();const o=observation();ingest(h,o);
  const first=h.packet(o,null,T);const text=JSON.stringify(first);
  h.ingest({type:'user_reported_outcome',at:new Date(T+1000).toISOString(),
    evidenceReceivedAt:new Date(T+2000).toISOString(),reference:'a'.repeat(64),outcome:'loss',evidence:'user_reported'});
  assert.equal(JSON.stringify(first),text);
  assert.equal(h.packet(o,null,T).roundHistory.laterOutcomes.length,0);
  assert.equal(h.packet(o,null,T+3000).roundHistory.laterOutcomes[0].evidence,'user_reported');
});

test('Legend labeled-field boundary preserves Today, 52W and 24h volume periods without inventing 24h range',()=>{
  const fields=[['Last','$64,129.90'],['Today low','$63,277.78'],['Today high','$67,492.88'],
    ['52W low','$57,734.63'],['52W high','$97,939.00'],['24h volume','23.5B']].map(([label,value])=>({label,value}));
  const parsed=parseLegendPublicFields(fields,new Date(T).toISOString(),{instrument:'Bitcoin',instrumentCount:1});
  assert.equal(parsed.current.value,64129.90);assert.equal(parsed.todayRange.period,'Today');
  assert.equal(parsed.range52Week.period,'52W');assert.equal(parsed.rolling24hRange,null);
  assert.equal(parsed.volume24h.value,23.5e9);
  assert.equal(parseLegendPublicFields(fields,new Date(T).toISOString(),{instrument:'Bitcoin',instrumentCount:2}).status,'unavailable');
});
