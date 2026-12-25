'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync} = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createBtcComparison,createBtcCycles,summarize,curve,currentStats,forecastStats} = require('../companion/btc-cycles.cjs');
const {roundKey} = require('../extension/market.js');
const iso = ms => new Date(ms).toISOString();
const Q = 900000;

test('EV simulations use fill time, final-second reads and known fees independently of settlement',t=>{
  const book=createBtcCycles(':memory:');
  t.after(()=>book.close());
  const round=(n,offset,side='YES',fee=1)=>({
    identity:{window:{start:iso(n*Q),end:iso((n+1)*Q)},sourceUrl:'https://robinhood.com/events/btc-test-'+n,
      threshold:'100.00',condition:'fixture'},
    policy:{id:'ev-entry-action-v3',minRating:7,entryFeeCents:2,settlementFeeCents:fee},
    entry:{action:'BUY',quantity:1,strength:7,side,preparedAt:iso(n*Q+100),limitCents:40,
      fill:{at:iso(n*Q+offset),quantity:1,priceCents:40}},settlement:{winner:'NO'}
  });
  for(const n of [1,2,3,4,5,6,7])record(book,n,Q-(n===3?5001:1000),n===2?'$99.00':'$100.00');
  const at=8*Q;
  book.advance(at);
  const history=[round(1,30000,'NO'),round(1,29999),round(2,29999),round(3,30000),round(4,899999,'NO',null),
    round(5,1000),round(6,2000),round(7,3000)];
  history[5].entry.strength=6;
  history[6].entry.fill=null;
  history[7].identity.condition='other';
  assert.deepEqual(book.simulatedIntervals(history,at),[
    {index:0,wins:1,losses:1,unknown:0,netCents:14},
    {index:1,wins:0,losses:0,unknown:1,netCents:null},
    {index:29,wins:0,losses:1,unknown:0,netCents:null}
  ]);
  assert.deepEqual(book.simulatedIntervals(history,at+1344*Q),book.simulatedIntervals(history,at));
  assert.deepEqual(book.simulatedIntervals(history,2*Q-1),[]);
  assert.deepEqual(book.simulatedIntervals([],at),[]);
});

