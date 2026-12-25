'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createShadowLedger,roundEconomics}=require('../companion/shadow-ledger.cjs');
const P=require('../extension/public-records.js'),M=require('../extension/market.js');
const T=Date.parse('2026-11-14T23:34:00Z'),Q=900000,iso=n=>new Date(n).toISOString();
const EVENT='11111111-1111-4111-8111-111111111111',ID='22222222-2222-4222-8222-222222222222';
function input(at=T,{yesBid=59,yesAsk=60,noBid=29,noAsk=30,p=.84,action='YES',runningCost=2,settlementFee=0}={}){
  const start=Math.floor(at/Q)*Q,end=start+Q;
  const fmt=(time,options)=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',...options}).format(time);
  const time=n=>fmt(n,{hour:'numeric',minute:'2-digit',hour12:true}),date=n=>fmt(n,{year:'numeric',month:'long',day:'numeric'});
  const title=`BTC 15 min · ${time(start)}–${time(end)} EST`;
  const terms=M.parseAbout(`Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${time(end)} EST on ${date(end)} is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${time(start)} EST on ${date(start)}, then the market resolves to Yes.`,title,null);
  const sourceUrl='https://robinhood.com/events/btc-shadow-test',source=iso(at-100),health={sourceStatus:'fresh',lastReadAt:iso(at),lastSourceUpdateAt:source};
  const spot={price:'$101.00',observedAt:iso(at),...health},roundKey=M.roundKey(terms.window,terms.threshold,sourceUrl);
  const evidence={kind:'companion-public-book',eventId:EVENT,instrumentId:ID,symbol:'KXBTC15M-SHADOW-TEST',sourceUrl,roundKey,
    sourceUpdatedAt:source,receivedAt:iso(at),validatedAt:iso(at),identityVerifiedAt:iso(at),metadataReceivedAt:iso(at)};
  const observation=P.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:iso(at),sourceHealth:health,
    acquisition:{generation:'fixture',cycleId:1,capturedAt:iso(at),eventReadAt:iso(at),spotReadAt:iso(at),pairSkewMs:0,status:'paired'},
    pairs:[{side:'YES',bid:yesBid,ask:yesAsk},{side:'NO',bid:noBid,ask:noAsk}].map(q=>({...q,threshold:'100.00',condition:'or above',
      observedAt:source,provenance:'companion-public-book',thresholdProvenance:'About',quoteEvidence:evidence}))});
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:action,probabilityYes:p,strength:8,
    inputObservation:{...observation,spotContext:spot},inputAsOf:iso(at),expiresAt:iso(Math.min(end,at+5000)),roundKey,
    inputFingerprint:P.marketFingerprint(observation,spot),privateCanary:'private-secret'};
  return {observation,spot,forecast,jevRunning:true,observerRunning:true,decisionCosts:{runningCostPerRoundCents:runningCost,settlementFeeCents:settlementFee},
    runningCostEstimate:typeof runningCost==='number'?{status:runningCost===2?'assumed':'calculated',value:runningCost,
      source:runningCost===2?'user-baseline-per-round':'previous-three-completed-rounds',roundStart:iso(start),asOf:iso(at)}:null,
    sessionDeadline:iso(Math.floor(T/Q)*Q+12*Q),sessionId:'public-session',privateReply:{holdings:'private-secret'}};
}
function fixture(t,options={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-shadow-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let at=T;const filePath=path.join(dir,'public.shadow.jsonl'),ledger=createShadowLedger({filePath,now:()=>at,...options});
  return {ledger,filePath,setNow:n=>{at=n;},get now(){return at;},reopen:()=>createShadowLedger({filePath,now:()=>at,...options})};
}
function quoteAt(value,side,at){
  const pair=value.observation.pairs.find(q=>q.side===side),time=iso(at);pair.observedAt=time;
  pair.quoteEvidence={...pair.quoteEvidence,...Object.fromEntries(['sourceUpdatedAt','receivedAt','validatedAt','identityVerifiedAt','metadataReceivedAt'].map(key=>[key,time]))};
}
const current=s=>s.rounds.at(-1);
function settled(identity,at,winner='YES'){
  return {status:'settled',reason:null,identityFingerprint:identity.fingerprint,observedAt:iso(at),resolutionTime:identity.window.end,
    settlementTime:iso(Date.parse(identity.window.end)+1000),value:winner==='YES'?'100.00':'99.00',winner,
    source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'};
}
for(const side of ['YES','NO'])test('shadow '+side+' requires a full 20¢ net edge for EV 7',t=>{
  const f=fixture(t),yes=side==='YES';
  const quotes=yes?{}:{yesBid:29,yesAsk:30,noBid:59,noAsk:60};
  const below=current(f.ledger.observe(input(T,{...quotes,action:side,p:yes?.8399:.1601})));
  assert.equal(below.policy.minRating,7);
  assert.equal(below.entry,null);
  const next=input(T+1000,{...quotes,action:side,p:yes?.84:.16});
  const order=current(f.ledger.observe(next,T+1000)).entry;
  assert.equal(order.strength,7);
  assert.equal(order.side,side);
  assert.equal(order.probability,.84);
  assert.equal(order.limitCents,60);
  assert.equal(order.fill,null);
  assert.equal(order.exactLiveSubmission,false);
});
test('shadow records a public would-prepare, never a real holding, and resting limit needs a forward quote crossing',t=>{
  const f=fixture(t);let s=f.ledger.observe(input());assert.equal(s.status,'recording');assert.equal(current(s).entry.wouldPrepare,true);
  assert.equal(current(s).entry.exactLiveSubmission,false);assert.equal(current(s).entry.limitCents,60);assert.equal(current(s).entry.fill,null);
  const bytes=fs.readFileSync(f.filePath,'utf8');s=f.ledger.observe(input());assert.equal(fs.readFileSync(f.filePath,'utf8'),bytes);
  s=f.ledger.observe(input(T+1000,{yesBid:58,yesAsk:59}),T+1000);assert.equal(current(s).phase,'held');assert.equal(current(s).entry.fill.priceCents,60);assert.equal(current(s).entry.fill.quoteCents,59);
  assert.equal(current(s).entry.fill.at,iso(T+1000));assert.doesNotMatch(JSON.stringify(s)+fs.readFileSync(f.filePath,'utf8'),/private-secret|privateReply|"holdings"|privateCanary/);
  const restart=f.reopen();assert.deepEqual(restart.status(T+1000),s);restart.observe(input(T+1000,{yesBid:58,yesAsk:59}),T+1000);
  assert.equal(current(restart.status(T+1000)).entry.quantity,1);
});
test('no prospective backfill or actions while paused or with stale, missing or implied selected quotes or expired input',t=>{
  const f=fixture(t);assert.equal(f.ledger.observe({...input(),jevRunning:false}).rounds.length,0);
  const changes=[v=>v.forecast.modelAction='INVALID',v=>v.forecast.expiresAt=iso(T),v=>v.spot.lastSourceUpdateAt=iso(T-5000),
    v=>{v.observation.pairs=v.observation.pairs.filter(q=>q.side!=='YES');},v=>quoteAt(v,'YES',T-5000),v=>quoteAt(v,'YES',T+1),
    v=>v.observation.pairs.find(q=>q.side==='YES').ask=null,v=>v.observation.pairs[0].provenance='implied'];
  for(const change of changes){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-shadow-invalid-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const ledger=createShadowLedger({filePath:path.join(dir,'p.shadow.jsonl'),now:()=>T}),v=input();change(v);const result=ledger.observe(v);
    assert.equal(result.status,'recording');assert.equal(current(result).entry,null);}
  const s=f.ledger.observe(input());assert.equal(s.rounds.length,1);assert.equal(current(s).partialStart,true);
});

for(const side of ['YES','NO'])for(const opposite of ['missing','stale'])test('shadow permits a fresh '+side+' ask with '+opposite+' opposite history without inventing execution',t=>{
  const f=fixture(t),v=input(T,side==='YES'?{}:{action:'NO',p:.16,yesBid:29,yesAsk:30,noBid:59,noAsk:60}),other=side==='YES'?'NO':'YES';
  if(opposite==='missing')v.observation.pairs=v.observation.pairs.filter(q=>q.side===side);else quoteAt(v,other,T-6000);
  const original=structuredClone(v.observation),safe=P.sanitizeObservation(v.observation),quotes=P.quoteStatuses(safe,T,5000);
  assert.equal(quotes[side].askStatus,'fresh');assert.equal(quotes[other].askStatus,opposite==='missing'?'unavailable':'stale');
  const result=f.ledger.observe(v),order=current(result).entry;assert.equal(result.status,'recording');
  assert.equal(order.action,'BUY');assert.equal(order.side,side);assert.equal(order.wouldPrepare,true);assert.equal(order.exactLiveSubmission,false);
  assert.equal(order.quoteSourceAt,iso(T-100));assert.equal(order.preparedAt,iso(T));assert.equal(order.forecastInputAt,iso(T));assert.equal(order.fill,null);
  assert.deepEqual(v.observation,original);if(opposite==='stale')assert.equal(quotes[other].observedAt,iso(T-6000));
  assert.equal(current(result).coverage.coveredUntil,iso(T+4900));assert.ok(Date.parse(current(result).coverage.coveredUntil)>Date.parse(current(result).coverage.lastFreshAt));
  const saved=fs.readFileSync(f.filePath,'utf8');assert.deepEqual(f.ledger.observe(v),result);assert.equal(fs.readFileSync(f.filePath,'utf8'),saved);
  assert.deepEqual(f.reopen().status(T),result);
});

test('fresh actual leg handoffs preserve continuous quote coverage without a false gap',t=>{
  const f=fixture(t),start=Math.floor(T/Q)*Q;
  const first=JSON.parse(JSON.stringify(input(start+100,{action:'WAIT'})).replaceAll(iso(start+100),iso(start)));
  first.observation.pairs=first.observation.pairs.filter(q=>q.side==='YES');
  let result=f.ledger.observe(first,start);assert.equal(result.status,'recording');assert.equal(current(result).coverage.coveredUntil,iso(start+5000));
  const next=input(start+4000,{action:'WAIT'});quoteAt(next,'YES',start);quoteAt(next,'NO',start+3500);
  result=f.ledger.observe(next,start+4000);assert.equal(current(result).coverage.coveredUntil,iso(start+8500));
  const last=input(start+8000,{action:'WAIT'});quoteAt(last,'YES',start+7500);quoteAt(last,'NO',start+3500);
  result=f.ledger.observe(last,start+8000);assert.equal(result.status,'recording');assert.equal(current(result).coverage.coveredUntil,iso(start+12500));
  assert.equal(current(result).coverage.maxGapMs,0);assert.equal(current(result).hasGap,false);assert.deepEqual(f.reopen().status(start+8000),result);
});

test('original identity metadata remains valid relative to validation without renewing its timestamps',t=>{
  const f=fixture(t),at=T+1000,v=input(at,{action:'WAIT'});v.observation.pairs=v.observation.pairs.filter(q=>q.side==='YES');quoteAt(v,'YES',T-100);
  Object.assign(v.observation.pairs[0].quoteEvidence,{identityVerifiedAt:iso(T-4900),metadataReceivedAt:iso(T-4900)});
  const original=structuredClone(v.observation),safe=P.sanitizeObservation(v.observation);assert.deepEqual(safe.conflicts,[]);
  const result=f.ledger.observe(v,at);assert.equal(result.status,'recording');assert.equal(current(result).coverage.lastFreshAt,iso(at));
  assert.equal(current(result).coverage.coveredUntil,iso(T+4900));assert.deepEqual(v.observation,original);
  assert.equal(safe.pairs[0].quoteEvidence.identityVerifiedAt,iso(T-4900));assert.deepEqual(f.reopen().status(at),result);
});

test('all stale or absent actual quote legs leave an honest gap without damaging the shadow archive',t=>{
  for(const unavailable of ['stale','missing']){
    const f=fixture(t),v=input();
    if(unavailable==='stale')for(const side of ['YES','NO'])quoteAt(v,side,T-5000);
    else for(const pair of v.observation.pairs){pair.bid=null;pair.ask=null;}
    const result=f.ledger.observe(v);assert.equal(result.status,'recording');assert.equal(current(result).reason,'public_inputs_unavailable');
    assert.equal(current(result).entry,null);assert.equal(current(result).hasGap,true);assert.equal(current(result).coverage.lastFreshAt,null);
    assert.equal(current(result).coverage.coveredUntil,null);assert.deepEqual(f.reopen().status(T),result);
  }
});

test('exact quote expiry cannot renew shadow coverage from a newer capture alone',t=>{
  const f=fixture(t),first=input(T,{action:'WAIT'});first.observation.pairs=first.observation.pairs.filter(q=>q.side==='YES');
  f.ledger.observe(first,T);
  const before=input(T+4899,{action:'WAIT'});before.observation.pairs=before.observation.pairs.filter(q=>q.side==='YES');quoteAt(before,'YES',T-100);
  let result=f.ledger.observe(before,T+4899);assert.equal(result.status,'recording');assert.equal(current(result).coverage.lastFreshAt,iso(T+4899));assert.equal(current(result).coverage.coveredUntil,iso(T+4900));
  const expired=input(T+4900,{action:'WAIT'});expired.observation.pairs=expired.observation.pairs.filter(q=>q.side==='YES');quoteAt(expired,'YES',T-100);
  result=f.ledger.observe(expired,T+4900);assert.equal(result.status,'recording');assert.equal(current(result).reason,'public_inputs_unavailable');
  assert.equal(current(result).coverage.lastFreshAt,iso(T+4899));assert.equal(current(result).coverage.coveredUntil,iso(T+4900));
  const fresh=input(T+5000,{action:'WAIT'});fresh.observation.pairs=fresh.observation.pairs.filter(q=>q.side==='YES');
  result=f.ledger.observe(fresh,T+5000);assert.equal(result.status,'recording');assert.equal(current(result).coverage.coveredUntil,iso(T+9900));
});

test('an old selected source cannot create a forward fill while another actual leg is fresh',t=>{
  const f=fixture(t);f.ledger.observe(input());
  const retained=input(T+1000,{yesBid:58,yesAsk:59});quoteAt(retained,'YES',T-100);
  const original=structuredClone(retained.observation);let result=f.ledger.observe(retained,T+1000);
  assert.equal(result.status,'recording');assert.equal(current(result).entry.fill,null);assert.equal(current(result).entry.quoteSourceAt,iso(T-100));assert.deepEqual(retained.observation,original);
  result=f.ledger.observe(input(T+2000,{yesBid:58,yesAsk:59}),T+2000);assert.equal(result.status,'recording');
  assert.equal(current(result).entry.fill.sourceAt,iso(T+1900));assert.equal(current(result).entry.fill.at,iso(T+2000));assert.equal(current(result).entry.exactLiveSubmission,false);
});
test('ten consecutive calendar quarters include skipped and unfilled quarters, with running costs charged once',t=>{
  const f=fixture(t);f.ledger.observe(input());
  const end=Math.floor(T/Q)*Q+10*Q;
  const s=f.ledger.observe({...input(end+100),jevRunning:false},end+100);
  assert.equal(s.metrics.completedRounds,10);assert.equal(s.metrics.runningCostCents,20);assert.equal(s.metrics.grossPnlCents,0);
  assert.equal(s.metrics.netAfterAllCostsCents,-20);assert.equal(s.rounds[0].phase,'unfilled');assert.equal(s.rounds.filter(r=>r.phase==='gap').length,9);
  assert.equal(s.tenRoundComplete,false);assert.equal(s.coverageComplete,false);
  assert.equal(f.ledger.observe({...input(end+100),jevRunning:false},end+100).metrics.runningCostCents,20);
});
test('unknown applicable running costs remain unknown, explicit zero is preserved',t=>{
  for(const costs of [{runningCost:null,settlementFee:0},{runningCost:{status:'unknown',value:3},settlementFee:0}]){
    const f=fixture(t),v=input(T,{action:'WAIT',...costs});f.ledger.observe(v);const end=Date.parse(v.observation.window.end);
    const s=f.ledger.observe({...v,jevRunning:false},end);assert.equal(s.metrics.netAfterAllCostsCents,null);assert.equal(s.metrics.unknownRounds,1);
  }
  const f=fixture(t),v=input(T,{action:'WAIT',runningCost:0,settlementFee:null});f.ledger.observe(v);
  assert.equal(f.ledger.observe({...v,jevRunning:false},Date.parse(v.observation.window.end)).metrics.netAfterAllCostsCents,0);
});
test('settlement uses exact saved identity and resolves only once; outcome and net profit remain separate',async t=>{
  let calls=0;const f=fixture(t,{settlementReader:{read:async identity=>{calls++;return settled(identity,f.now);}}});
  f.ledger.observe(input());f.ledger.observe(input(T+1000,{yesBid:58,yesAsk:59}),T+1000);
  f.setNow(Date.parse(input().observation.window.end)+2000);let s=await f.ledger.resolvePending();
  assert.equal(s.metrics.settlementWins,1);assert.equal(s.metrics.profitableRounds,1);assert.equal(s.metrics.netAfterAllCostsCents,36);
  const expensive=roundEconomics({...s.rounds[0],policy:{...s.rounds[0].policy,runningCostPerRoundCents:50}},f.now);
  assert.equal(expensive.settlementOutcome,'win');assert.equal(expensive.profitable,false);assert.equal(expensive.netAfterAllCostsCents,-12);
  const development=fixture(t);assert.ok(current(development.ledger.observe(input(T,{runningCost:50}))).entry,
    'Jev development expense is reported separately and does not block a trading-fee-positive reference entry');
  const expensiveSettlement=fixture(t);assert.equal(current(expensiveSettlement.ledger.observe(input(T,{settlementFee:50}))).entry,null,
    'known settlement expense cannot be hidden by a cheaper closing-fee reserve');
  await f.ledger.resolvePending();assert.equal(calls,1);assert.equal(f.reopen().status().rounds.length,1,'resolver never creates an unobserved current quarter');
});
test('a delayed settlement remains eligible for a bounded read after restart and 24 hours',async t=>{
  let calls=0;
  const f=fixture(t,{settlementReader:{read:async identity=>++calls>6?settled(identity,f.now):{status:'unknown'}}});
  f.ledger.observe(input());
  const end=Date.parse(input().observation.window.end);
  for(let i=0;i<6;i++){f.setNow(end+2000+i*300000);await f.ledger.resolvePending();}
  assert.equal(f.ledger.settlementHistory().length,0);
  f.setNow(end+25*3600000);
  const after=f.reopen();await after.resolvePending();await after.resolvePending();
  assert.equal(calls,7);assert.equal(after.settlementHistory().length,1);
  assert.equal(f.reopen().settlementHistory().length,1);
});
test('EV history publishes only verified market resolutions and survives archive replay',async t=>{
  const f=fixture(t,{settlementReader:{read:async identity=>settled(identity,f.now,'NO')}});
  const market=input().observation;
  f.ledger.observe(input());
  assert.deepEqual(f.ledger.settlementHistory(),[]);
  f.setNow(Date.parse(market.window.end)+2000);
  await f.ledger.resolvePending();
  const expected=[{roundKey:market.roundKey,sourceUrl:market.sourceUrl,window:market.window,
    threshold:market.terms.threshold,condition:market.terms.condition,winner:'NO',observedAt:iso(f.now)}];
  const rows=f.ledger.settlementHistory();
  assert.deepEqual(rows,expected);
  rows[0].winner='YES';
  assert.deepEqual(f.ledger.settlementHistory(),expected);
  assert.deepEqual(f.ledger.settlementHistory(f.now-1),[]);
  assert.deepEqual(f.reopen().settlementHistory(),expected);
  fs.appendFileSync(f.filePath,'truncated');
  assert.equal(f.reopen().settlementHistory(),null);
});
async function withVerifiedHistory(t){
  const f=fixture(t,{settlementReader:{read:async identity=>settled(identity,f.now,'NO')}});
  f.ledger.observe(input());f.setNow(T+Q);await f.ledger.resolvePending();
  const history=f.ledger.settlementHistory();
  assert.deepEqual(history.map(row=>row.winner),['NO']);
  return {...f,history};
}
for(const [bid,strength] of [[53,1],[64,5],[66,6]])test('shadow CLOSE strength '+strength+' preserves official history through restart',async t=>{
  const {ledger,history,reopen}=await withVerifiedHistory(t),at=T+Q;
  ledger.observe(input(at),at);
  assert.equal(current(ledger.observe(input(at+1000,{yesBid:58,yesAsk:59}),at+1000)).phase,'held');
  const result=ledger.observe(input(at+2000,{yesBid:bid,yesAsk:bid+1,p:.5}),at+2000);
  assert.equal(result.status,'recording');assert.equal(current(result).exit.strength,strength);
  assert.equal(current(result).exit.fill.priceCents,bid);assert.equal(current(result).settlement,null);
  assert.deepEqual(ledger.settlementHistory(),history);
  const restart=reopen();assert.deepEqual(restart.status(at+2000),result);
  assert.deepEqual(restart.settlementHistory(),history);
});
test('an invalid prospective shadow order cannot block official results or persist a fake order',async t=>{
  const {ledger,history,reopen}=await withVerifiedHistory(t),at=T+Q;
  const policy=require('../extension/auto-policy.js'),select=policy.select;
  const mock=t.mock.method(policy,'select',(...args)=>({...select(...args),inputAsOf:iso(at+1000)}));
  const rejected=ledger.observe(input(at),at);mock.mock.restore();
  assert.equal(rejected.status,'recording');assert.equal(current(rejected).entry,null);
  assert.deepEqual(ledger.settlementHistory(),history);
  const restart=reopen();assert.deepEqual(restart.status(at),rejected);
  assert.deepEqual(restart.settlementHistory(),history);
  assert.equal(current(restart.observe(input(at+1000),at+1000)).phase,'resting');
});
test('shadow archive replay rejects a below-floor BUY or out-of-range CLOSE even with prior history',async t=>{
  const {ledger,filePath,reopen}=await withVerifiedHistory(t),at=T+Q;
  ledger.observe(input(at),at);ledger.observe(input(at+1000,{yesBid:58,yesAsk:59}),at+1000);
  ledger.observe(input(at+2000,{yesBid:75,yesAsk:76,p:.1}),at+2000);
  const lines=fs.readFileSync(filePath,'utf8').trimEnd().split('\n'),last=lines.pop();
  for(const [field,strength] of [['entry',6],['exit',0],['exit',11]]){
    const record=JSON.parse(last);record.value[field].strength=strength;
    fs.writeFileSync(filePath,[...lines,JSON.stringify(record),''].join('\n'));
    const damaged=reopen();assert.equal(damaged.status().reason,'archive_unavailable');
    assert.equal(damaged.settlementHistory(),null);
  }
});
test('shadow archive append failures still block until verified replay',async t=>{
  const {ledger,filePath,history,reopen}=await withVerifiedHistory(t);
  const append=fs.appendFileSync;
  const mock=t.mock.method(fs,'appendFileSync',(file,...args)=>{
    if(file===filePath)throw Error('simulated write failure');
    return append(file,...args);
  });
  const result=ledger.observe(input(T+Q),T+Q);mock.mock.restore();
  assert.equal(result.reason,'archive_unavailable');assert.equal(ledger.settlementHistory(),null);
  assert.deepEqual(reopen().settlementHistory(),history);
});
test('early close profit stays separate from a later losing settlement',async t=>{
  const f=fixture(t,{settlementReader:{read:async identity=>settled(identity,f.now,'NO')}});
  f.ledger.observe(input(T,{settlementFee:null}));f.ledger.observe(input(T+1000,{yesBid:58,yesAsk:59,settlementFee:null}),T+1000);
  let s=f.ledger.observe(input(T+2000,{yesBid:75,yesAsk:76,p:.1,action:'WAIT',settlementFee:null}),T+2000);
  assert.equal(current(s).phase,'closed');assert.equal(current(s).exit.fill.priceCents,75);
  f.setNow(Date.parse(input().observation.window.end)+2000);s=await f.ledger.resolvePending();
  assert.equal(s.metrics.settlementLosses,1);assert.equal(s.metrics.profitableRounds,1);assert.equal(s.metrics.grossPnlCents,15);
  assert.equal(s.metrics.feesCents,4);assert.equal(s.metrics.netAfterAllCostsCents,9,'unknown settlement fee is inapplicable after early close');
});
test('archive duplicates replay once, malformed or partial records block instead of resetting',t=>{
  const f=fixture(t);f.ledger.observe(input());const original=fs.readFileSync(f.filePath,'utf8');
  fs.appendFileSync(f.filePath,original);assert.equal(f.reopen().status().rounds.length,1);
  fs.appendFileSync(f.filePath,'{"privateCanary":"never-export"}');const bad=f.reopen().status();assert.equal(bad.status,'blocked');assert.equal(bad.reason,'archive_unavailable');
  assert.doesNotMatch(JSON.stringify(bad),/never-export|privateCanary/);
});
test('restart refuses historical observations rather than filling with hindsight',t=>{
  const f=fixture(t);f.ledger.observe(input());f.ledger.observe({...input(T+1000),jevRunning:false},T+1000);
  const before=fs.readFileSync(f.filePath,'utf8'),restart=f.reopen();
  const s=restart.observe(input(T+500,{yesBid:58,yesAsk:59}),T+500);
  assert.equal(s.status,'blocked');assert.equal(s.reason,'clock_regressed');assert.equal(current(s).entry.fill,null);
  assert.equal(fs.readFileSync(f.filePath,'utf8'),before);
});
test('settlement polling is single flight, persisted backoff is bounded, close prevents late writes',async t=>{
  let release,calls=0;const f=fixture(t,{settlementReader:{read:()=>{calls++;return new Promise(resolve=>{release=resolve;});},close(){}}});
  f.ledger.observe(input());f.setNow(Date.parse(input().observation.window.end)+2000);
  const a=f.ledger.resolvePending(),b=f.ledger.resolvePending();assert.equal(calls,1);
  const before=fs.readFileSync(f.filePath,'utf8');f.ledger.close();release({status:'unknown',reason:'missing'});await Promise.all([a,b]);
  assert.equal(fs.readFileSync(f.filePath,'utf8'),before);
  const restart=f.reopen();await restart.resolvePending();assert.equal(calls,1);
});
test('unverified settlement is retried at most six times and cannot fabricate a payout from BTC',async t=>{
  let calls=0;const f=fixture(t,{settlementReader:{read:async()=>{calls++;return {status:'unknown',spotPrice:100000,privateCanary:'private-secret'};}}});
  f.ledger.observe(input());f.ledger.observe(input(T+1000,{yesBid:58,yesAsk:59}),T+1000);
  const end=Date.parse(input().observation.window.end);f.setNow(end+2000);
  for(let n=0;n<8;n++){await f.ledger.resolvePending();f.setNow(f.now+300000);}
  assert.equal(calls,6);const history=f.ledger.export().history,round=history.find(r=>r.entry?.fill);
  assert.equal(round.phase,'unresolved');assert.equal(round.netAfterAllCostsCents,null);assert.equal(round.settlement,null);
  assert.doesNotMatch(JSON.stringify(history),/spotPrice|privateCanary|private-secret/);
});
test('deadline excludes later quarters, a new session preserves history, unlimited large gaps stay bounded',t=>{
  const f=fixture(t),v={...input(),sessionDeadline:iso(Math.floor(T/Q)*Q+Q)};f.ledger.observe(v);
  const end=Date.parse(v.sessionDeadline);let s=f.ledger.observe({...v,jevRunning:false},end+30*Q);
  assert.equal(s.status,'completed');assert.equal(s.rounds.length,1);assert.equal(s.metrics.completedRounds,1);
  s=f.ledger.observe({...input(end+30*Q+100),sessionId:'next-session',sessionDeadline:null},end+30*Q+100);
  assert.equal(s.status,'recording');assert.equal(s.rounds.length,1);assert.equal(f.ledger.export(end+30*Q+100).history.length,2);
  s=f.ledger.observe({...input(end+10000*Q+100),sessionId:'next-session',sessionDeadline:null,jevRunning:false},end+10000*Q+100);
  assert.equal(s.rounds.length,11);assert.equal(s.metrics.completedRounds,10);assert.ok(f.ledger.export(end+10000*Q+100).history.length<=128);
});
test('one fresh observation at each quarter opening cannot claim continuous ten-round coverage',t=>{
  const f=fixture(t),start=Math.floor(T/Q)*Q;
  for(let n=0;n<10;n++){
    const at=start+n*Q,v=input(at+100,{action:'WAIT'});
    const boundary=JSON.parse(JSON.stringify(v).replaceAll(iso(at+100),iso(at)));
    f.ledger.observe(boundary,at);
  }
  const s=f.ledger.observe({...input(start+10*Q+100,{action:'WAIT'}),jevRunning:false},start+10*Q+100);
  assert.equal(s.metrics.completedRounds,10);assert.equal(s.rounds[0].partialStart,false);
  assert.equal(s.coverageComplete,false);assert.equal(s.tenRoundComplete,false);
  assert.equal(s.rounds[0].coverage.coveredUntil,iso(start+5000));
  assert.equal(f.reopen().status(start+10*Q+100).tenRoundComplete,false);
});
test('overlapping original freshness intervals cover a full quarter and survive compact replay',t=>{
  const f=fixture(t),start=Math.floor(T/Q)*Q;
  for(let at=start;at<start+Q;at+=4000){
    const v=input(at+100,{action:'WAIT'}),boundary=JSON.parse(JSON.stringify(v).replaceAll(iso(at+100),iso(at)));
    f.ledger.observe(boundary,at);
  }
  const s=f.ledger.status(start+Q);assert.equal(s.coverageComplete,true);assert.equal(s.tenRoundComplete,false);
  assert.equal(s.rounds[0].coverage.coveredUntil,iso(start+Q));assert.equal(f.reopen().status(start+Q).coverageComplete,true);
  assert.ok(fs.statSync(f.filePath).size<150000,'coverage updates do not duplicate full terms and decisions');
});
test('new session first accounts for old elapsed gap quarters before replacing its cohort',t=>{
  const f=fixture(t);f.ledger.observe(input(T,{action:'WAIT'}));
  const next=Math.floor(T/Q)*Q+3*Q+100;f.setNow(next);
  const ledger=f.reopen();ledger.observe({...input(next,{action:'WAIT'}),sessionId:'replacement'},next);
  const history=ledger.export(next).history,old=history.filter(r=>r.completed);
  assert.equal(old.length,3);assert.equal(old.reduce((sum,r)=>sum+r.runningCostCents,0),6);
  assert.equal(history.length,4);
});
test('running cost freezes per round, changes prospectively, and missing quarters never borrow a later average',t=>{
  const f=fixture(t);f.ledger.observe(input(T,{action:'WAIT',runningCost:2}));
  assert.equal(current(f.ledger.observe(input(T+1000,{action:'WAIT',runningCost:9}),T+1000)).policy.runningCostPerRoundCents,2);
  const next=Math.floor(T/Q)*Q+2*Q+100,s=f.ledger.observe(input(next,{action:'WAIT',runningCost:5}),next);
  assert.equal(current(s).policy.runningCostPerRoundCents,5);assert.equal(current(s).policy.runningCostEstimate.source,'previous-three-completed-rounds');
  assert.equal(s.rounds[1].policy.runningCostPerRoundCents,2);assert.equal(s.rounds[1].policy.runningCostEstimate.source,'user-baseline-per-round');
  assert.equal(s.metrics.runningCostCents,4);assert.deepEqual(f.reopen().status(next),s);
});


test('VR3 compatibility preserves persisted v2 cohort terms without reselecting its entries',t=>{
  const f=fixture(t);f.ledger.observe(input());
  const hash=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const rows=fs.readFileSync(f.filePath,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
  const cohort=rows.find(row=>row.type==='cohort').value;
  cohort.sessionKey=hash(['session','public-session','ev-entry-action-v2']);cohort.id=hash([cohort.sessionKey,cohort.startedAt]);
  for(const {type,value} of rows){
    value.policy.id='ev-entry-action-v2';
    if(type==='round'){value.cohortId=cohort.id;value.id=hash([cohort.id,value.start]);}
  }
  const saved=rows.map(row=>JSON.stringify(row)+'\n').join('');
  fs.writeFileSync(f.filePath,saved);const reopened=f.reopen(),before=reopened.status(T);
  assert.equal(before.status,'recording');assert.equal(current(before).policy.id,'ev-entry-action-v2');
  const next=reopened.observe(input(T+Q),T+Q);assert.equal(next.status,'recording');assert.equal(current(next).policy.id,'ev-entry-action-v3');
  assert.notEqual(current(next).cohortId,current(before).cohortId);assert.ok(fs.readFileSync(f.filePath,'utf8').startsWith(saved));
});

test('VR2 compatibility reopens immutable v1 records and starts a distinct v3 cohort without replaying old selection',t=>{
  // Generated by the original ac30fe7 writer; CI needs no historical Git objects.
  const f=fixture(t),saved=fs.readFileSync(path.join(__dirname,'fixtures/legacy-shadow-v1.jsonl'),'utf8').replace(/\r\n/g,'\n');
  assert.equal(require('node:crypto').createHash('sha256').update(saved).digest('hex'),'586ad395c06e588f60bb97160c8ac6c49bbec7378d7fafc3ad6749b816828918');
  fs.writeFileSync(f.filePath,saved);
  const reopened=f.reopen(),before=reopened.status(T);assert.equal(current(before).entry.strength,8);
  assert.equal(before.status,'recording');assert.deepEqual(f.reopen().status(T),before);
  const pausedAt=T+Q,paused=reopened.observe({...input(pausedAt),jevRunning:false,observerRunning:false},pausedAt);
  assert.equal(fs.readFileSync(f.filePath,'utf8'),saved);assert.equal(paused.policy.id,'price-aware-action-v1');
  assert.deepEqual([...new Set(paused.rounds.map(r=>r.policy.id))],['price-aware-action-v1']);
  const nextAt=pausedAt+1000,next=reopened.observe(input(nextAt),nextAt);assert.equal(next.status,'recording');assert.equal(next.policy.id,'ev-entry-action-v3');
  assert.equal(next.policy.version,1);assert.notEqual(current(next).cohortId,current(before).cohortId);assert.equal(current(next).entry.strength,7);
  assert.equal(fs.readFileSync(f.filePath,'utf8').startsWith(saved),true);assert.equal(current(before).policy.id,'price-aware-action-v1');
  f.setNow(nextAt);assert.deepEqual(f.reopen().status(nextAt),next);
  const future=path.join(path.dirname(f.filePath),'future.shadow.jsonl');fs.writeFileSync(future,saved.replaceAll('price-aware-action-v1','unknown-future-policy'));
  assert.equal(createShadowLedger({filePath:future,now:()=>T}).status(T).reason,'archive_unavailable');
});
