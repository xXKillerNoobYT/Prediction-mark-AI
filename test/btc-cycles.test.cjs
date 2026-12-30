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

function useR5ChartSchema(db) {
  db.exec('ALTER TABLE event_chart RENAME TO chart_fixture;'+
    'CREATE TABLE event_chart (id INTEGER PRIMARY KEY, history TEXT NOT NULL);'+
    'INSERT INTO event_chart SELECT id,history FROM chart_fixture; DROP TABLE chart_fixture');
}

test('chart reports the latest contributing cutoff even when the rolling results are identical',t=>{
  const directory=mkdtempSync(path.join(os.tmpdir(),'btc-chart-update-'));
  const file=path.join(directory,'cycles.sqlite');
  let book=createBtcCycles(file);
  t.after(()=>{book.close();rmSync(directory,{recursive:true,force:true});});
  const cutoff=(now,stopped=false)=>book.snapshot(now,stopped).lastResultCycleEndAt;
  const storedHistory=()=>{
    const db=new (require('node:sqlite').DatabaseSync)(file,{readOnly:true});
    try{return db.prepare('SELECT history FROM event_chart WHERE id=1').get().history;}
    finally{db.close();}
  };

  record(book,1,899000,'$99.00');
  book.advance(2*Q);
  assert.equal(cutoff(2*Q),null,'a valid close without a checkpoint contributes nothing');

  record(book,2,450000,'$99.00');
  record(book,2,894999,'$101.00');
  const beforeCross=JSON.parse(storedHistory()).NO[14];
  book.advance(3*Q-1);
  assert.equal(cutoff(3*Q-1),null);
  book.advance(3*Q);
  assert.equal(cutoff(3*Q),iso(3*Q),'a proved cross counts despite a stale closing read');
  assert.deepEqual(JSON.parse(storedHistory()).NO[14],{cross:beforeCross.cross.slice(1)+'1',win:beforeCross.win});

  const beforeWin=storedHistory();
  record(book,3,870000,'$99.00');
  record(book,3,899000,'$99.00');
  assert.equal(cutoff(4*Q-1),iso(3*Q));
  book.close();
  book=createBtcCycles(file);
  assert.equal(cutoff(4*Q-1),iso(3*Q),'reopening with a partial cycle preserves the earlier cutoff');
  book.advance(4*Q+2000);
  book.advance(4*Q+2000);
  assert.equal(storedHistory(),beforeWin,'the NO 0:30 win replaces an identical bit while crossing is unknown');
  assert.equal(cutoff(4*Q+2000,true),iso(4*Q),'report the cycle cutoff rather than when it was processed');

  record(book,4,450000,'$101.00');
  record(book,4,894999,'$101.00');
  book.advance(5*Q);
  book.close();
  book=createBtcCycles(file);
  assert.equal(cutoff(2000*Q),iso(4*Q),'an unscored cycle, downtime, and restart keep the last real cutoff');
  assert.equal(storedHistory(),beforeWin);
});

test('a missing split index leaves a preview at 56 seconds, never an active forecast point',t=>{
  const book=createBtcCycles(':memory:');
  t.after(()=>book.close());
  record(book,1,56000,'$101.00',0,(_,index)=>{index.status='missing';});
  const preview=book.snapshot(Q+56000,false);
  assert.equal(preview.checkpointSeconds,null);
  assert.equal(preview.points[14].secondsLeft,450);
  assert.equal(preview.recordedCycles,672);
  assert.equal(currentStats(preview),null);
  record(book,1,57000,'$99.00');
  const fresh=book.snapshot(Q+57000,false);
  assert.equal(currentStats(fresh).secondsLeft,870);
  assert.equal(currentStats(fresh).side,'NO');
  assert.equal(currentStats(book.snapshot(Q+57000,true)),null);
  assert.equal(currentStats(book.snapshot(Q+62000,false)),null);
  record(book,1,63000,'$101.00',0,(_,index)=>{index.status='ambiguous';});
  assert.equal(currentStats(book.snapshot(Q+63000,false)),null);
});

