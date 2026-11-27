'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Observer=require('../scripts/rollover-soak.cjs');
const {plan,planFromProvider,providerFrame,readSample,sessionMatches,forecastCurrent,sameSource,createTracker,summarize}=require('../scripts/jev-round-soak.cjs');
const Market=require('../extension/market.js');
const Q=Observer.QUARTER,BASE=Date.parse('2026-01-01T00:00:00.000Z'),iso=value=>new Date(value).toISOString();
const TARGET=plan(BASE+Q-1000,5),ID='11111111-1111-4111-8111-111111111111';
function publicInput(now,target=TARGET){
  const begin=Math.floor(now/Q)*Q,at=iso(now-10),window={start:iso(begin),end:iso(begin+Q)};
  const eventUrl='https://robinhood.com/events/synthetic-'+begin,threshold='100.00',roundKey=Market.roundKey(window,threshold,eventUrl);
  const source={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const evidence={kind:'companion-public-book',eventId:ID,instrumentId:ID,symbol:'KXBTC15M-SYNTHETIC',
    sourceUrl:eventUrl,roundKey,sourceUpdatedAt:at,receivedAt:at,validatedAt:at,identityVerifiedAt:at,metadataReceivedAt:at};
  const completed=now>=target.deadline,forecastAt=Math.floor((Math.min(now,target.deadline-1)-target.startAt)/5000)*5000+target.startAt;
  const snapshot={observedAt:at,window,eventUrl,roundKey,threshold,thresholdProvenance:'About',exchangeContractId:ID,
    sourceHealth:source,spotContext:{price:'$100.01',observedAt:at,...source},spotStatus:'fresh',
    quoteStatus:Object.fromEntries(['YES','NO'].map(side=>[side,{side,threshold,thresholdProvenance:'About',condition:'or above',
      bid:side==='YES'?40:58,ask:side==='YES'?42:60,observedAt:at,status:'fresh',provenance:'companion-public-book',quoteEvidence:{...evidence}}])),
    acquisition:{status:'paired',generation:'synthetic',cycleId:Math.floor(now/1000),capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0},
    observerConnection:{connected:true,generation:'synthetic',lastReceipt:{at,cycleId:Math.floor(now/1000),status:'received',diagnostics:{
      eventResult:'captured',spotResult:'captured',eventSource:'fresh',spotSource:'fresh',pairStatus:'paired',automaticState:'disarmed',
      workflow:{state:completed?'completed':'running',mode:'manual',reason:completed?'countdown_complete':null,recoveryPending:false,stopPending:false,
        cycleLimit:target.expectedRoundLimit,remainingCycles:Math.max(0,target.expectedRoundLimit-Math.floor((now-10-target.anchorStart)/Q)),deadline:iso(target.deadline)}}}},
    liveUsable:true,status:'fresh',providerState:completed?'configured_stopped':'running',providerRunning:!completed,safety:{state:completed?'stopped':'healthy'}};
  const p={configured:true,running:!completed,requestInFlight:false,state:completed?'configured_stopped':'running',
    settings:{intervalSeconds:5,roundLimit:target.expectedRoundLimit},safety:{state:completed?'stopped':'healthy',ready:!completed,boundaryGrace:false},
    analysisSession:{phase:completed?'completed':'active',anchorStart:iso(target.anchorStart),deadline:iso(target.deadline),limit:target.expectedRoundLimit,
      elapsedWindows:Math.min(target.expectedRoundLimit,Math.floor((now-target.anchorStart)/Q)+1),firstPartial:true,coverage:'elapsed_windows_not_observed_count'},
    calls:1+Math.floor((Math.min(now,target.deadline-1)-target.startAt)/5000),discarded:0,reportedCost:.01,
    lastForecast:{inputAsOf:iso(forecastAt),roundKey,expiresAt:iso(Math.min(begin+Q,forecastAt+5000))}};
  return {snapshot,provider:p};
}
function row(now,edit,target=TARGET){
  const input=publicInput(now,target);edit?.(input);
  return {receivedAtBefore:iso(now-5),receivedAtAfter:iso(now),error:null,
    snapshot:Observer.frame(input.snapshot,now-5,now),provider:providerFrame(input.provider,now-5,now)};
}
const ROWS=Array.from({length:Math.ceil((TARGET.finishAt-TARGET.startAt-100)/1000)},(_,i)=>row(TARGET.startAt+100+i*1000));
const final=(rows=ROWS,options={})=>summarize(rows,TARGET,TARGET.finishAt,{stopReason:'finished',...options});
const atIndex=offset=>ROWS.findIndex(value=>Date.parse(value.receivedAtAfter)>=TARGET.first+offset);
function changeAt(offset,edit){const rows=ROWS.slice(),index=atIndex(offset),at=Date.parse(rows[index].receivedAtAfter);rows[index]=row(at,edit);return rows;}

test('target excludes opening partial and requires exactly four full consecutive quarters plus completion readback',()=>{
  assert.equal(TARGET.first,BASE+Q);assert.equal(TARGET.deadline,BASE+5*Q);assert.equal(TARGET.finishAt,TARGET.deadline+5000);
  assert.deepEqual(TARGET.rounds.map(r=>r.start),[1,2,3,4].map(i=>BASE+i*Q));
  assert.equal(plan(BASE,5).first,BASE+Q,'opening quarter is always excluded');
  assert.equal(plan(BASE,20).forecastStallMs,50000);
  const result=final();assert.equal(result.pass,true);assert.equal(result.completedFullRounds,4);assert.equal(result.verifiedFullRounds,4);
  assert.equal(result.complete,true);assert.equal(result.openingPartialExcluded,true);
  assert.ok(result.rounds.every(r=>r.withinTwoMinutes&&r.distinctForecastInputs>100));
  assert.deepEqual(result.failureCounts,{});
});
test('retained active anchor derives finite six and seven quarter limits without resetting history or counters',()=>{
  for(const [startAt,limit]of [[BASE+2*Q-1000,6],[BASE+2*Q,7]]){
    const target=plan(startAt,5,BASE),input=publicInput(startAt+100,target).provider;
    input.calls=501;input.discarded=4;input.reportedCost=.25;
    const p=providerFrame(input,startAt,startAt+100),before=JSON.stringify(p);
    const derived=planFromProvider(startAt,5,p);
    assert.equal(derived.expectedRoundLimit,limit);assert.equal(derived.anchorStart,BASE);
    assert.equal(derived.first,Math.floor(startAt/Q)*Q+Q);assert.equal(derived.deadline,BASE+limit*Q);
    assert.equal(derived.deadline-derived.first,4*Q);assert.equal(derived.rounds.length,4);
    assert.equal(sessionMatches(p,derived),true);assert.equal(JSON.stringify(p),before);
  }
  const target=plan(BASE+2*Q-1000,5,BASE),rows=Array.from({length:Math.ceil((target.finishAt-target.startAt-100)/1000)},(_,i)=>{
    return row(target.startAt+100+i*1000,value=>{value.provider.calls+=500;value.provider.discarded=4;value.provider.reportedCost=.25;},target);
  });
  const result=summarize(rows,target,target.finishAt,{stopReason:'finished'});
  assert.equal(result.pass,true);assert.equal(result.verifiedFullRounds,4);
  assert.equal(rows[0].provider.calls,501);assert.equal(rows[0].provider.discarded,4);assert.equal(rows[0].provider.reportedCost,.25);
});
test('retained-anchor setup refuses malformed, completed, changed, mismatched and over-cap sessions',()=>{
  const startAt=BASE+2*Q-1000,target=plan(startAt,5,BASE),p=providerFrame(publicInput(startAt+100,target).provider,startAt,startAt+100);
  for(const edit of [
    value=>{value.analysisSession=null;},value=>{value.analysisSession.phase='completed';},
    value=>{value.analysisSession.phase='waiting';},value=>{value.analysisSession.phase='idle';},
    value=>{value.analysisSession.anchorStart=null;},value=>{value.analysisSession.anchorStart='invalid';},
    value=>{value.analysisSession.anchorStart=iso(BASE+2*Q);},value=>{value.analysisSession.anchorStart=iso(BASE+1);},
    value=>{value.analysisSession.anchorStart=iso(BASE-20*Q);},value=>{value.analysisSession.deadline=iso(target.deadline-Q);},
    value=>{value.analysisSession.limit=5;},value=>{value.roundLimit=5;},value=>{value.intervalSeconds=15;},
    value=>{value.error='request_failed';},
  ]){const changed=structuredClone(p);edit(changed);assert.throws(()=>planFromProvider(startAt,5,changed));}
  assert.equal(plan(BASE+15*Q,5,BASE).expectedRoundLimit,20);
  assert.throws(()=>plan(BASE+16*Q,5,BASE));
  assert.throws(()=>planFromProvider(BASE+2*Q,5,p),'crossing a setup quarter requires a newly verified limit and deadline');
  for(const edit of [value=>{value.analysisSession.anchorStart=iso(BASE-Q);},
    value=>{value.analysisSession.deadline=iso(target.deadline+Q);},value=>{value.roundLimit=8;}]){
    const changed=structuredClone(p);edit(changed);assert.equal(sessionMatches(changed,target),false);
  }
});
test('incremental live checks match final analysis without reprocessing history or mutating progress reports',()=>{
  const tracker=createTracker(TARGET);
  for(const [index,value]of ROWS.entries()){
    tracker.add(value);
    if(index%1000===0){
      const at=Date.parse(value.receivedAtAfter),first=tracker.summary(at);
      assert.deepEqual(tracker.summary(at),first);assert.equal(first.samples,index+1);
    }
  }
  assert.deepEqual(tracker.summary(TARGET.finishAt,{stopReason:'finished'}),final());
});
test('missing a complete window or stopping early cannot count elapsed time as verified rounds',()=>{
  const missing=ROWS.filter(value=>{const at=Date.parse(value.receivedAtAfter);return at<TARGET.rounds[2].start||at>=TARGET.rounds[2].end;});
  const result=final(missing);assert.equal(result.pass,false);assert.equal(result.rounds[2].pass,false);
  assert.ok(result.failureCounts.round_data_deadline);assert.ok(result.failureCounts.sampling_gap);
  const early=summarize(ROWS.filter(value=>Date.parse(value.receivedAtAfter)<TARGET.rounds[2].end),TARGET,TARGET.rounds[2].end,{stopReason:'stop_requested'});
  assert.equal(early.completedFullRounds,3);assert.equal(early.complete,false);assert.equal(early.pass,false);
});
test('old session targets, changed cadence and reset counters fail without changing configuration',()=>{
  for(const [code,edit]of [
    ['session_target_mismatch',v=>{v.provider.analysisSession.deadline=iso(TARGET.deadline-Q);}],
    ['session_target_mismatch',v=>{v.provider.analysisSession.anchorStart=iso(TARGET.anchorStart-Q);}],
    ['session_target_mismatch',v=>{v.provider.settings.roundLimit=4;}],
    ['cadence_changed',v=>{v.provider.settings.intervalSeconds=15;}],
    ['provider_counter_reset',v=>{v.provider.calls=0;}],
  ]){const result=final(changeAt(180000,edit));assert.equal(result.pass,false);assert.ok(result.failureCounts[code],code);}
});
test('NO quotes, original source freshness and paired skew remain strict after rollover recovery',()=>{
  for(const edit of [
    v=>{v.snapshot.quoteStatus.NO.ask=null;},v=>{v.snapshot.quoteStatus.NO.provenance='implied';},
    v=>{v.snapshot.quoteStatus.NO.observedAt=iso(Date.parse(v.snapshot.observedAt)-5000);},
    v=>{v.snapshot.sourceHealth.lastSourceUpdateAt=iso(Date.parse(v.snapshot.observedAt)-5000);},
    v=>{v.snapshot.acquisition.pairSkewMs=2001;},v=>{v.snapshot.quoteStatus.NO.quoteEvidence.roundKey='wrong-round';},
  ]){const result=final(changeAt(180000,edit));assert.equal(result.pass,false);assert.ok(result.failureCounts.paired_data_gap);}
});
test('each rollover requires both data and a current-round forecast within its own two-minute deadline',()=>{
  for(const kind of ['data','forecast']){
    const rows=ROWS.map(value=>{
      const at=Date.parse(value.receivedAtAfter),start=TARGET.rounds[1].start;
      if(at<start||at>start+120000)return value;
      return row(at,v=>{if(kind==='data'){v.snapshot.quoteStatus.NO.ask=null;v.snapshot.liveUsable=false;}
        else v.provider.lastForecast=null;});
    });
    const result=final(rows);assert.equal(result.pass,false);assert.equal(result.rounds[1].withinTwoMinutes,false);
    assert.ok(result.failureCounts[kind==='data'?'round_data_deadline':'round_forecast_deadline']);
  }
  const btc=final(changeAt(1000,v=>{v.snapshot.spotContext.sourceStatus='stale';}));assert.ok(btc.failureCounts.btc_not_fresh);
});
test('round forecast admission requires strict unexpired evidence at expiry minus one, equality and plus one',()=>{
  const now=TARGET.first+30000,value=row(now),expiry=now+1000;
  value.provider.lastForecast={roundKey:value.snapshot.roundKey,inputAsOf:iso(now-1000),expiresAt:iso(expiry)};
  assert.equal(forecastCurrent(value,expiry-1),true);
  assert.equal(forecastCurrent(value,expiry),false);
  assert.equal(forecastCurrent(value,expiry+1),false);
  const expired=ROWS.map(value=>{
    const at=Date.parse(value.receivedAtAfter);
    if(at<TARGET.first||at>=TARGET.deadline)return value;
    return row(at,input=>{input.provider.lastForecast.inputAsOf=iso(at-20);input.provider.lastForecast.expiresAt=iso(at-1);});
  });
  const result=final(expired);
  assert.equal(result.pass,false);assert.ok(result.failureCounts.round_forecast_deadline);
  assert.ok(result.rounds.every(round=>round.forecastAt===null&&!round.withinTwoMinutes));
});
test('automation requires fresh explicit OFF evidence and never accepts unknown, armed or submitting',()=>{
  for(const mode of ['armed','submitting','unknown',null]){
    const result=final(changeAt(180000,v=>{v.snapshot.observerConnection.lastReceipt.diagnostics.automaticState=mode;}));
    assert.equal(result.pass,false);assert.ok(result.failureCounts.automatic_not_verified_off);
  }
  for(const mode of ['paused','completed']){
    assert.equal(final(changeAt(180000,v=>{v.snapshot.observerConnection.lastReceipt.diagnostics.automaticState=mode;})).pass,true);
  }
  const stale=final(changeAt(180000,v=>{v.snapshot.observerConnection.lastReceipt.at=iso(Date.parse(v.snapshot.observedAt)-5000);}));
  assert.ok(stale.failureCounts.automatic_not_verified_off);
});
test('unexpected provider stop, safety pause, disconnect and stale forecasts fail despite healthy displayed prices',()=>{
  for(const [code,edit]of [
    ['unexpected_provider_stop',v=>{v.provider.running=false;v.provider.state='configured_stopped';}],
    ['unexpected_safety_pause',v=>{v.provider.safety.state='paused';v.provider.safety.ready=false;}],
    ['observer_disconnected',v=>{v.snapshot.observerConnection.connected=false;}],
    ['forecast_stall',v=>{v.provider.lastForecast.inputAsOf=iso(Date.parse(v.snapshot.observedAt)-30000);}],
    ['forecast_stall',v=>{v.provider.lastForecast=null;}],
  ]){const result=final(changeAt(180000,edit));assert.equal(result.pass,false);assert.ok(result.failureCounts[code],code);}
});

test('provider failure states preserve only supported public failure diagnostics',()=>{
  const now=TARGET.first+180000,marker='PRIVATE_FAILURE_CANARY';
  for(const [state,recovery,code]of [
    ['provider_blocked','manual','provider_authentication_required'],
    ['provider_backoff','retry','provider_rate_limited'],
    ['provider_backoff','cooldown','provider_timeout'],
  ]){
    const input=publicInput(now).provider,retryAt=recovery==='manual'?null:iso(now+30000);
    const expected={code,firstAt:iso(now-30000),at:iso(now-1000),consecutiveFailures:2,recovery,retryAt};
    Object.assign(input,{state,lastError:{...expected,message:marker,response:marker,headers:marker,key:marker,positions:marker},retryAt,extra:marker});
    const value=providerFrame(input,now-5,now);
    assert.equal(value.state,state);assert.deepEqual(value.lastError,expected);assert.equal(value.retryAt,retryAt);
    assert.equal(JSON.stringify(value).includes(marker),false);
    assert.deepEqual(Object.keys(value.lastError).sort(),['at','code','consecutiveFailures','firstAt','recovery','retryAt']);
  }
  const input=publicInput(now).provider;
  input.state=marker;input.retryAt=marker;input.lastError={code:marker,firstAt:marker,at:marker,consecutiveFailures:marker,recovery:marker,retryAt:marker};
  const value=providerFrame(input,now-5,now);
  assert.equal(value.state,null);assert.equal(value.retryAt,null);
  assert.deepEqual(value.lastError,{code:null,firstAt:null,at:null,consecutiveFailures:null,recovery:null,retryAt:null});
  assert.equal(JSON.stringify(value).includes(marker),false);
  assert.equal(providerFrame({},now-5,now).lastError,null);
  assert.equal(providerFrame({},now-5,now).state,null);
});

test('provider failure states cannot verify an active round or countdown completion',()=>{
  for(const state of ['provider_blocked','provider_backoff']){
    const active=final(changeAt(180000,v=>{v.provider.state=state;v.snapshot.providerState=state;}));
    assert.equal(active.pass,false);assert.ok(active.failureCounts.unexpected_provider_stop);assert.equal(active.rounds[0].pass,false);
    const completion=ROWS.map(value=>{
      const at=Date.parse(value.receivedAtAfter);return at<TARGET.deadline?value:row(at,v=>{
        v.provider.state=state;v.snapshot.providerState=state;
      });
    });
    const result=final(completion);
    assert.equal(result.pass,false);assert.equal(result.complete,false);assert.ok(result.failureCounts.completion_not_confirmed);
  }
  for(const state of [undefined,'UNKNOWN_PROVIDER_STATE']){
    const result=final(changeAt(180000,v=>{if(state===undefined)delete v.provider.state;else v.provider.state=state;}));
    assert.equal(result.pass,false);assert.ok(result.failureCounts.unexpected_provider_stop);
  }
});
test('completion only accepts deadline stop and no call-count increase across or after that deadline',()=>{
  const rows=ROWS.map(value=>{
    const at=Date.parse(value.receivedAtAfter);return at<TARGET.deadline?value:row(at,v=>{v.provider.calls++;});
  });
  assert.ok(final(rows).failureCounts.calls_changed_at_or_after_deadline);
  const stillRunning=ROWS.map(value=>Date.parse(value.receivedAtAfter)<TARGET.deadline?value:row(Date.parse(value.receivedAtAfter),v=>{v.provider.running=true;}));
  assert.ok(final(stillRunning).failureCounts.completion_not_confirmed);
  assert.equal(final(ROWS,{stopReason:'stop_requested'}).pass,false);
  assert.equal(final(ROWS,{stopReason:'runner_error'}).pass,false);
  const inFlight=ROWS.slice();inFlight[inFlight.length-1]=structuredClone(inFlight.at(-1));inFlight.at(-1).provider.requestInFlight=true;
  assert.equal(final(inFlight).complete,false);
});
test('dirty, moved or changed source binding cannot pass and failure history never resets',()=>{
  const source={head:'a'.repeat(40),dirty:false,sourceSha256:'b'.repeat(64)};
  assert.equal(sameSource(source,{...source}),true);
  for(const change of [{dirty:true},{head:'c'.repeat(40)},{sourceSha256:'d'.repeat(64)}])assert.equal(sameSource(source,{...source,...change}),false);
  assert.ok(final(ROWS,{sourceUnchanged:false}).failureCounts.source_changed);
  const result=final(changeAt(180000,v=>{v.snapshot.quoteStatus.NO.ask=null;}));
  assert.equal(result.pass,false);assert.equal(result.rounds[0].pass,false);assert.equal(result.rounds[3].pass,true);
});
test('public sampling whitelists provider data and uses only the two fixed GET endpoints',async()=>{
  const marker='PRIVATE_SENTINEL',now=TARGET.startAt+100,input=publicInput(now),requests=[];
  Object.assign(input.provider,{savedKey:marker,positions:marker,key:marker,error:marker,estimate:marker});
  Object.assign(input.provider.lastForecast,{inputObservation:marker,privateTranscript:marker,probabilityYes:marker});
  input.provider.analysisSession.extra=marker;input.provider.safety.reasons=[marker];
  input.snapshot.positions=marker;input.snapshot.observerConnection.lastReceipt.diagnostics.extra=marker;
  const sample=await readSample(async(url,options)=>{requests.push({url,options});
    return new Response(JSON.stringify(url.endsWith('/snapshot')?input.snapshot:input.provider));},()=>now);
  assert.equal(JSON.stringify(sample).includes(marker),false);assert.equal(sample.error,null);
  assert.deepEqual(requests.map(r=>r.url).sort(),['http://127.0.0.1:8765/provider/status','http://127.0.0.1:8765/snapshot']);
  assert.ok(requests.every(r=>r.options.method==='GET'&&r.options.credentials==='omit'&&r.options.redirect==='error'&&!r.options.body));
  assert.deepEqual(Object.keys(sample.provider.lastForecast).sort(),['expiresAt','inputAsOf','roundKey']);
  const failed=await readSample(async()=>{throw Error(marker);},()=>now);assert.equal(JSON.stringify(failed).includes(marker),false);
  assert.equal(failed.provider.error,'request_failed');
});
test('the whole sample is bounded even when a read never resolves',async()=>{
  const started=Date.now(),value=await readSample(()=>new Promise(()=>{}));
  assert.equal(value.error,'sample_timeout');assert.equal(value.provider.error,'sample_timeout');
  assert.ok(Date.now()-started<5000);
});

test('healthy backend and prices cannot pass with absent, stopped or stop-unconfirmed workflow telemetry',()=>{
  const missing=final(changeAt(180000,v=>{delete v.snapshot.observerConnection.lastReceipt.diagnostics.workflow;}));
  assert.equal(missing.pass,false);assert.equal(missing.workflowVerification,'UNKNOWN');assert.ok(missing.failureCounts.workflow_unverified);
  for(const edit of [
    w=>Object.assign(w,{state:'paused',reason:'stop_unconfirmed',stopPending:true}),
    w=>Object.assign(w,{state:'stopped',reason:'user_stopped'}),w=>{w.mode='auto';},w=>{w.deadline=iso(TARGET.deadline+Q);},
    w=>{w.remainingCycles=1;},
  ]){
    const result=final(changeAt(180000,v=>edit(v.snapshot.observerConnection.lastReceipt.diagnostics.workflow)));
    assert.equal(result.pass,false);assert.ok(result.failureCounts.unexpected_workflow_pause||result.failureCounts.workflow_unverified);
  }
  const completion=ROWS.map(value=>{
    const at=Date.parse(value.receivedAtAfter);return at<TARGET.deadline?value:row(at,v=>{
      Object.assign(v.snapshot.observerConnection.lastReceipt.diagnostics.workflow,{state:'paused',reason:'stop_unconfirmed',stopPending:true});
    });
  });
  assert.equal(final(completion).complete,false);assert.ok(final(completion).failureCounts.workflow_completion_unconfirmed);
});

test('bounded local workflow recovery is permitted but a prolonged pause cannot pass',()=>{
  const one=changeAt(180000,v=>Object.assign(v.snapshot.observerConnection.lastReceipt.diagnostics.workflow,
    {state:'paused',reason:'workflow_status_unavailable',recoveryPending:true}));
  assert.equal(final(one).pass,true);
  const stalled=ROWS.map(value=>{
    const at=Date.parse(value.receivedAtAfter);return at<TARGET.first+180000||at>TARGET.first+310000?value:row(at,v=>{
      Object.assign(v.snapshot.observerConnection.lastReceipt.diagnostics.workflow,{state:'paused',reason:'source_recovery_wait',recoveryPending:true});
    });
  });
  const result=final(stalled);assert.equal(result.pass,false);assert.ok(result.failureCounts.workflow_recovery_stall);
});

test('workflow quarter-ACK tolerance is bounded and cannot hide a frozen cycle counter',()=>{
  const beforeAck=final(changeAt(0,v=>{v.snapshot.observerConnection.lastReceipt.diagnostics.workflow.remainingCycles++;}));
  assert.equal(beforeAck.pass,true);
  const frozen=final(changeAt(5001,v=>{v.snapshot.observerConnection.lastReceipt.diagnostics.workflow.remainingCycles++;}));
  assert.equal(frozen.pass,false);assert.ok(frozen.failureCounts.workflow_unverified);
  assert.equal(final([]).workflowVerification,'UNKNOWN');
});

test('missing and unknown workflow reasons remain UNKNOWN and contradictory running reasons cannot pass',()=>{
  for(const reason of [undefined,'UNRECOGNIZED_SYNTHETIC_REASON','blocked']){
    const result=final(changeAt(180000,v=>{
      const workflow=v.snapshot.observerConnection.lastReceipt.diagnostics.workflow;
      if(reason===undefined)delete workflow.reason;else workflow.reason=reason;
    }));
    assert.equal(result.pass,false);assert.equal(result.workflowVerification,'UNKNOWN');assert.ok(result.failureCounts.workflow_unverified);
  }
  for(const reason of ['stop_unconfirmed','session_changed','source_recovery_wait','workflow_status_unavailable','countdown_complete','user_stopped']){
    const result=final(changeAt(180000,v=>{v.snapshot.observerConnection.lastReceipt.diagnostics.workflow.reason=reason;}));
    assert.equal(result.pass,false,reason);assert.ok(result.failureCounts.unexpected_workflow_pause,reason);
  }
  for(const reason of [null,'pending_next_cycle'])assert.equal(final(changeAt(180000,v=>{
    v.snapshot.observerConnection.lastReceipt.diagnostics.workflow.reason=reason;
  })).pass,true);
  for(const reason of [null,'pending_next_cycle','stop_unconfirmed']){
    const rows=ROWS.map(value=>{
      const at=Date.parse(value.receivedAtAfter);return at<TARGET.deadline?value:row(at,v=>{
        v.snapshot.observerConnection.lastReceipt.diagnostics.workflow.reason=reason;
      });
    });
    const result=final(rows);assert.equal(result.pass,false);assert.equal(result.complete,false);assert.ok(result.failureCounts.workflow_completion_unconfirmed);
  }
});
