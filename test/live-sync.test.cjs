const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const Market=require('../extension/market.js'),P=require('../extension/public-records.js'),Proposals=require('../extension/proposals.js');
const {create}=require('../extension/live-sync.js'),Settings=require('../extension/settings.js');
function assertStartupAuthorityOnly(writes){
  assert.equal(writes.length,1);assert.deepEqual(Object.keys(writes[0]),['researchEntryAuthority']);
  const value=writes[0].researchEntryAuthority;assert.deepEqual(Object.keys(value).sort(),['blocked','epoch','instance','roundKey']);
  assert.equal(typeof value.instance,'string');assert.ok(value.instance.length>0);assert.equal(value.epoch,0);assert.equal(typeof value.blocked,'boolean');
  assert.equal(value.roundKey,undefined);assert.doesNotMatch(JSON.stringify(writes),/synthetic-private-canary|synthetic-native-receipt|synthetic-native|position|orders|holdings/);
}
const T=Date.parse('2026-11-14T23:34:00Z'),iso=t=>new Date(t).toISOString();
function fixture(){
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  const sourceHealth={sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T)};
  const acquisition={generation:'fixture-generation',cycleId:1,capturedAt:iso(T),eventReadAt:iso(T),spotReadAt:iso(T),pairSkewMs:0,status:'paired'};
  const spot={price:'$101.00',observedAt:iso(T),...sourceHealth},o=P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-ticket',title,terms,window:terms.window,observedAt:iso(T),sourceHealth,acquisition,pairs:[
    {side:'YES',threshold:'100.00',condition:'or above',bid:59,ask:60},{side:'NO',threshold:'100.00',condition:'or above',bid:29,ask:30}]});
  // This non-app fixture also feeds background.test.cjs. At the 60c ask the
  // 84% forecast leaves 20c after fees and reserve, exactly the EV 7 trigger.
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',probabilityYes:.84,strength:8,
    inputObservation:{...o,spotContext:spot},inputAsOf:iso(T),expiresAt:iso(T+30000),roundKey:o.roundKey,inputFingerprint:P.marketFingerprint(o,spot)};
  const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
  const privateContext={observedAt:iso(T),binding:{roundKey:o.roundKey,sourceUrl:o.sourceUrl,collectorCommandId:2,contractFingerprint:P.contractFingerprint(o),side:'YES',mode:'BUY'},position:{state:'none'},orders,ticket:{verified:true}};
  return {forecast,observation:o,spot,running:true,entry:{state:'none',hold:false},privateContext,tabId:1,collectorCommandId:2,threshold:7};
}
test('default research permission is current, round-bound and separate from account acknowledgement',()=>{
  const f=fixture(),roundKey=f.observation.roundKey;
  const entry={roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:iso(T)};
  const allowed=(value=entry,running=true,at=T)=>P.researchEntryAllowed(value,roundKey,{running,now:at});
  assert.equal(allowed(),true);assert.equal(entry.state,'unknown');assert.equal(entry.hold,true);
  for(const value of [null,undefined,{},'unknown',true,{...entry,asOf:undefined},{...entry,asOf:T}])assert.equal(P.researchEntryAllowed(value,roundKey,{running:true,now:T}),false);
  for(const patch of [{origin:'user'},{origin:'forged'},{origin:undefined},{roundKey:'other'},{roundKey:null},
    {state:'none'},{hold:false},{researchRunning:false},{researchRunning:'true'},{asOf:iso(T+1)},{asOf:iso(T-5000)},{asOf:'invalid'}]){
    assert.equal(allowed({...entry,...patch}),false,JSON.stringify(patch));
  }
  assert.equal(allowed(entry,false),false);assert.equal(allowed(entry,true,T+4999),true);assert.equal(allowed(entry,true,T+5000),false);
  const user={...entry,origin:'user',state:'none',hold:false};assert.equal(allowed(user),true);
  assert.equal(allowed(user,false),false);assert.equal(allowed({...user,researchRunning:false}),false);
  assert.equal(allowed({...user,hold:true}),false);assert.equal(allowed({...user,state:'unknown'}),false);
  assert.equal(allowed({...user,state:'filled'}),false);
  assert.equal(P.researchEntryAllowed({...user,state:'filled'},roundKey,{running:true,allowReported:true,now:T}),true);
});