test('Jev gets both active rates for either side and omits stale or mismatched chart points',async t=>{
  const {forecastRequest,requestForecast}=require('../companion/forecast.cjs');
  const {createHistory}=require('../companion/market-context.cjs');
  const {sideMaximumCents}=require('../extension/estimate.js');
  const start=Date.parse('2026-11-14T23:15:00Z'),now=start+56000,at=iso(now);
  const average=minute=>"the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:"+minute+' PM EST on November 14, 2026';
  for(const side of ['YES','NO']){
    const book=createBtcCycles(':memory:');
    t.after(()=>book.close());
    let observation;
    record(book,start/Q,56000,side==='YES'?'$101.00':'$99.00',0,event=>{
      event.title='BTC 15 min · 6:15–6:30 PM EST';
      event.terms={threshold:event.threshold,condition:'If '+average(30)+' is at least '+average(15)+', then the market resolves to Yes.'};
      event.acquisition.generation='sample';
      event.acquisition.capturedAt=at;
      event.exchangeContractId='22222222-2222-4222-8222-222222222222';
      for(const pair of event.pairs){
        pair.threshold=event.threshold;
        pair.condition='or above';
        Object.assign(pair.quoteEvidence,{kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',
          instrumentId:event.exchangeContractId,symbol:'KXBTC15M-26NOV141830-30',sourceUrl:event.sourceUrl,
          quoteState:'inactive',roundKey:event.roundKey,sourceUpdatedAt:at,receivedAt:at,validatedAt:at,
          identityVerifiedAt:at,metadataReceivedAt:at});
      }
      observation=event;
    });
    const packet=createHistory().packet(observation,observation.spotContext,now);
    assert.equal(packet.current.liveUsable,true);
    const snap=book.snapshot(now,false);
    packet.btcCycleStats=currentStats(snap);
    const result=await requestForecast(packet,'fixture',new AbortController().signal,async(_url,{body})=>{
      const {state,questions}=JSON.parse(body);
      assert.deepEqual(state.btcCycleStats,{side,...snap.points[0],use:state.btcCycleStats.use});
      assert.equal(state.btcCycleStats.secondsLeft,870);
      assert.equal(state.btcCycleStats.crossPercent,100);
      assert.equal(state.btcCycleStats.winPercent,50);
      assert.match(questions.settlement_yes.instructions,/btcCycleStats.*crossPercent.*winPercent.*NO close/);
      return Response.json({model:'typesafe/jev-fixture',usage:{cost:0},answers:{
        action:{type:'choice',choice:'WAIT',confidence:1,probabilities:{WAIT:1,YES:0,NO:0}},
        settlement_yes:{type:'noul',noul:.61},strength:{type:'score',score:3,confidence:1,
          probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,Number(i===3)]))}
      }});
    });
    assert.equal(result.probabilityYes,.61);
    assert.equal(sideMaximumCents(result.probabilityYes,side),side==='YES'?56:34);
    for(const change of [{asOf:iso(now+5000)},{asOf:iso(now+4000)},{current:{liveUsable:false}},
      {btcCycleStats:null},{btcCycleStats:{side,...snap.points[14]}},{btcCycleStats:{...packet.btcCycleStats,winCount:0}}]){
      const request=forecastRequest({...packet,...change});
      assert.equal(request.state.btcCycleStats,undefined);
      assert.doesNotMatch(request.questions.settlement_yes.instructions,/btcCycleStats/);
    }
  }
});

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
      {secondsLeft:870,crossPercent:100,winPercent:50,crossCount:672,winCount:672},
      {secondsLeft:450,crossPercent:50,winPercent:75,crossCount:672,winCount:672},
      {secondsLeft:30,crossPercent:0,winPercent:100,crossCount:672,winCount:672}]);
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
    assert.deepEqual(curve(rows,side)[0],{secondsLeft:870,crossPercent:100,winPercent:100,crossCount:672,winCount:672});
    assert.equal(curve(rows,side==='YES'?'NO':'YES')[0].winPercent,50);
    assert.equal(curve(Array(1344).fill({points}),side)[0].winPercent,50);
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

