'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Auto = require('../extension/auto-session.js');
const Proposals = require('../extension/proposals.js');
const Market = require('../extension/market.js');
const Public = require('../extension/public-records.js');
const Sizing = require('../extension/order-sizing.js');
const Execution = require('../extension/own-execution.js');
const core = require('../extension/own-orders.js');
const receipts = require('../extension/own-order-receipt.js');

const start = Date.parse('2026-11-14T23:30:00Z'), quarter = 900000;
const iso = t => new Date(t).toISOString();
const sizes = Sizing.fingerprint();
const times = ['6:30','6:45','7:00','7:15','7:30','7:45','8:00','8:15','8:30','8:45','9:00'];

const netByEv = {6:10,7:20,8:25,9:30,10:35};
const askFor = score => 46 - netByEv[score];
function inputs(t, side, score, minimum) {
  const ask = askFor(minimum);
  const i = Math.floor((t - start) / quarter), at = iso(t);
  const begin = times[i], end = times[i+1], title = 'BTC 15 min · '+begin+'–'+end+' PM EST';
  const sourceUrl = 'https://robinhood.com/events/synthetic-parity-'+i;
  const terms = Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? "+
    "If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+end+" PM EST on Nov 14, 2026 "+
    "is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before "+begin+
    " PM EST on November 14, 2026, then the market resolves to Yes.", title, null);
  const sourceHealth = {sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const spot = {price:'$101.00',observedAt:at,...sourceHealth};
  const observation = Public.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:at,sourceHealth,
    acquisition:{generation:'synthetic',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
    pairs:['YES','NO'].map(name => ({side:name,threshold:'100.00',condition:'or above',
      bid:name===side?ask-4:100-ask,ask:name===side?ask:104-ask}))});
  const roundKey = observation.roundKey, contractFingerprint = Public.contractFingerprint(observation);
  const binding = {tabId:1,collectorCommandId:1,documentId:'doc-'+i,roundKey,sourceUrl,contractFingerprint};
  const probability = score===minimum?50:49;
  const forecast = {kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'WAIT',
    probabilityYes:(side==='YES'?probability:100-probability)/100,strength:5,inputAsOf:at,
    expiresAt:iso(Math.min(t+30000,Date.parse(terms.window.end))),inputObservation:{...observation,spotContext:spot},
    roundKey,inputFingerprint:Public.marketFingerprint(observation,spot)};
  return {binding,observation,spot,forecast};
}