function record(book,n,offset,price,age=0,change=()=>{}) {
  const now = Q*n+offset, window = {start:iso(n*Q),end:iso((n+1)*Q)};
  const sourceUrl = 'https://robinhood.com/events/btc-test-'+n, threshold = '100.00';
  const at=iso(now-age);
  const health={lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
  const pairs=['YES','NO'].map(side=>({side,observedAt:at,bid:49,ask:51,provenance:'companion-public-book',
    quoteEvidence:{eventId:'a',instrumentId:'b',eventState:'ARSENAL_EVENT_STATE_ACTIVE',
      contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'}}));
  const event={roundKey:roundKey(window,threshold,sourceUrl),sourceUrl,window,threshold,
    observedAt:at,terms:{condition:'fixture'},conflicts:[],sourceHealth:health,pairs,exchangeContractId:'b',
    acquisition:{eventReadAt:at,spotReadAt:at,status:'paired',generation:1,cycleId:now},
    spotContext:{...health,price:'$105.00',observedAt:at}};
  const index={status:'observed',usd:Number(price.slice(1))};
  change(event,index);
  book.comparison ??= createBtcComparison();
  book.observe(event,book.comparison.observe(event,index,now),now);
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

test('both directions cross once despite reversals and gaps, independent of the final observed outcome',()=>{
  for(const [side,a,b] of [['YES',101,99],['NO',99,101]]){
    const prices=[[30000,30000,a],[30500,30500,b],[31000,31000,a],[32500,32500,b],[34000,34000,a]];
    const points=summarize({end:Q,target:100,prices});
    assert.deepEqual(points[0],{side,crossed:true});
    assert.equal(points[1],undefined);
    const rows=Array(1344).fill({points,winner:side});
    assert.deepEqual(curve(rows,side)[0],{secondsLeft:870,crossPercent:100,winPercent:100,crossCount:1344,winCount:1344});
    assert.equal(curve(rows,side==='YES'?'NO':'YES')[0].winCount,0);
    assert.equal(curve(Array(1344).fill({points}),side)[0].winCount,0);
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

test('only a timely final-second event read resolves the chart, including equality and reversals',t=>{
  for(const [offset,age,value,change,expected] of [
    [898999,0,'$101.00',undefined,null],[899000,0,'$100.00',undefined,true],
    [899999,999,'$99.00',undefined,false],[899999,1000,'$101.00',undefined,null],
    [900000,1,'$101.00',undefined,null],[899999,0,'$101.00',(e,i)=>i.status='missing',null],
    [899999,0,'$101.00',(e,i)=>i.status='ambiguous',null],[899999,0,'$101.00',e=>e.conflicts.push('bad'),null],
    [899999,0,'$101.00',e=>e.acquisition.status='incomplete',null],
    [899999,0,'$101.00',e=>e.pairs.pop(),null],[899999,0,'$101.00',e=>e.spotContext.sourceStatus='stale',null]
  ]){
    const book=createBtcCycles(':memory:');
    t.after(()=>book.close());
    record(book,1,870000,'$101.00');
    record(book,1,871000,'$99.00');
    assert.equal(book.snapshot(Q+871000,false).side,'NO');
    record(book,1,offset,value,age,change);
    book.advance(2*Q);
    const p=book.snapshot(2*Q,false).points[28];
    assert.equal(p.crossCount,1);
    assert.equal(p.crossPercent,1);
    assert.equal(p.winCount,expected===null?0:1);
    assert.equal(p.winPercent,expected===false?99:100);
  }
});

test('restart retains the latest in-window event and expires sparse history after 14 days',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-cycles-')),file=path.join(dir,'cycles.sqlite');
  const old=new (require('node:sqlite').DatabaseSync)(file);
  old.exec("CREATE TABLE cycles(id TEXT); INSERT INTO cycles VALUES('legacy')");
  old.close();
  let book=createBtcCycles(file);
  t.after(()=>{book.close();rmSync(dir,{recursive:true,force:true});});
  record(book,1,30000,'$101.00');
  record(book,1,899000,'$99.00');
  record(book,1,899999,'$101.00');
  book.close();
  book=createBtcCycles(file);
  book.advance(2*Q);
  book.close();
  book=createBtcCycles(file);
  assert.deepEqual(book.snapshot(1346*Q-1,false).points[0],
    {secondsLeft:870,crossPercent:100,crossCount:1,winPercent:51,winCount:1});
  assert.equal(book.snapshot(1346*Q,false).recordedCycles,0);
});

test('duplicate replay and chronological replacement at 1343/1344/1345',t=>{
  const book=createBtcCycles(':memory:');
  t.after(()=>book.close());
  record(book,1,30000,'$101.00');
  record(book,1,30000,'$101.00');
  record(book,1,899000,'$99.00');
  for(let n=2;n<=1345;n++){
    record(book,n,30000,'$101.00');
    book.advance((n+1)*Q);
    if(n<1343)continue;
    const snap=book.snapshot((n+1)*Q,false);
    assert.equal(snap.recordedCycles,Math.min(n,1344));
    assert.equal(snap.points[0].crossCount,n>1344?0:1);
    assert.equal(snap.points[0].winCount,n>1344?0:1);
  }
});

test('each line replaces 100 mock weights independently, with a stable rolling feed',()=>{
  for(const n of [0,15,29,30,90,99,100,101,1344]){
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
  const {btcCycleStats}=forecastStats({...stats,privateData:'excluded',seedCycles:1344});
  assert.equal(btcCycleStats.side,'NO');
  assert.equal(btcCycleStats.crossCount,100);
  assert.doesNotMatch(JSON.stringify(btcCycleStats),/excluded|seedCycles/);
  assert.deepEqual(forecastStats({...stats,winCount:{privateData:3}}),{});
  assert.equal(currentStats(book.snapshot(Q+35000,false)),null);
  book.stop();
  assert.equal(currentStats(book.snapshot(Q+30001,false)),null);
});
