'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createHistory} = require('../companion/market-context.cjs');
const {createProviderSession} = require('../companion/provider-session.cjs');
const Market = require('../extension/market.js');
const Records = require('../extension/public-records.js');
const Policy = require('../extension/auto-policy.js');
const Proposals = require('../extension/proposals.js');
const Auto = require('../extension/auto-session.js');

const start = Date.parse('2026-11-14T23:30:00Z');
const iso = value => new Date(value).toISOString();
const title = 'BTC 15 min · 6:30–6:45 PM EST';
const rule = "If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
const terms = Market.parseAbout('Will the price of Bitcoin be at or above the $100.00 target price? '+rule,title,null);
const sourceUrl = 'https://robinhood.com/events/chart-weight-fixture';
const instrumentId = '22222222-2222-4222-8222-222222222222';

function market(offset,side='YES',quoteState='active') {
  const now = start+offset, at = iso(now);
  const health = {sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const spot = {price:'$101.00',observedAt:at,...health};
  const quoteEvidence = {kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId,symbol:'KXBTC15M-26NOV141845-45',sourceUrl,
    roundKey:Market.roundKey(terms.window,terms.threshold,sourceUrl),quoteState,
    eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',
    sourceUpdatedAt:at,receivedAt:at,validatedAt:at,identityVerifiedAt:at,metadataReceivedAt:at};
  const observation = Records.sanitizeObservation({title,sourceUrl,terms,window:terms.window,observedAt:at,
    exchangeContractId:instrumentId,sourceHealth:health,spotContext:spot,
    acquisition:{generation:'chart',cycleId:1,status:'paired',capturedAt:at,eventReadAt:at,spotReadAt:at},
    pairs:['YES','NO'].map(value=>({side:value,threshold:'100.00',condition:'or above',observedAt:at,
      provenance:'companion-public-book',quoteEvidence,bid:value===side?35:63,ask:value===side?36:64}))});
  const btcCycleStats = {side,secondsLeft:Math.ceil((900000-offset)/5000)*5,
    winCount:672,crossCount:672,winPercent:68,crossPercent:90};
  const forecast = {kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-fixture',modelAction:'WAIT',strength:4,
    probabilityYes:side==='YES'?.32:.68,roundKey:observation.roundKey,contractFingerprint:Records.contractFingerprint(observation),
    inputFingerprint:Records.marketFingerprint(observation,spot),inputObservation:observation,inputAsOf:at,expiresAt:iso(now+5000),
    btcCycleStats};
  return {now,forecast,observation,spot,btcCycleStats,running:true,position:{state:'none'}};
}

function buy(model,side) {
  return model.sides[side].find(value=>value.action==='BUY');
}

test('chart weights taper by input milliseconds, use the side complement, and cap after blending',()=>{
  for (const side of ['YES','NO']) {
    for (const [offset,expected] of [[29999,.32],[30000,.5],[30001,.499999793103],
      [465000,.41],[870000,.326206896552],[870001,.32]]) {
      const f = market(offset,side);
      const actual = buy(Policy.buildScenarios(f,f.now),side);
      assert.equal(actual.probability,expected,side+' '+offset);
    }
  }
  const f = market(30000);
  f.forecast.probabilityYes = .8;
  f.btcCycleStats.winPercent = 0;
  const model = Policy.buildScenarios({...f,executionBook:{scope:'app-owned-entry'}},f.now);
  assert.equal(buy(model,'YES').probability,.4);
  assert.equal(buy(model,'NO').probability,.5);
  assert.equal(f.forecast.probabilityYes,.8);
});

function exactStats(f,winHits,crossHits=337){
  Object.assign(f.btcCycleStats,{winHits,crossHits,winPercent:100*winHits/672,crossPercent:100*crossHits/672});
  return f;
}

test('exact hit ratios weight YES and NO symmetrically without rounding across EV 6',()=>{
  for(const side of ['YES','NO'])for(const [winHits,expectedScore] of [[456,5],[457,6],[535,6]]){
    const f=exactStats(market(30000,side),winHits);
    const proposal=buy(Policy.buildScenarios({...f,entryMode:'manual'},f.now),side);
    const probability=Number((.16+winHits/1344).toFixed(12));
    assert.equal(proposal.probability,probability,side+' '+winHits);
    const {numerator,denominator}=proposal.probabilityRatio;
    assert.equal(BigInt(numerator)*33600n,BigInt(denominator)*(5376n+25n*BigInt(winHits)));
    assert.equal(proposal.strength,expectedScore);
    const auto=buy(Policy.buildScenarios({...f,entryMode:'auto',threshold:6},f.now),side);
    assert.equal(auto.reasons.includes('strength_below_entry_threshold'),expectedScore<6);
    if(winHits===535){
      const capped=buy(Policy.buildScenarios({...f,executionBook:{scope:'app-owned-entry'}},f.now),side);
      assert.equal(capped.probability,.5);
    }
  }
});

test('incomplete, inconsistent, and expired exact chart evidence falls back to the unblended forecast',()=>{
  for(const side of ['YES','NO']){
    for(const mutate of [
      stats=>{delete stats.crossHits;},stats=>{stats.winHits=673;},
      stats=>{stats.crossCount=671;},stats=>{stats.winPercent=80;},stats=>{stats.crossHits=337.5;}
    ]){
      const f=exactStats(market(34000,side),535);
      mutate(f.btcCycleStats);
      assert.equal(buy(Policy.buildScenarios(f,f.now),side).probability,.32);
    }
    const f=exactStats(market(34000,side),535);
    assert.equal(buy(Policy.buildScenarios(f,f.now+1000),side).probability,.32,'the 5-second point expired before the quote');
  }
});

test('missing, preview, expired input evidence and malformed points use the original Jev probability',()=>{
  for (const mutate of [
    f=>{delete f.forecast.btcCycleStats;},
    f=>{f.btcCycleStats.secondsLeft=450;},
    f=>{f.btcCycleStats.side=null;},
    f=>{f.btcCycleStats.winCount=671;},
    f=>{f.btcCycleStats.winPercent=101;},
    f=>{f.btcCycleStats.crossPercent=null;},
    f=>{f.forecast.inputObservation={...f.observation,terms:{...f.observation.terms,condition:'different contract rule'}};},
    f=>{f.forecast.inputObservation={...f.observation,sourceHealth:{...f.observation.sourceHealth,sourceStatus:'stale'}};}
  ]) {
    const f = market(30000);
    f.forecast.probabilityYes = .321234567891234;
    mutate(f);
    assert.equal(buy(Policy.buildScenarios(f,f.now),'YES').probability,.321234567891234);
  }
  const f = market(30000);
  f.forecast.roundKey='prior-round';
  assert.equal(buy(Policy.buildScenarios(f,f.now),'YES').probability,null);
});

test('entry scoring uses the same exact fraction for valuation and review at zero and ten cents',()=>{
  for (const side of ['YES','NO']) {
    for (const [raw,net,score] of [[.119999999998,-.0000000001,4],[.12,0,5],
      [.120000000002,.0000000001,5],[.319999999998,9.9999999999,5],[.32,10,6],[.320000000002,10.0000000001,6]]) {
      const f = market(30000,side);
      f.forecast.probabilityYes = side==='YES'?raw:Number((1-raw).toFixed(12));
      const proposal = buy(Policy.buildScenarios({...f,entryMode:'manual'},f.now),side);
      assert.equal(proposal.entryTradingNetCents,net);
      assert.equal(proposal.strength,score);
      assert.equal(proposal.eligible,net>0);
      assert.equal(Policy.marginalValue({action:'BUY',quantity:1,priceCents:36,probability:proposal.probability,
        probabilityRatio:JSON.parse(JSON.stringify(proposal.probabilityRatio)),feesCents:2,reserveCents:2}),net);
    }
  }
});

async function acceptedForecast(f,t,expectChart=true) {
  const archives=[], sent=[];
  const history=createHistory();
  const provider=createProviderSession({now:()=>f.now,requireLive:true,
    getContext:settings=>({...history.packet(f.observation,f.spot,f.now,settings),btcCycleStats:f.btcCycleStats}),
    getEligibility:()=>({state:'none',hold:false}),appendForecast:record=>archives.push(structuredClone(record)),
    fetchImpl:async(_url,{body})=>{
      sent.push(JSON.parse(body));
      return Response.json({model:'typesafe/jev-fixture',usage:{cost:0},answers:{
        action:{type:'choice',choice:'WAIT',confidence:1,probabilities:{WAIT:1,YES:0,NO:0}},
        settlement_yes:{type:'noul',noul:f.forecast.probabilityYes},strength:{type:'score',score:3,confidence:1,
          probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,Number(i===3)]))}
      }});
    }});
  t.after(()=>provider.stop());
  provider.configure({key:'synthetic-test-fixture',commandId:1});
  provider.control({action:'start',commandId:2});
  assert.equal((await provider.tick()).status,'forecast_recorded');
  const status=provider.status();
  assert.equal(status.estimateValidity.forecastCurrent,true);
  assert.equal(status.lastForecast.probabilityYes,f.forecast.probabilityYes);
  assert.equal(archives.length,1);
  assert.equal(sent.length,1);
  assert.equal(archives[0].forecast.btcCycleStats,undefined);
  assert.deepEqual(status.lastForecast.btcCycleStats,sent[0].state.btcCycleStats);
  assert.equal(Boolean(status.lastForecast.btcCycleStats),expectChart);
  return JSON.parse(JSON.stringify(status)).lastForecast;
}