async function fixture(rounds, side, minRating, delayed, replyGate = null) {
  const deadline = start + rounds*quarter;
  const limits = {maxSpendCents:500,maxContracts:rounds,maxOrders:rounds,maxContractsPerCycle:1,
    maxPriceCents:70,minRating,roundLimit:rounds,runningCostCentsPerOrder:0};
  const clock = {t:start,score:minRating-1,outage:false};
  const now = () => clock.t;
  let journal = null, order = {kind:'IDLE'}, permit, review, submittedAt;
  const storage = {read:async()=>structuredClone(journal),write:async value=>{journal=structuredClone(value);}};
  const ledger = Execution.create({storage,core,receipts,now,noKnownLegacyOwnUnresolved:()=>true});
  await ledger.enrollDeclaredPool({declared:true,ledgerId:'synthetic',accountScope:'profile',declaredCapCents:500});
  await ledger.beginRun({runId:'run',mode:'auto',maxSpendCents:500,maxContractsPerCycle:1,
    maxPriceCents:70,quantitySettingsFingerprint:sizes});

  const events = [], broker = [], completions = [], errors = [];
  async function read() {
    const t = now(), {binding,observation,spot,forecast} = inputs(t,side,clock.score,minRating);
    const book = await ledger.readBook(binding,null,{includeHistory:true});
    const {ownPosition:position,ownOrders:orders} = book.currentRound;
    const snapshot = {binding,position,orders,observedAt:iso(t)};
    const args = {forecast,observation,spot,privateContext:snapshot,executionBook:book,tabId:1,
      collectorCommandId:1,running:true,jevRunning:true,sessionDeadline:iso(deadline),
      preparedReview:order.review,entry:{state:'none',hold:false}};
    const model = Proposals.build({...args,threshold:1},t);
    return {sessionId:iso(start),sessionDeadline:iso(deadline),roundLimit:rounds,
      elapsedRounds:1+Math.floor((t-start)/quarter),roundKey:binding.roundKey,roundEnd:observation.window.end,
      sizingFingerprint:sizes,ready:!clock.outage,reason:clock.outage?'fresh_observed_quotes_required':null,
      dataRecoveryPending:clock.outage,proposals:Object.values(model.sides).flat(),
      privateReply:{snapshot,executionBook:book,order,status:{kind:'OFF'}},args};
  }
  async function record(status, sequence) {
    const t = now(), filledQuantity = status==='FILLED'?1:0, id = 'synthetic-order';
    const {documentId,collectorCommandId,contractFingerprint} = review.binding;
    const binding = {documentId,collectorCommandId,generation:1};
    const receipt = {attemptId:permit.attemptId,brokerOrderId:id,accountScope:'profile',
      contractFingerprint,reviewFingerprint:review.fingerprint,receiptSequence:sequence,status,
      filledQuantity,remainingQuantity:1-filledQuantity,ownership:'native-submit-correlated',
      observedAt:t,receivedAt:t,sourceUpdatedAt:t,feeCents:2,feeUnit:'cents'};
    const proof = {adapterId:'native-dom-v1',requestId:sequence===1?'submit':'read',
      kind:sequence===1?'submit_ack':'own_order_read',binding,requestStartedAt:sequence===1?submittedAt:t,
      observedAt:t,receivedAt:t};
    const book = await ledger.recordNativeOutcome(permit.attemptId,
      {kind:sequence===1?'receipt':'read',permit,receipt,proof,currentBinding:binding});
    assert.equal(book.state,'ready',book.reason);
    order = {kind:status,result:{id,status,filledQuantity,side:review.side,action:'BUY',quantity:1,limitCents:review.limitCents}};
  }
  async function request(event, p, extra) {
    events.push(event);
    if (event==='PAUSE') return {order:{kind:'PAUSED'}};
    const {binding,observation} = inputs(now(),side,clock.score,minRating);
    if (event==='PREPARE') {
      review = {id:'review',fingerprint:'fingerprint',verified:true,binding,action:p.action,side:p.side,
        quantity:p.quantity,limitCents:p.limits.recommendedCents,feesCents:2,timeInForce:'Good till date',
        expiration:observation.window.end,preparedAt:iso(now())};
      order = {kind:'REVIEW_READY',review};
    } else {
      assert.equal(event,'COMMIT');
      assert.equal(extra.reviewId,review.id);
      submittedAt = now();
      permit = await ledger.reserveForCommit(review,{runId:'run',attemptId:'attempt',adapterId:'native-dom-v1',
        submitRequestId:'submit',quantitySettingsFingerprint:sizes,binding:{...binding,generation:1},
        marketWindow:observation.window,expiresAt:now()+2000,isCurrent:()=>true});
      assert.equal(ledger.claimPermit(permit),permit);
      broker.push([p.action,p.side,p.quantity,p.limits.recommendedCents,p.roundKey,now()]);
      await record(delayed?'PENDING':'FILLED',1);
    }
    const reply = (await read()).privateReply;
    if (event==='COMMIT' && replyGate) await replyGate();
    return reply;
  }
  const engine = Auto.create({now,read,executionPolicy:'buy_hold',receiptStage:ledger.receiptStage,
    request:async (...args)=>{try{return await request(...args);}catch(e){errors.push(e);throw e;}},
    onComplete:()=>completions.push(now())});
  async function tick() {
    const [first,second] = await Promise.all([engine.tick(),engine.tick()]);
    if (errors.length) throw errors[0];
    assert.deepEqual(second,first);
    return first;
  }
  return {engine,limits,clock,deadline,tick,read,events,broker,completions,fill:()=>record('FILLED',2)};
}

async function compare(f, side, score, threshold) {
  const {args,proposals,roundKey} = await f.read();
  const manualBook = {...args.executionBook,activeRun:{...args.executionBook.activeRun,mode:'manual'}};
  for (const minimum of [threshold-1,threshold]) {
    const manual = Proposals.build({...args,entryMode:'manual',executionBook:manualBook,threshold:minimum},f.clock.t);
    for (const name of ['YES','NO']) {
      const decision = Proposals.manualEntryDecision(manual.sides[name][0],f.clock.t);
      const auto = Proposals.entryDecision(proposals.find(p=>p.side===name),minimum,f.clock.t);
      assert.equal(auto.baseEligible,decision.baseEligible);
      assert.equal(decision.baseEligible,name===side,decision.reasons.join(','));
      assert.equal(decision.eligible,name===side);
      assert.equal(manual.sides[name][0].eligible,decision.eligible);
      assert.equal(auto.eligible,decision.eligible && score>=minimum);
      if (name===side) {
        assert.equal(decision.score,score);
        assert.equal(decision.limitCents,askFor(threshold));
        assert.equal(decision.requiredCents,askFor(threshold)+2);
      }
    }
  }
  return roundKey;
}