test('only a timely final-five-second event read resolves the chart, including equality and reversals',t=>{
  for(const [offset,age,value,change,expected] of [
    [894999,0,'$101.00',undefined,null],[895000,0,'$100.00',undefined,true],
    [899999,999,'$99.00',undefined,false],[899999,1000,'$101.00',undefined,true],
    [899999,4999,'$99.00',undefined,false],[899999,5000,'$101.00',undefined,null],
    [900000,1,'$101.00',undefined,null],[899999,0,'$101.00',(e,i)=>i.status='missing',null],
    [899999,0,'$101.00',(e,i)=>i.status='ambiguous',null],[899999,0,'$101.00',e=>e.conflicts.push('bad'),null],
    [899999,0,'$101.00',e=>e.acquisition.status='incomplete',null],
    [899999,0,'$101.00',e=>e.pairs.pop(),null],[899999,0,'$101.00',e=>e.spotContext.sourceStatus='stale',null]
  ]){
    const book=createBtcCycles(':memory:');
    t.after(()=>book.close());
    // Four replacements are enough to change the rounded percentage.
    for(let n=1;n<=4;n++){
      record(book,n,870000,'$101.00');
      record(book,n,871000,'$99.00');
      assert.equal(book.snapshot(n*Q+871000,false).side,'NO');
      record(book,n,offset,value,age,change);
      book.advance((n+1)*Q);
    }
    const p=book.snapshot(5*Q,false).points[28];
    assert.deepEqual(p,{secondsLeft:30,crossCount:672,crossPercent:1,winCount:672,winPercent:expected===false?99:100});
  }
});

test('one-second ledger migration uses only completed event rows with timely evidence',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-migrate-')),file=path.join(dir,'cycles.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE event_cycles(id TEXT PRIMARY KEY,end INTEGER UNIQUE,target INTEGER,condition TEXT,prices TEXT,points TEXT,winner TEXT)');
  const put=db.prepare("INSERT INTO event_cycles VALUES(?,?,100,'fixture',?,?,NULL)");
  const points=JSON.stringify([{side:'YES',crossed:null}]);
  put.run('a',Q,JSON.stringify([[Q-5000,Q-5000,99],[Q-2000,Q-2000,100]]),points);
  put.run('b',2*Q,JSON.stringify([[2*Q-5001,2*Q-5001,101]]),points);
  put.run('c',3*Q,JSON.stringify([[3*Q,3*Q-1,101]]),points);
  put.run('d',4*Q,JSON.stringify([[4*Q-1500,4*Q-1500,99]]),points);
  put.run('e',5*Q,JSON.stringify([[5*Q-2000,5*Q-2000,101]]),null);
  db.close();
  for(let restart=0;restart<2;restart++){
    const book=createBtcCycles(file);
    const snap=book.snapshot(5*Q-1,false);
    book.close();
    assert.equal(snap.recordedCycles,672);
    assert.equal(snap.lastResultCycleEndAt,iso(4*Q));
    assert.deepEqual(snap.points[0],{secondsLeft:870,crossPercent:100,crossCount:672,winPercent:50,winCount:672});
  }
  const saved=new DatabaseSync(file);
  assert.deepEqual(saved.prepare('SELECT winner FROM event_cycles ORDER BY end').all().map(r=>r.winner),
    ['YES',null,null,'NO',null]);
  saved.close();
});

test('inactivity beyond 14 days, restart and an unscored cycle never expire chart data',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-cycles-')),file=path.join(dir,'cycles.sqlite');
  const old=new (require('node:sqlite').DatabaseSync)(file);
  old.exec("CREATE TABLE cycles(id TEXT); INSERT INTO cycles VALUES('legacy')");
  old.close();
  let book=createBtcCycles(file);
  t.after(()=>{book.close();rmSync(dir,{recursive:true,force:true});});
  record(book,1,30000,'$101.00');
  record(book,1,898000,'$99.00');
  record(book,1,899999,'$101.00');
  book.close();
  book=createBtcCycles(file);
  book.advance(2*Q);
  book.close();
  // R5 stored the rolling slots and completed rows without a saved cutoff.
  const r5=new (require('node:sqlite').DatabaseSync)(file);
  useR5ChartSchema(r5);
  r5.close();
  book=createBtcCycles(file);
  assert.deepEqual(book.snapshot(1346*Q-1,false).points[0],
    {secondsLeft:870,crossPercent:100,crossCount:672,winPercent:50,winCount:672});
  const before=book.snapshot(2*Q,false);
  assert.equal(before.recordedCycles,672);
  assert.equal(before.lastResultCycleEndAt,iso(2*Q));
  assert.deepEqual(book.snapshot(5000*Q,false),before);
  record(book,5000,30000,'$101.00');
  book.advance(5001*Q);
  book.close();
  book=createBtcCycles(file);
  assert.deepEqual(book.snapshot(9999*Q,false),before);
});