function proposalArgs(f,forecast,mode) {
  const binding={tabId:1,documentId:'fixture',collectorCommandId:1,roundKey:f.observation.roundKey,
    sourceUrl,contractFingerprint:Records.contractFingerprint(f.observation)};
  const privateContext={observedAt:iso(f.now),binding,position:{state:'none'},
    orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,
      pendingCloseQuantity:0,filledCloseQuantity:0}};
  return {...f,forecast,entryMode:mode,threshold:6,privateContext,entry:{state:'none',hold:false},tabId:1,collectorCommandId:1};
}

async function runAuto(args,proposal,minRating,fee,finishAt) {
  const snapshot=args.privateContext, binding=snapshot.binding;
  let now=args.now;
  const events=[];
  const context={ready:true,reason:null,sessionId:'fixture',roundKey:binding.roundKey,roundEnd:args.observation.window.end,
    sessionDeadline:args.observation.window.end,elapsedRounds:1,roundLimit:1,sizingFingerprint:proposal.sizing.settingsFingerprint,
    proposals:[proposal],privateReply:{snapshot,order:{kind:'IDLE'},status:{kind:'OFF'}}};
  const engine=Auto.create({now:()=>now,read:async()=>structuredClone(context),request:async(event,p)=>{
    events.push(event);
    if(event==='PREPARE'){
      context.privateReply.order={kind:'REVIEW_READY',review:{id:'review',verified:true,
        binding,action:p.action,side:p.side,quantity:p.quantity,limitCents:p.limits.recommendedCents,feesCents:fee,
        timeInForce:'Good till date',expiration:'End of event',preparedAt:iso(now)}};
      if(finishAt!==undefined){
        now=finishAt;
        context.proposals=[buy(Proposals.build(args,now),p.side)];
      }
    }
    if(event==='COMMIT')context.privateReply.order={kind:'FILLED'};
    return structuredClone(context.privateReply);
  }});
  await engine.arm({maxSpendCents:100,maxContracts:1,maxOrders:1,minRating,roundLimit:1,runningCostCentsPerOrder:0});
  await engine.tick();
  return events;
}