test('default research permits an otherwise verified BUY without weakening private proof or CLOSE',()=>{
  const f=fixture();f.entry={roundKey:f.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:iso(T)};
  assert.equal(Proposals.build(f,T).sides.YES[0].eligible,true);
  for(const change of [v=>v.privateContext.position={state:'unknown'},v=>v.privateContext.orders.state='unknown',
    v=>v.privateContext.orders.submissionPendingQuantity=1,v=>v.privateContext.observedAt=iso(T-5000),
    v=>v.observation.pairs.find(p=>p.side==='YES').ask=null]){
    const v=structuredClone(f);change(v);assert.equal(Proposals.build(v,T).sides.YES[0].eligible,false);
  }
  for(const entry of [{...f.entry,origin:'user'},{...f.entry,asOf:iso(T-5000)},{...f.entry,roundKey:'other'}]){
    const v=structuredClone(f);v.entry=entry;const buy=Proposals.build(v,T).sides.YES[0];assert.equal(buy.eligible,false);assert.ok(buy.reasons.includes('research_entry_held'));
  }
  f.entry.origin='user';f.privateContext.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};f.privateContext.binding.mode='CLOSE';
  assert.equal(Proposals.build(f,T).sides.YES.find(p=>p.action==='CLOSE').eligible,true);
});
function rig(mode='BUY'){
  let now=T,writes=0;
  const binding={tabId:1,documentId:'synthetic-document',collectorCommandId:2,roundKey:'round',sourceUrl:'https://robinhood.com/events/synthetic-ticket',side:'YES',mode,mappingId:'unique-fields',threshold:7};
  const orders=fixture().privateContext.orders;
  const context={binding,threshold:7,inputFingerprint:'public-input',observedAt:iso(T),ticket:{verified:true,stage:'ENTRY',quantity:0,limitCents:1},
    orders,position:mode==='CLOSE'?{state:'held',side:'YES',quantity:2,availableCloseQuantity:2}:{state:'none'}};
  const proposal={eligible:true,side:'YES',mode,tabId:1,collectorCommandId:2,roundKey:'round',sourceUrl:binding.sourceUrl,quoteKind:'observed',strength:8,threshold:7,
    inputAsOf:iso(T),expiresAt:iso(T+30000),quoteObservedAt:iso(T),inputFingerprint:'public-input',quantity:1,limits:{minimumCents:35,recommendedCents:40,maximumCents:45}};
  let onWrite=null;
  const machine=create({now:()=>now,read:()=>context,write(value,before,check){if(onWrite)onWrite();if(!check())return false;writes++;Object.assign(context.ticket,{quantity:value.quantity,limitCents:value.limitCents});return true;}});
  return {context,proposal,machine,writes:()=>writes,setNow:value=>{now=value;context.observedAt=iso(value);},onWrite:value=>{onWrite=value;}};
}
test('entry scores show independent current-ask EV while Jev strength remains informational',()=>{
  const f=fixture(),p=Proposals.build(f,T);
  assert.equal(p.sides.YES[0].strength,7);assert.equal(p.sides.NO[0].strength,3);
  assert.equal(p.sides.YES[0].entryTradingNetCents,20);assert.equal(p.sides.NO[0].entryTradingNetCents,-18);
  assert.equal(p.sides.YES[0].eligible,true);assert.equal(p.sides.NO[0].eligible,false);
  assert.equal(p.sides.YES[0].scenarioEdgeCents,22);assert.equal(p.sides.YES[0].feeCents,null);assert.equal(p.sides.YES[0].netProfitCents,null);
  assert.equal(Proposals.rating(-4,9),1);assert.equal(p.policy,'ev-entry-action-v3');
});
test('valid model advice does not veto entries while unknown protocol blocks entries and preserves close',()=>{
  for(const action of ['WAIT',undefined,'NO']){
    const f=fixture();f.forecast.modelAction=action;
    const entry=Proposals.build(f,T).sides.YES[0];assert.equal(entry.eligible,action!==undefined);
    assert.equal(entry.reasons.includes('model_action_unverified'),action===undefined);
    f.privateContext.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
    f.privateContext.orders.filledEntryQuantity=2;f.privateContext.orders.items=[{action:'BUY',side:'YES',status:'FILLED',quantity:2,filledQuantity:2,roundKey:f.observation.roundKey}];f.entry={state:'filled',hold:false};
    const held=Proposals.build(f,T).sides.YES;
    assert.equal(held.find(p=>p.action==='BUY_MORE').eligible,action!==undefined);
    assert.equal(held.find(p=>p.action==='CLOSE').eligible,true);
  }
  const f=fixture();f.privateContext.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  f.entry={state:'filled',hold:false};f.forecast.recommendation={action:'WAIT',reasonCodes:['entry_already']};
  assert.equal(Proposals.build(f,T).sides.YES.find(p=>p.action==='BUY_MORE').eligible,true,'raw model side supports new exposure despite policy entry-already status');
});
test('entry recommendation strength remains separate from model action confidence',()=>{
  const f=fixture();f.forecast.strength=5;f.forecast.actionConfidence=.82;
  const p=Proposals.build(f,T).sides.YES[0];
  assert.equal(p.strength,7);assert.equal(p.recommendationStrength,5);assert.equal(p.actionConfidence,.82);
  assert.equal(p.scenarioEdgeCents,22);assert.equal(p.eligible,true);assert.equal(p.confidence,undefined);
});
test('pending entry is not ownership and pending or unknown orders block another entry',()=>{
  for(const patch of [{state:'unknown'},{pendingEntryQuantity:1},{submissionPendingQuantity:1},{pendingCloseQuantity:1}]){
    const f=fixture();Object.assign(f.privateContext.orders,patch);const p=Proposals.build(f,T);
    assert.equal(p.position.state,'none');assert.equal(p.sides.YES[0].eligible,false);
  }
  const f=fixture();f.privateContext.orders.filledEntryQuantity=1;
  const blocked=Proposals.build(f,T).sides.YES[0];
  assert.equal(blocked.eligible,false);assert.ok(blocked.reasons.includes('order_exposure_unknown'));
});
test('held-side actions independently rate Buy more Hold Close; reservations limit close and never erase owned quantity',()=>{
  const f=fixture();f.forecast.probabilityYes=.1;
  f.privateContext.binding.mode='CLOSE';
  f.privateContext.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2,averageEntryCents:17};
  Object.assign(f.privateContext.orders,{filledEntryQuantity:2,pendingCloseQuantity:1});
  const p=Proposals.build(f,T),actions=p.sides.YES;
  assert.deepEqual(actions.map(a=>a.action),['BUY_MORE','HOLD','CLOSE']);assert.equal(actions[0].eligible,false);
  assert.equal(actions[2].availableCloseQuantity,1);assert.equal(actions[2].eligible,true);
  assert.deepEqual(actions[2].limits,{minimumCents:59,recommendedCents:59,maximumCents:60});
  assert.equal(p.position.quantity,2);assert.equal(actions[2].netProfitCents,null);
  f.privateContext.position.availableCloseQuantity=null;assert.equal(Proposals.build(f,T).sides.YES[2].eligible,false);
});