for (const rounds of [3,5,10]) for (const threshold of rounds===3?[6,7,8,9,10]:[8,9,10]) for (const side of ['YES','NO'])
for (const delayed of [false,true]) {
  test('Auto '+rounds+' '+side+' EV '+(threshold-1)+' vs '+threshold+(delayed?' pending across outage':' immediate fill'),async()=>{
    const f = await fixture(rounds,side,threshold,delayed);
    const {clock,engine,tick,deadline} = f;
    clock.score = threshold;
    assert.equal((await tick()).state,'disarmed');
    assert.deepEqual(f.events,[]);
    clock.score = threshold-1;
    assert.equal((await engine.arm(f.limits)).state,'armed');
    for (let i=0;i<rounds;i++) {
      clock.t = start+i*quarter+30000;
      const s = await tick();
      assert.equal(s.progress.elapsedRounds,i+1);
      assert.equal(s.entryEvaluation.selectedSide,null);
      const blocker = 'strength_below_entry_threshold';
      assert.deepEqual(s.entryEvaluation.sides[side],{score:threshold-1,blocker});
    }
    await compare(f,side,threshold-1,threshold);
    assert.deepEqual(f.events,[]);
    clock.score = threshold;
    clock.t += 10000;
    const key = await compare(f,side,threshold,threshold);
    const expected = [['BUY',side,1,askFor(threshold),key,clock.t]];
    const bought = await tick();
    assert.equal(bought.entryEvaluation.selectedSide,side);
    assert.deepEqual(bought.entryEvaluation.sides[side],{score:threshold,blocker:null});
    assert.equal(bought.lastReceipt,delayed?'pending_receipt':'filled_receipt');
    assert.deepEqual(f.broker,expected);
    if (delayed) {
      clock.t += 1000;
      assert.equal((await tick()).reason,'order_pending');
      assert.equal((await f.read()).privateReply.executionBook.currentRound.ownPosition.state,'none');
      clock.outage = true;
      clock.t += 5000;
      const paused = await tick();
      assert.equal(paused.reason,'source_recovery_wait');
      assert.equal(paused.recoveryPending,true);
      clock.t += 30000;
      await f.fill();
      const waiting = await tick();
      assert.equal(waiting.lastReceipt,'filled_receipt');
      assert.equal(waiting.state,'paused');
      clock.outage = false;
    }
    for (const t of [clock.t+1000,clock.t+2000,deadline-1000]) {
      clock.t = t;
      const held = await tick();
      assert.equal(held.reason,'holding_to_settlement');
      assert.equal(held.lastReceipt,'filled_receipt');
      assert.equal(held.progress.submittedOrders,1);
      assert.equal(held.progress.contracts,1);
    }
    const book = (await f.read()).privateReply.executionBook;
    assert.deepEqual(book.currentRound.ownPosition,{state:'held',side,quantity:1});
    assert.equal(book.budget.debitedCents,askFor(threshold)+2);
    assert.equal(book.budget.reservedCents,0);
    clock.t = deadline;
    const stop = await tick();
    assert.equal(stop.state,'completed');
    assert.equal(stop.reason,'round_limit_reached');
    clock.t += 10000;
    assert.equal((await tick()).state,'completed');
    assert.deepEqual(f.completions,[deadline]);
    assert.deepEqual(f.events.filter(e=>e!=='PAUSE'),['PREPARE','COMMIT']);
    assert.deepEqual(f.broker,expected);
  });
}

for (const rounds of [3,5,10]) for (const outage of [false,true]) {
  test('Auto '+rounds+' stops at zero with a delayed COMMIT reply, outage='+outage,async()=>{
    const sent = Promise.withResolvers(), release = Promise.withResolvers();
    const f = await fixture(rounds,'NO',9,false,()=>{sent.resolve();return release.promise;});
    const {clock,engine,deadline} = f;
    assert.equal((await engine.arm(f.limits)).state,'armed');
    clock.t = deadline-1000;
    clock.score = 9;
    const key = await compare(f,'NO',9,9);
    const inFlight = f.tick();
    await Promise.race([sent.promise,inFlight.then(()=>assert.fail('COMMIT never reached broker'))]);
    const overlap = engine.tick();
    assert.equal(engine.status().state,'submitting');
    if (outage) {
      const paused = engine.pauseRecovery();
      assert.equal(paused.reason,'execution_uncertain');
      assert.equal(paused.recoveryPending,false);
    }
    clock.t = deadline;
    const atZero = engine.tick();
    const zero = engine.status();
    assert.equal(zero.state,'completed');
    assert.equal(zero.reason,outage?'execution_uncertain':'round_limit_reached');
    assert.equal(zero.progress.reservedCents,askFor(9)+4);
    await atZero;
    assert.deepEqual(f.completions,[deadline]);
    release.resolve();
    await Promise.all([inFlight,overlap,atZero]);
    const stop = await f.tick();
    assert.equal(stop.state,'completed');
    assert.equal(stop.lastReceipt,'filled_receipt');
    assert.equal(stop.reason,outage?'execution_uncertain':'round_limit_reached');
    assert.equal(stop.progress.spentCents,askFor(9)+4);
    assert.equal(stop.progress.submittedOrders,1);
    assert.equal(stop.progress.reservedCents,0);
    assert.deepEqual(f.completions,[deadline]);
    assert.deepEqual(f.events.filter(e=>e!=='PAUSE'),['PREPARE','COMMIT']);
    assert.deepEqual(f.broker,[['BUY','NO',1,askFor(9),key,deadline-1000]]);
  });
}