test('a retained forecast uses its original weight until the next checkpoint, then raw Jev',()=>{
  for(const side of ['YES','NO']){
    const f=market(59000,side);
    const first=buy(Policy.buildScenarios(f,f.now),side);
    const before=buy(Policy.buildScenarios(f,f.now+999),side);
    const after=buy(Policy.buildScenarios(f,f.now+1000),side);
    assert.equal(first.probability,.494);
    assert.equal(before.probability,first.probability);
    assert.equal(before.id,first.id);
    assert.equal(before.expiresAt,iso(f.now+1000));
    assert.equal(after.probability,.32);
    assert.equal(after.expiresAt,f.forecast.expiresAt);
    assert.notEqual(after.id,before.id);
    assert.equal(Policy.publicEligible(before,{minRating:5},f.now+1000),false);
    const newGeneration={...f.observation,acquisition:{...f.observation.acquisition,generation:'other'}};
    assert.equal(buy(Policy.buildScenarios({...f,observation:newGeneration},f.now),side).probability,.32);
  }
});

test('both Manual and Auto stop using a weighted 30-second point at the next millisecond',async()=>{
  for(const side of ['YES','NO']){
    const f=market(870000,side);
    f.forecast.probabilityYes=side==='YES'?.395:.605;
    f.btcCycleStats.winPercent=100;
    const next=f.now+1;
    const manualArgs=proposalArgs(f,f.forecast,'manual');
    const weighted=buy(Proposals.build(manualArgs,f.now),side);
    const fallback=buy(Proposals.build(manualArgs,next),side);
    assert.equal(weighted.probability,.405431034483);
    assert.equal(weighted.validUntil,next);
    assert.equal(Proposals.manualEntryDecision(weighted,f.now).eligible,true);
    assert.equal(Proposals.manualEntryDecision(weighted,next).eligible,false);
    assert.equal(fallback.probability,.395);
    assert.equal(fallback.entryTradingNetCents,-.5);
    assert.equal(Proposals.manualEntryDecision(fallback,next).eligible,false);
    const autoArgs={...proposalArgs(f,f.forecast,'auto'),threshold:5};
    const proposal=buy(Proposals.build(autoArgs,f.now),side);
    assert.deepEqual(await runAuto(autoArgs,proposal,5,2),['PREPARE','COMMIT']);
    const late=await runAuto(autoArgs,proposal,5,2,next);
    assert.equal(late[0],'PREPARE');
    assert.equal(late.includes('COMMIT'),false);
  }
});