test('fractional-cent close quotes calculate proceeds and net at the submitted whole-cent limit',()=>{
  const f=fixture();f.observation.pairs.find(pair=>pair.side==='YES').bid=59.9;
  f.privateContext.binding.mode='CLOSE';
  f.privateContext.position={state:'held',side:'YES',quantity:10,availableCloseQuantity:10,averageEntryCents:50,entryFeesCents:0};
  f.privateContext.ticket={verified:true,quantity:10,limitCents:59,feesCents:2};
  const close=Proposals.build(f,T).sides.YES.find(proposal=>proposal.action==='CLOSE');
  assert.equal(close.limits.recommendedCents,59);assert.equal(close.quantity,10);
  assert.equal(close.estimatedProceedsCents,590);assert.equal(close.netProfitCents,88);
  assert.equal(close.estimatedProceedsCents,close.quantity*close.limits.recommendedCents);
});

test('live prices reprice actions without changing the original forecast probability or lifetime',()=>{
  const f=fixture(),original=JSON.stringify(f.forecast);
  f.observation=structuredClone(f.observation);
  f.observation.pairs[0].ask=65;f.observation.pairs[0].bid=64;f.spot={...f.spot,price:'$102.00'};
  const p=Proposals.build(f,T);assert.equal(p.current,true);assert.equal(p.sides.YES[0].scenarioEdgeCents,17);
  assert.equal(p.sides.YES[0].probability,.84);assert.equal(p.sides.YES[0].expiresAt,iso(T+30000));
  assert.equal(JSON.stringify(f.forecast),original);
});

