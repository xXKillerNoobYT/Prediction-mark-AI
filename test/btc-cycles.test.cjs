'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync} = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createBtcCycles,summarize,curve,currentStats,forecastStats} = require('../companion/btc-cycles.cjs');
const {roundKey} = require('../extension/market.js');
const iso = ms => new Date(ms).toISOString();
const Q = 900000;

function record(book,n,offset,price,age=0,change=()=>{}) {
  const now = Q*n+offset, window = {start:iso(n*Q),end:iso((n+1)*Q)};
  const sourceUrl = 'https://robinhood.com/events/btc-test-'+n, threshold = '100.00';
  const sourceHealth = {lastReadAt:iso(now),lastSourceUpdateAt:iso(now-age),sourceStatus:'fresh'};
  const event = {roundKey:roundKey(window,threshold,sourceUrl),sourceUrl,window,threshold,
    observedAt:iso(now),terms:{condition:'fixture'},conflicts:[],sourceHealth:{...sourceHealth,lastSourceUpdateAt:iso(now)}};
  const spot = {price,observedAt:iso(now),...sourceHealth,sourceEvidence:{kind:'robinhood-public-btc'}};
  change(event,spot);
  book.observe(event,spot,now);
  return {sourceUrl,window,threshold,condition:event.terms.condition};
}

test('seed anchors, no extrapolation, latest elapsed checkpoint and strict touch',t=>{
  const book=createBtcCycles(':memory:');
  t.after(()=>book.close());
  for (const [ms,checkpoint] of [[29999,null],[30000,870],[59999,870],[60000,840],[870000,30],[870001,null]]) {
    record(book,1,ms,'$99.00');
    const snap=book.snapshot(Q+ms,false);
    assert.equal(snap.checkpointSeconds,checkpoint);
    assert.equal(snap.side,'NO');
    assert.equal(snap.points.length,29);
    assert.deepEqual([0,14,28].map(i=>snap.points[i]),[
      {secondsLeft:870,crossPercent:100,winPercent:50,crossCount:0,winCount:0},
      {secondsLeft:450,crossPercent:50,winPercent:75,crossCount:0,winCount:0},
      {secondsLeft:30,crossPercent:0,winPercent:100,crossCount:0,winCount:0}]);
    if(!checkpoint)assert.equal(currentStats(snap),null);
  }
  record(book,1,871000,'$100.00');
  assert.equal(book.snapshot(Q+871000,false).side,null);
});

test('both directions cross once despite reversals and gaps, independent of the official outcome',()=>{
  for(const [side,a,b] of [['YES',101,99],['NO',99,101]]){
    const prices=[[30000,30000,a],[30500,30500,b],[31000,31000,a],[32500,32500,b],[34000,34000,a]];
    const points=summarize({end:Q,target:100,prices});
    assert.deepEqual(points[0],{side,crossed:true});
    assert.equal(points[1],undefined);
    const rows=Array(672).fill({points,winner:side});
    assert.deepEqual(curve(rows,side)[0],{secondsLeft:870,crossPercent:100,winPercent:100,crossCount:672,winCount:672});
    assert.equal(curve(rows,side==='YES'?'NO':'YES')[0].winCount,0);
    assert.equal(curve(Array(672).fill({points}),side)[0].winCount,0);
  }
});

test('as-of excludes delayed prices and stale prices, touch never crosses, incomplete coverage stays unknown',()=>{
  const last=prices=>summarize({end:Q,target:100,prices})[28];
  assert.equal(last([[870001,869999,101]]),undefined);
  assert.equal(last([[865000,865000,99]]),undefined);
  assert.equal(last([[870000,870000,100]]),undefined);
  const prices=Array.from({length:6},(_,i)=>[870000+i*5000,870000+i*5000,i?100:99]);
  assert.deepEqual(last(prices),{side:'NO',crossed:false});
  prices.splice(3,1);
  assert.deepEqual(last(prices),{side:'NO',crossed:null});
});

test('fresh BTC reversals count with unchanged contract quotes, including paired Observer reads',t=>{
  for(const kind of ['public','paired','unsupported','stale']){
    const book=createBtcCycles(':memory:');
    t.after(()=>book.close());
    record(book,1,870000,'$101.00');
    record(book,1,871000,'$99.00',0,(event,spot)=>{
      event.sourceHealth.sourceStatus='stale';
      event.sourceHealth.lastSourceUpdateAt=iso(Q+862000);
      if(kind==='stale')event.sourceHealth.lastReadAt=iso(Q+862000);
      if(kind!=='public')delete spot.sourceEvidence;
      if(kind==='paired'||kind==='stale'){
        event.acquisition={status:'paired'};
        event.spotContext=spot;
      }
    });
    const valid=kind==='public'||kind==='paired';
    assert.equal(book.snapshot(Q+871000,false).side,valid?'NO':null);
    for(let ms=872000;ms<Q;ms+=2000)record(book,1,ms,'$101.00');
    book.advance(2*Q);
    const point=book.snapshot(2*Q,false).points[28];
    assert.equal(point.crossCount,1);
    assert.equal(point.crossPercent,valid?1:0);
  }
});