test('rounding a display at 0¢ or 10¢ never promotes either Buy, including at Auto Review',async()=>{
  for(const side of ['YES','NO']){
    const f=market(30000,side);
    const setRaw=value=>{f.forecast.probabilityYes=side==='YES'?value:Number((1-value).toFixed(15));};
    const candidate=mode=>buy(Proposals.build({...proposalArgs(f,f.forecast,mode),threshold:6},f.now),side);
    setRaw(.1199999999995);
    const belowZero=candidate('manual');
    assert.equal(belowZero.probability,.4);
    assert.equal(belowZero.entryTradingNetCents,-.000000000025);
    assert.equal(belowZero.strength,4);
    assert.equal(Proposals.manualEntryDecision(belowZero,f.now).eligible,false);
    setRaw(.1200000000005);
    const manualArgs=proposalArgs(f,f.forecast,'manual');
    manualArgs.privateContext.binding={...manualArgs.privateContext.binding,side,mode:'BUY'};
    manualArgs.privateContext.ticket={verified:true,quantity:1,limitCents:36,feesCents:2.00000000005};
    const reviewed=buy(Proposals.build(manualArgs,f.now),side);
    assert.equal(reviewed.entryTradingNetCents,.000000000025);
    assert.equal(reviewed.reviewedTradingNetCents,-.000000000025);
    assert.equal(Proposals.manualEntryDecision(reviewed,f.now).eligible,false);
    setRaw(.3199999999995);
    const belowTen=candidate('manual');
    assert.equal(belowTen.probability,.5);
    assert.equal(belowTen.entryTradingNetCents,9.999999999975);
    assert.equal(belowTen.strength,5);
    assert.equal(Proposals.manualEntryDecision(belowTen,f.now).eligible,true);
    const autoArgs=proposalArgs(f,f.forecast,'auto');
    assert.deepEqual(await runAuto(autoArgs,candidate('auto'),6,2),[]);
    setRaw(.3200000000005);
    const aboveTen=candidate('auto');
    assert.equal(aboveTen.strength,6);
    assert.deepEqual(await runAuto(autoArgs,aboveTen,6,2),['PREPARE','COMMIT']);
    const extraFee=await runAuto(autoArgs,aboveTen,6,2.00000000005);
    assert.equal(extraFee[0],'PREPARE');
    assert.equal(extraFee.includes('COMMIT'),false);
  }
});