test('manual close remains available without Jev while actual and hypothetical profit stay distinct',()=>{
  const f=fixture();f.forecast=null;f.jevRunning=false;f.privateContext.binding.mode='CLOSE';
  f.privateContext.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2,averageEntryCents:17,entryFeesCents:4};
  Object.assign(f.privateContext.ticket,{feesCents:3,quantity:2,limitCents:59});
  const p=Proposals.build(f,T),close=p.sides.YES.find(p=>p.action==='CLOSE');
  assert.equal(close.eligible,true);assert.equal(close.quantity,2);assert.equal(close.probability,null);assert.equal(close.scenarioEdgeCents,null);
  assert.equal(close.netProfitCents,77);assert.equal(close.hypotheticalNetProfitCents,76,'two contracts incur four cents entry plus four cents exit under the assumption');
  assert.equal(p.sides.YES.find(p=>p.action==='BUY_MORE').eligible,false);
  f.privateContext.ticket.quantity=1;assert.equal(Proposals.build(f,T).sides.YES.find(p=>p.action==='CLOSE').netProfitCents,null);
});

test('a confirmed holding permits one-contract Buy more without reusing a previous submit',()=>{
  const f=fixture();f.entry={state:'filled',hold:false};f.privateContext.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  f.privateContext.orders.filledEntryQuantity=2;
  f.privateContext.orders.items=[{id:'held-entry',action:'BUY',side:'YES',roundKey:f.observation.roundKey,quantity:2,filledQuantity:2,status:'FILLED'}];
  const p=Proposals.build(f,T).sides.YES.find(p=>p.action==='BUY_MORE');
  assert.equal(p.eligible,true);assert.equal(p.quantity,1);assert.equal(p.resultingQuantity,3);
});

for(const side of ['YES','NO'])test(`${side} proposal blocks a confirmed opposite fill while the position panel is flat`,()=>{
  const f=fixture(),opposite=side==='YES'?'NO':'YES';f.forecast.modelAction=side;f.forecast.probabilityYes=side==='YES'?.84:.1;
  Object.assign(f.privateContext.orders,{filledEntryQuantity:1,items:[{id:'opposite-fill',action:'BUY',side:opposite,
    roundKey:f.observation.roundKey,quantity:1,filledQuantity:1,remainingQuantity:0,status:'FILLED'}]});
  const model=Proposals.build(f,T),proposal=model.sides[side].find(p=>p.action==='BUY');
  assert.equal(proposal.eligible,false);assert.ok(proposal.reasons.includes('opposite_entry_fill_unresolved'));
  assert.equal(model.position.state,'none');
});