test('only the 673rd eligible outcome displaces the oldest, despite duplicate replay',t=>{
  const book=createBtcCycles(':memory:');
  t.after(()=>book.close());
  for(let n=1;n<=673;n++){
    record(book,n,30000,'$101.00');
    record(book,n,30000,'$101.00');
    record(book,n,899000,n<=4?'$101.00':'$99.00');
    book.advance((n+1)*Q);
    if(n<671)continue;
    const snap=book.snapshot((n+1)*Q,false);
    assert.equal(snap.recordedCycles,672);
    assert.equal(snap.points[0].crossCount,672);
    assert.equal(snap.points[0].winCount,672);
    assert.equal(snap.points[0].winPercent,n===673?0:1);
  }
});

test('sparse chart history outlives raw FIFO rollover and persists across restart',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-fifo-')),file=path.join(dir,'cycles.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE event_cycles(id TEXT PRIMARY KEY,end INTEGER UNIQUE,target INTEGER,condition TEXT,prices TEXT,points TEXT,winner TEXT); BEGIN');
  const put=db.prepare("INSERT INTO event_cycles VALUES(?,?,100,'fixture','[]',?,?)");
  put.run('1',Q,JSON.stringify([{side:'YES',crossed:false}]),'YES');
  for(let n=2;n<=1344;n++) put.run(String(n),n*Q,'[]',null);
  db.exec('COMMIT');
  db.close();
  let book=createBtcCycles(file);
  record(book,1500,60000,'$101.00');
  book.advance(1501*Q);
  book.close();
  book=createBtcCycles(file);
  const sparse=book.snapshot(1501*Q,false);
  assert.equal(sparse.lastResultCycleEndAt,iso(Q),'a retained chart result outlives its raw row');
  assert.equal(sparse.points[0].crossCount,672);
  book.close();
  const retained=new DatabaseSync(file);
  try {
    assert.equal(retained.prepare('SELECT min(end) AS first FROM event_cycles').get().first,2*Q);
    const readHistory=()=>retained.prepare('SELECT history FROM event_chart').get().history;
    const history=readHistory();
    assert.equal(JSON.parse(history).YES[0].cross.at(-1),'0');
    useR5ChartSchema(retained);
    for(let open=0;open<2;open++){
      const legacy=createBtcCycles(file);
      try {
        const snapshot=legacy.snapshot(1501*Q,false);
        assert.equal(snapshot.lastResultCycleEndAt,null,'retained R5 results cannot establish a cutoff without raw evidence');
        assert.deepEqual(snapshot.points,sparse.points);
        assert.equal(readHistory(),history);
      } finally {legacy.close();}
    }
  } finally {retained.close();}
  book=createBtcCycles(file);
  record(book,2000,60000,'$101.00');
  record(book,2000,899500,'$101.00');
  book.advance(2001*Q);
  book.close();
  book=createBtcCycles(file);
  const snap=book.snapshot(4000*Q,false);
  book.close();
  assert.equal(snap.recordedCycles,672);
  assert.equal(snap.points[0].crossCount,672);
  assert.equal(snap.lastResultCycleEndAt,iso(2001*Q));
  const saved=new DatabaseSync(file);
  assert.equal(saved.prepare('SELECT count(*) AS n FROM event_cycles').get().n,1344);
  const chart=JSON.parse(saved.prepare('SELECT history FROM event_chart').get().history);
  assert.equal(chart.YES[0].win.at(-1),'1');
  assert.equal(chart.YES[1].win.at(-1),'1');
  assert.equal(saved.prepare('SELECT min(end) AS first FROM event_cycles').get().first,3*Q);
  saved.close();
});

test('newest 672 qualifying outcomes independently per side, checkpoint and line',()=>{
  const rows=Array.from({length:1344},(_,i)=>({
    points:[{side:'YES',crossed:i<672?true:i<1008?false:null},
      {side:i<672?'YES':'NO',crossed:false}],
    winner:i<672?'YES':i<1008?null:'NO'
  }));
  const yes=curve(rows,'YES');
  assert.deepEqual(yes[0],{secondsLeft:870,crossCount:672,crossPercent:50,winCount:672,winPercent:50});
  assert.deepEqual(yes[1],{secondsLeft:840,crossCount:672,crossPercent:0,winCount:672,winPercent:100});
  assert.deepEqual(curve(rows,'NO')[1],{secondsLeft:840,crossCount:672,crossPercent:0,winCount:672,winPercent:76});
});