test('malformed or inconsistent exact fractions fail review and public eligibility',()=>{
  const f=market(30000), proposal=buy(Policy.buildScenarios(f,f.now),'YES');
  assert.ok(Object.isFrozen(proposal.probabilityRatio));
  for(const ratio of [null,[],{numerator:'-1',denominator:'2'},{numerator:'01',denominator:'2'},
    {numerator:'1',denominator:'0'},{numerator:'3',denominator:'2'},{numerator:'3',denominator:'4'},
    {numerator:'1',denominator:'9'.repeat(337)},{numerator:'1',denominator:'2',extra:true}]){
    assert.equal(Policy.marginalValue({action:'BUY',quantity:1,priceCents:36,probability:.5,probabilityRatio:ratio,feesCents:4}),null);
    assert.equal(Policy.publicEligible({...proposal,probabilityRatio:ratio},{minRating:6},f.now),false);
  }
  delete f.forecast.btcCycleStats;
  assert.equal(Object.hasOwn(buy(Policy.buildScenarios(f,f.now),'YES'),'probabilityRatio'),false);
});

test('accepted provider status feeds Manual, Auto Review and inactive quote advisory for each side',async t=>{
  for (const side of ['YES','NO']) {
    const f=market(30000,side), forecast=await acceptedForecast(f,t);
    const manualArgs=proposalArgs(f,forecast,'manual');
    let proposal=buy(Proposals.build({...manualArgs,threshold:8},f.now),side);
    assert.equal(Proposals.manualEntryDecision(proposal,f.now).eligible,true);
    assert.equal(proposal.strength,6);
    assert.equal(proposal.probability,.5);
    assert.equal(proposal.entryTradingNetCents,10);

    const autoArgs=proposalArgs(f,forecast,'auto');
    proposal=buy(Proposals.build(autoArgs,f.now),side);
    assert.deepEqual(await runAuto(autoArgs,proposal,6,2),['PREPARE','COMMIT']);
    assert.deepEqual(await runAuto(autoArgs,proposal,7,2),[]);
    assert.equal((await runAuto(autoArgs,proposal,6,2.01)).includes('COMMIT'),false);

    const inactive=market(30000,side,'inactive');
    const advisory=buy(Proposals.ratings({...inactive,forecast},f.now),side);
    assert.equal(advisory.inactiveAdvisory,true);
    assert.equal(advisory.probability,.5);
    assert.equal(advisory.entryTradingNetCents,10);
    assert.equal(advisory.strength,6);
    assert.equal(advisory.eligible,false);
    assert.equal(advisory.limits,null);
  }
});

test('provider accepts an ordinary forecast outside the chart checkpoint window',async t=>{
  for(const offset of [29000,30000,875000]){
    const f=market(offset);
    if(offset===30000) f.btcCycleStats.winCount=671;
    const forecast=await acceptedForecast(f,t,false);
    assert.equal(buy(Policy.buildScenarios({...f,forecast},f.now),'YES').probability,.32);
  }
});