for(const side of ['YES','NO'])test(`${side} proposal permits a flat position only after matching confirmed close quantities`,()=>{
  const f=fixture(),opposite=side==='YES'?'NO':'YES';f.forecast.modelAction=side;f.forecast.probabilityYes=side==='YES'?.84:.1;
  Object.assign(f.privateContext.orders,{filledEntryQuantity:2,filledCloseQuantity:2,items:[
    {id:'prior-entry',action:'BUY',side:opposite,roundKey:f.observation.roundKey,quantity:2,filledQuantity:2,status:'FILLED'},
    {id:'prior-close',action:'CLOSE',side:opposite,roundKey:f.observation.roundKey,quantity:3,filledQuantity:2,status:'CANCELED'}]});
  const proposal=()=>Proposals.build(f,T).sides[side].find(p=>p.action==='BUY');
  assert.equal(proposal().eligible,true);
  f.privateContext.orders.items[1].filledQuantity=1;f.privateContext.orders.filledCloseQuantity=1;
  assert.equal(proposal().eligible,false);assert.ok(proposal().reasons.includes('opposite_entry_fill_unresolved'));
  f.privateContext.orders.items[1].filledQuantity=2;f.privateContext.orders.filledCloseQuantity=2;
  f.privateContext.orders.items[1].roundKey='other';assert.equal(proposal().eligible,false);
});

test('unresolved opposite order evidence does not hide a verified held-side close',()=>{
  const f=fixture();f.forecast=null;f.jevRunning=false;f.privateContext.binding.mode='CLOSE';
  f.privateContext.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(f.privateContext.orders,{filledEntryQuantity:1,items:[{id:'other-fill',action:'BUY',side:'NO',roundKey:f.observation.roundKey,
    quantity:1,filledQuantity:1,status:'FILLED'}]});
  const close=Proposals.build(f,T).sides.YES.find(p=>p.action==='CLOSE');assert.equal(close.eligible,true);assert.equal(close.quantity,1);
});
test('Live Sync defaults off, fills initial zero only after explicit arm, and repeats identical updates without another write',()=>{
  const r=rig();assert.equal(r.machine.arm(r.proposal).kind,'OFF');assert.equal(r.writes(),0);
  r.machine.setEnabled(true);assert.equal(r.machine.arm(r.proposal).kind,'SYNCING');assert.equal(r.writes(),1);
  r.machine.update(r.proposal);assert.equal(r.writes(),1);
});
test('stale then fresh identical proposal waits without writes and resumes the same explicit intent',()=>{
  const r=rig();r.machine.setEnabled(true);r.machine.arm(r.proposal);r.setNow(T+31000);
  assert.equal(r.machine.update(r.proposal).kind,'ARMED');assert.equal(r.writes(),1);
  const fresh={...r.proposal,inputAsOf:iso(T+31000),quoteObservedAt:iso(T+31000),expiresAt:iso(T+60000)};
  assert.equal(r.machine.update(fresh).kind,'SYNCING');assert.equal(r.writes(),1);assert.equal(r.machine.inspect().kind,'SYNCING');
});

test('current actual quote freshness blocks fills at five seconds without expiring the original forecast',()=>{
  const f=fixture(),at=T+5000;
  assert.equal(Proposals.build(f,at-1).sides.YES[0].eligible,true);
  const stale=Proposals.build(f,at);assert.equal(stale.current,false);assert.equal(stale.sides.YES[0].eligible,false);assert.equal(stale.sides.YES[0].strength,null);assert.equal(stale.sides.YES[0].limits,null);
  assert.ok(stale.sides.YES[0].reasons.includes('fresh_observed_quote_required'));
  const sourceHealth={sourceStatus:'fresh',lastReadAt:iso(T+15000),lastSourceUpdateAt:iso(T+15000)};
  f.spot={...f.spot,observedAt:iso(T+15000),...sourceHealth};
  f.privateContext.observedAt=iso(T+15000);
  f.observation={...f.observation,pairs:f.observation.pairs.map(q=>({...q,observedAt:iso(T+15000)})),observedAt:iso(T+15000),sourceHealth,
    acquisition:{...f.observation.acquisition,eventReadAt:iso(T+15000),spotReadAt:iso(T+15000),capturedAt:iso(T+15000)}};
  const refreshed=Proposals.build(f,T+15000);assert.equal(refreshed.current,true);assert.equal(refreshed.sides.YES[0].eligible,true);
  assert.equal(refreshed.sides.YES[0].quoteObservedAt,iso(T+15000));assert.equal(refreshed.sides.YES[0].currentQuoteObservedAt,iso(T+15000));
  assert.equal(refreshed.sides.YES[0].expiresAt,iso(T+30000));
});