test('restart, duplicate replay, correction and chronological replacement at 1/671/672/673',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-cycles-')),file=path.join(dir,'cycles.sqlite');
  let book=createBtcCycles(file);
  t.after(()=>{book.close();rmSync(dir,{recursive:true,force:true});});
  const first=record(book,1,30000,'$101.00');
  record(book,1,30000,'$101.00');
  book.close();
  book=createBtcCycles(file);
  record(book,1,31000,'$99.00');
  book.advance(2*Q);
  assert.equal(book.snapshot(2*Q,false).recordedCycles,1);
  for(let n=2;n<=672;n++){
    record(book,n,30000,'$101.00',5000);
    book.advance((n+1)*Q);
    if(n===671)assert.equal(book.snapshot(672*Q,false).recordedCycles,671);
  }
  book.close();
  book=createBtcCycles(file);
  const at=673*Q;
  const point=()=>book.snapshot(at,false).points[0];
  assert.equal(book.snapshot(at,false).recordedCycles,672);
  assert.deepEqual(point(),{secondsLeft:870,crossPercent:100,crossCount:1,winPercent:50,winCount:0});
  const settle=(winner,delta)=>book.settle({...first,winner,observedAt:iso(at+delta)},at+5000);
  settle('NO',1);
  assert.equal(point().winPercent,50);
  settle('YES',2);
  settle('NO',1);
  settle('YES',2);
  assert.equal(point().winPercent,51);
  assert.equal(point().winCount,1);
  record(book,673,30000,'$100.00');
  book.advance(674*Q);
  assert.equal(book.snapshot(674*Q,false).recordedCycles,672);
  assert.equal(book.snapshot(674*Q,false).points[0].crossCount,0);
  assert.equal(book.snapshot(674*Q,false).points[0].winCount,0);
});

test('each line replaces 100 mock weights independently, with a stable rolling feed',()=>{
  for(const n of [0,15,29,30,90,99,100,101,672]){
    const rows=Array.from({length:n},()=>({points:[{side:'NO',crossed:false}],winner:'YES'}));
    const points=curve(rows,'NO');
    const p=points[0];
    assert.equal(p.crossCount,n);
    assert.equal(p.winCount,n);
    assert.equal(p.crossPercent,Math.max(0,100-n));
    assert.equal(p.winPercent,Math.round(Math.max(0,100-n)/2));
    const projected=forecastStats(currentStats({side:'NO',checkpointSeconds:870,points})).btcCycleStats;
    assert.deepEqual(Object.keys(projected),['side','secondsLeft','crossPercent','winPercent','crossCount','winCount','use']);
    assert.equal(projected.crossCount,Math.max(100,n));
    assert.equal(projected.winPercent,p.winPercent);
    if(n){
      rows[0].winner=null;
      const corrected=curve(rows,'NO')[0];
      assert.equal(corrected.winCount,n-1);
      assert.equal(corrected.crossCount,n);
    }
  }
});

test('closing releases the ledger and late records cannot reopen it',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-late-')),file=path.join(dir,'cycles.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const book=createBtcCycles(file);
  record(book,1,30000,'$101.00');
  book.close();
  book.close();
  rmSync(file);
  record(book,2,30000,'$101.00');
  assert.equal(book.snapshot(2*Q+30000,false),null);
  assert.equal(require('node:fs').existsSync(file),false);
});

test('Stop drops current context, no private fields or seed fractions enter forecasts',t=>{
  const book=createBtcCycles(':memory:');
  t.after(()=>book.close());
  record(book,1,30000,'$99.00');
  const stats=currentStats(book.snapshot(Q+30000,false));
  const {btcCycleStats}=forecastStats({...stats,privateData:'excluded',seedCycles:672});
  assert.equal(btcCycleStats.side,'NO');
  assert.equal(btcCycleStats.crossCount,100);
  assert.doesNotMatch(JSON.stringify(btcCycleStats),/excluded|seedCycles/);
  assert.deepEqual(forecastStats({...stats,winCount:{privateData:3}}),{});
  assert.equal(currentStats(book.snapshot(Q+35000,false)),null);
  book.stop();
  assert.equal(currentStats(book.snapshot(Q+30001,false)),null);
});