test('fixed slot rates at first use, 1, 100, 671, 672 and 673, identical on the feed',()=>{
  for(const n of [0,1,100,671,672,673]){
    const rows=Array.from({length:n},()=>({points:[{side:'NO',crossed:false}],winner:'YES'}));
    const points=curve(rows,'NO'), p=points[0];
    const left=Math.max(0,672-n);
    assert.deepEqual(p,{secondsLeft:870,crossCount:672,winCount:672,
      crossPercent:Math.round(100*left/672),winPercent:Math.round(100*Math.floor(left/2)/672)});
    const projected=forecastStats(currentStats({side:'NO',checkpointSeconds:870,points})).btcCycleStats;
    assert.deepEqual(Object.keys(projected),['side','secondsLeft','crossPercent','winPercent','crossCount','winCount','use']);
    for(const key of Object.keys(p))assert.equal(projected[key],p[key]);
  }
});

test('7:30 crossing and loss replace one bit per eligible line even when displayed rates round the same',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-half-')),file=path.join(dir,'cycles.sqlite');
  const book=createBtcCycles(file);
  const db=new (require('node:sqlite').DatabaseSync)(file);
  t.after(()=>{db.close();book.close();rmSync(dir,{recursive:true,force:true});});
  const read=()=>JSON.parse(db.prepare('SELECT history FROM event_chart').get().history);
  const hits=bits=>bits.split('1').length-1;
  const expected={secondsLeft:450,crossPercent:50,winPercent:75,crossCount:672,winCount:672};
  const check=n=>{
    record(book,n,450000,'$101.00');
    const snap=book.snapshot(n*Q+450000,false);
    assert.deepEqual(snap.points[14],expected);
    const feed=forecastStats(currentStats(snap)).btcCycleStats;
    assert.equal(feed.side,'YES');
    for(const key of Object.keys(expected))assert.equal(feed[key],expected[key]);
    return read();
  };
  const initial=check(1), line=initial.YES[14];
  assert.deepEqual([hits(line.cross),hits(line.win)],[336,504]);
  record(book,1,899500,'$99.00');
  book.advance(2*Q);
  book.advance(2*Q);
  const after=check(2);
  assert.deepEqual([hits(after.YES[14].cross),hits(after.YES[14].win)],[336,503]);
  line.cross=line.cross.slice(1)+'1';
  line.win=line.win.slice(1)+'0';
  assert.deepEqual(after,initial);
});

test('first open persists full lines and upgrades partial queues in order without replay or split',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'btc-slots-')),file=path.join(dir,'cycles.sqlite');
  const {DatabaseSync}=require('node:sqlite');
  createBtcCycles(file).close();
  const db=new DatabaseSync(file);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const read=()=>JSON.parse(db.prepare('SELECT history FROM event_chart').get().history);
  const initial=read();
  assert.deepEqual(Object.keys(initial),['YES','NO']);
  for(const series of Object.values(initial)){
    assert.equal(series.length,29);
    for(const line of series){
      assert.deepEqual(Object.keys(line),['cross','win']);
      for(const bits of Object.values(line))assert.match(bits,/^[01]{672}$/);
    }
  }
  const old=structuredClone(initial);
  old.recordedCycles=3;
  old.NO[0]={cross:'010',win:'11'};
  db.prepare('UPDATE event_chart SET history=?').run(JSON.stringify(old));
  initial.NO[0].cross=initial.NO[0].cross.slice(3)+'010';
  initial.NO[0].win=initial.NO[0].win.slice(2)+'11';
  for(let i=0;i<2;i++){
    createBtcCycles(file).close();
    assert.deepEqual(read(),initial);
    assert.equal(db.prepare('SELECT count(*) AS n FROM event_cycles').get().n,0);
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
  assert.equal(btcCycleStats.crossCount,672);
  assert.doesNotMatch(JSON.stringify(btcCycleStats),/excluded|seedCycles/);
  assert.deepEqual(forecastStats({...stats,winCount:{privateData:3}}),{});
  assert.equal(currentStats(book.snapshot(Q+35000,false)),null);
  book.stop();
  assert.equal(currentStats(book.snapshot(Q+30001,false)),null);
});