test('authoritative current quote ages wait on an armed binding and fresh readings resume without overriding manual pause',()=>{
  const r=rig();r.context.currentQuoteObservedAt=iso(T);r.proposal.currentQuoteObservedAt=iso(T);r.machine.setEnabled(true);
  assert.equal(r.machine.arm(r.proposal).kind,'SYNCING');r.setNow(T+5000);
  const update={...r.proposal,currentQuoteObservedAt:iso(T+5000),limits:{minimumCents:35,recommendedCents:41,maximumCents:45}};
  assert.equal(r.machine.update(update).reason,'current_quote_stale');assert.equal(r.machine.status().kind,'ARMED');assert.equal(r.writes(),1);
  r.context.currentQuoteObservedAt=iso(T+5000);assert.equal(r.machine.update(update).kind,'SYNCING');assert.equal(r.writes(),2);
  r.machine.pause('manual_edit');r.context.ticket.quantity=0;
  assert.equal(r.machine.update(update).kind,'PAUSED');assert.equal(r.writes(),2);assert.equal(r.context.ticket.quantity,0);
  for(const timestamp of [null,iso(T+1),iso(T-5000)]){
    const blocked=rig();blocked.context.currentQuoteObservedAt=timestamp;blocked.proposal.currentQuoteObservedAt=iso(T);blocked.machine.setEnabled(true);
    assert.equal(blocked.machine.arm(blocked.proposal).reason,'current_quote_stale');assert.equal(blocked.writes(),0);
  }
});
test('manual edit while stale remains paused after a fresh response and preserves the edited zero',()=>{
  const r=rig();r.machine.setEnabled(true);r.machine.arm(r.proposal);r.setNow(T+31000);r.machine.update(r.proposal);
  r.machine.pause('manual_edit');r.context.ticket.quantity=0;
  const fresh={...r.proposal,inputAsOf:iso(T+31000),quoteObservedAt:iso(T+31000),expiresAt:iso(T+60000)};
  assert.equal(r.machine.update(fresh).kind,'PAUSED');assert.equal(r.context.ticket.quantity,0);assert.equal(r.writes(),1);
});
test('changed binding, review or missing order reservations pauses before another write',()=>{
  for(const mutate of [c=>{c.binding.side='NO';},c=>{c.binding.roundKey='next';},c=>{c.ticket.stage='REVIEW';},c=>{c.orders.state='unknown';}]){
    const r=rig();r.machine.setEnabled(true);r.machine.arm(r.proposal);mutate(r.context);
    assert.equal(r.machine.update(r.proposal).kind,'PAUSED');assert.equal(r.writes(),1);
  }
});
test('Close respects reserved contracts, and Stop during a write invalidates its generation',()=>{
  const r=rig('CLOSE');r.context.orders.pendingCloseQuantity=2;r.machine.setEnabled(true);
  assert.equal(r.machine.arm(r.proposal).kind,'PAUSED');assert.equal(r.writes(),0);
  const b=rig();b.machine.setEnabled(true);b.onWrite(()=>b.machine.pause('user_pause'));
  assert.equal(b.machine.arm(b.proposal).kind,'PAUSED');assert.equal(b.writes(),0);
});
test('threshold setting is applied consistently; price bounds are never raised without another user selection',()=>{
  const r=rig();r.context.threshold=9;r.context.binding.threshold=9;r.proposal.threshold=9;r.machine.setEnabled(true);
  assert.equal(r.machine.arm(r.proposal).kind,'PAUSED');
  r.proposal.strength=9;assert.equal(r.machine.arm(r.proposal).kind,'SYNCING');
  assert.equal(r.machine.update({...r.proposal,limits:{minimumCents:45,recommendedCents:46,maximumCents:50}}).reason,'original_user_price_bound');assert.equal(r.writes(),1);
});
test('upgrade defaults add missing preferences only and do not restore a Live Sync activation',()=>{
  assert.deepEqual(Settings.missing({}),{intervalSeconds:1,liveSyncEnabled:false,strengthThreshold:7});
  assert.deepEqual(Settings.missing({intervalSeconds:9,liveSyncEnabled:true,strengthThreshold:4,history:[{at:'original'}]}),{});
  const r=rig();r.machine.setEnabled(true);assert.equal(r.machine.status().kind,'OFF');assert.equal(r.writes(),0);
});
test('Jev public context labels a missing reciprocal estimate without changing actual pairs or their eligibility',()=>{
  const {createHistory}=require('../companion/market-context.cjs');const f=fixture();
  f.observation.pairs=f.observation.pairs.filter(q=>q.side==='YES');const before=JSON.stringify(f.observation);
  const history=createHistory(),packet=history.packet(f.observation,f.spot,T,{}),derived=packet.current.derivedQuoteEstimates;
  assert.equal(derived.length,1);assert.equal(derived[0].side,'NO');assert.equal(derived[0].bidCents,40);assert.equal(derived[0].askCents,41);
  assert.equal(derived[0].estimated,true);assert.equal(derived[0].executable,false);assert.equal(derived[0].sourceObservedAt,iso(T));
  assert.equal(packet.current.observation.pairs.length,1);assert.equal(packet.current.quoteStatus.NO.status,'unavailable');
  assert.equal(JSON.stringify(f.observation),before);
  assert.equal(history.packet(f.observation,f.spot,T+30000,{}).current.derivedQuoteEstimates.length,0);
  f.observation.conflicts=['Conflicting quotes for one side'];assert.equal(history.packet(f.observation,f.spot,T,{}).current.derivedQuoteEstimates.length,0);
});

test('Jev receives five-second live statuses and non-executable reciprocal estimates alongside untouched captured pairs',()=>{
  const {createHistory}=require('../companion/market-context.cjs'),{recommendation}=require('../companion/forecast.cjs'),f=fixture();
  f.observation.pairs=f.observation.pairs.map(q=>q.side==='NO'?{...q,observedAt:iso(T-5000)}:q);
  const before=JSON.stringify(f.observation),packet=createHistory().packet(f.observation,f.spot,T,{});
  assert.equal(packet.current.liveQuoteFreshnessMs,5000);assert.equal(packet.current.liveQuoteStatus.NO.status,'stale');
  assert.equal(packet.current.quoteStatus.NO.status,'fresh');assert.equal(packet.current.observation.pairs.length,2);
  const derived=packet.current.derivedQuoteEstimates[0];assert.equal(derived.side,'NO');
  assert.deepEqual([derived.bidCents,derived.askCents],[40,41]);assert.equal(derived.executable,false);assert.equal(derived.sourceObservedAt,iso(T));
  assert.equal(packet.current.observation.pairs.find(q=>q.side==='NO').observedAt,iso(T-5000));assert.equal(JSON.stringify(f.observation),before);
  const result={choice:'NO',probabilityYes:.1,strength:8};
  const rec=recommendation(result,packet,{state:'none',hold:false});assert.equal(rec.action,'WAIT');assert.ok(rec.reasonCodes.includes('missing_quotes'));
});
test('private owned-tab bridge returns RAM snapshots without storage writes or localhost/provider requests',async()=>{
  let listener;const writes=[],requests=[],messages=[];
  const secret='synthetic-private-canary';
  const chrome={storage:{local:{async get(keys){if(keys==='researchEntryMutation')return {};return Object.fromEntries(keys.map(k=>[k,k==='eventTabId'?1:true]));},async set(value){writes.push(value);}}},
    tabs:{async get(){return {url:'https://robinhood.com/events/synthetic-ticket?source=event_contract_position'};},async sendMessage(id,message){messages.push(message);return {snapshot:{position:{synthetic:secret}},status:{kind:'OFF'}};}},
    runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{chrome,Date,setTimeout,clearTimeout,fetch:async(...args)=>{requests.push(args);return {};}});
  const invoke=sender=>new Promise(resolve=>{if(!listener({type:'privateTicket',event:'READ'},sender,resolve))resolve({rejected:true});});
  assert.equal((await invoke({id:'owned',url:'chrome-extension://owned/sidepanel.html'})).snapshot.position.synthetic,secret);
  assert.equal((await invoke({id:'other',url:'chrome-extension://owned/sidepanel.html'})).rejected,true);
  assertStartupAuthorityOnly(writes);assert.equal(requests.length,0);assert.doesNotMatch(JSON.stringify(messages),/synthetic-private-canary/);
});

test('native FILLED and UNKNOWN receipts never wait on or fail with optional post-reply public metadata',async()=>{
  for(const kind of ['FILLED','UNKNOWN'])for(const failure of ['reject','never_resolve']){
    let listener,nativeReplied=false;const writes=[],requests=[];
    const receipt={order:{kind,result:{id:'synthetic-native-receipt',status:kind}},status:{kind:'OFF'},snapshot:{observedAt:new Date().toISOString(),
      binding:{roundKey:'synthetic-round',documentId:'synthetic-native',sourceUrl:'https://robinhood.com/events/btc-native'},
      orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0,items:[]},position:{state:'held',side:'YES',quantity:1}}};
    const chrome={storage:{local:{async get(keys){
      if(keys==='researchEntryMutation')return {};
      if(nativeReplied)return failure==='reject'?Promise.reject(Error('synthetic metadata unavailable')):new Promise(()=>{});
      assert.ok(Array.isArray(keys),'initial binding/metadata are one bounded existing array read');
      return {eventTabId:1,enabled:true,observation:undefined};
    },async set(value){writes.push(value);}}},tabs:{async get(){return {url:receipt.snapshot.binding.sourceUrl};},async sendMessage(){nativeReplied=true;return structuredClone(receipt);}},
      runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){listener=fn;}}}};
    const context=vm.createContext({chrome,Date,setTimeout,clearTimeout,PublicSettlementProof:require('../extension/public-settlement-proof.js'),
      fetch:async(...args)=>{requests.push(args);throw Error('unexpected HTTP');}});
    vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),context);
    let timer;
    const value=await Promise.race([new Promise(resolve=>listener({type:'privateTicket',event:'READ'},
      {id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve)),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('native reply blocked on optional metadata')),100);})]).finally(()=>clearTimeout(timer));
    assert.equal(value.order.kind,kind);assert.equal(value.snapshot.position.state,'held');
    const retained=vm.runInContext('privateRounds.get("synthetic-round")',context);
    assert.equal(retained.order.kind,kind);assert.equal(retained.publicIdentity,undefined,'missing original public metadata cannot create settlement authority');
    assertStartupAuthorityOnly(writes);assert.deepEqual(requests,[]);
  }
});


test('changed quantity-policy revision pauses Live Sync even when a refreshed proposal keeps the same quantity',()=>{
  const S=require('../extension/order-sizing.js'),r=rig();
  r.context.orderSizing={mode:'manual',manualContracts:1,autoBudgetCents:null,autoMaxContracts:null,revision:1};
  r.proposal.sizing=S.resolve(r.context.orderSizing,{ask:40},40);
  r.machine.setEnabled(true);assert.equal(r.machine.arm(r.proposal).kind,'SYNCING');
  r.context.orderSizing={...r.context.orderSizing,revision:2};
  const newer={...r.proposal,sizing:S.resolve(r.context.orderSizing,{ask:40},40)};
  assert.equal(r.machine.update(newer).kind,'PAUSED');assert.equal(r.machine.status().reason,'sizing_settings_changed');assert.equal(r.writes(),1);
});

test('Live Sync rejects a five-second-old private reservation snapshot',()=>{
  const r=rig();r.setNow(T+5000);r.context.observedAt=iso(T);r.machine.setEnabled(true);
  assert.equal(r.machine.arm(r.proposal).kind,'PAUSED');assert.equal(r.machine.status().reason,'private_snapshot_stale');assert.equal(r.writes(),0);
});
