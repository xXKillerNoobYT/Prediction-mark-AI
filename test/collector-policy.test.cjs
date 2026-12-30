const test = require('node:test');
const assert = require('node:assert/strict');
const {nextStep} = require('../extension/collector-policy.js');
const {intervalSeconds} = require('../extension/market.js');

const start = Date.parse('2026-11-14T23:30:00Z');
const window = {start:new Date(start).toISOString(), end:new Date(start + 900000).toISOString()};
const input = {enabled:true, intervalSeconds:15, window, usableQuote:true};

function exhausted(at=start+900000,command=7){
  return {startedAt:at-450000,lastProgressAt:at-450000,lastReloadAt:at,reloads:3,
    cutoff:at,windowEnd:at,lastNow:at,collectorCommandId:command,controlAttempted:true,hubAttempted:true};
}

test('a new command resets exhausted public recovery while the same command retains its reload cap',()=>{
  const cutoff=start+900000,state=exhausted(cutoff);
  const prior={...input,window,usableQuote:false,currentControlObserved:true,collectorCommandId:7,now:cutoff+6000};
  const held=nextStep(state,prior);assert.equal(held.status,'recovery_failed');assert.equal(held.state.reloads,3);
  const stopped=nextStep(held.state,{...prior,enabled:false});assert.equal(stopped.action,'STOP');
  const resumed=nextStep(stopped.state,{...prior,collectorCommandId:8,now:cutoff+7000});
  assert.equal(resumed.action,'CLICK_CURRENT');assert.equal(resumed.state.reloads,0);
  assert.equal(resumed.state.collectorCommandId,8);
  const repeated=nextStep(resumed.state,{...prior,collectorCommandId:8,now:cutoff+8000});
  assert.equal(repeated.action,'WAIT');assert.equal(repeated.state.reloads,0);
  for(const command of [undefined,null,'8',8.5,6]){
    const invalid=nextStep(state,{...prior,collectorCommandId:command,now:cutoff+9000});
    assert.equal(invalid.action,'WAIT');assert.equal(invalid.status,'command_uncertain');assert.equal(invalid.state.reloads,3);
  }
});

test('recovery discovery episodes retry after capped backoff without granting a fourth reload',()=>{
  const cutoff=start+900000,state=exhausted(cutoff),at=now=>({...input,window,usableQuote:false,atHub:true,
    collectorCommandId:7,now,discoveryObserved:true});
  let result=nextStep(state,at(cutoff+59999));assert.equal(result.status,'recovery_failed');
  let time=cutoff+60000;
  for(const cooldown of [60000,120000,240000,300000,300000]){
    result=nextStep(result.state,at(time));
    assert.equal(result.resetDiscovery,true);assert.equal(result.state.reloads,3);
    for(let hop=0;hop<3;hop++){
      time+=5000;result=nextStep(result.state,at(time));
      assert.equal(result.navigationAllowed,true);assert.equal(result.action,'WAIT');assert.equal(result.state.reloads,3);
      const early=nextStep(result.state,at(time+1));assert.equal(early.navigationAllowed,false);
    }
    const waiting=nextStep(result.state,at(time+cooldown-1));
    assert.equal(waiting.status,'recovery_failed');assert.equal(waiting.navigationAllowed,false);assert.equal(waiting.state.reloads,3);
    time+=cooldown;result=waiting;
  }
  const fresh={start:new Date(cutoff+1800000).toISOString(),end:new Date(cutoff+2700000).toISOString()};
  const recovered=nextStep(result.state,{...input,window:fresh,collectorCommandId:7,now:cutoff+1800001});
  assert.equal(recovered.action,'OBSERVE');assert.equal(recovered.state.reloads,0);
});

test('ineffective current-event navigation falls back once with time left before the recovery deadline',()=>{
  const cutoff=start+900000;
  const at=offset=>({...input,usableQuote:false,currentControlObserved:true,now:cutoff+offset});
  let result=nextStep(null,at(0));assert.equal(result.status,'boundary_wait');
  result=nextStep(result.state,at(5000));assert.equal(result.action,'CLICK_CURRENT');
  result=nextStep(result.state,at(29999));assert.equal(result.action,'WAIT');
  result=nextStep(result.state,at(30000));assert.equal(result.action,'FIND_CURRENT');
  assert.equal(result.state.hubAttempted,true);
  result=nextStep(result.state,at(31000));assert.equal(result.action,'WAIT');
  const current={start:new Date(cutoff).toISOString(),end:new Date(cutoff+900000).toISOString()};
  result=nextStep(result.state,{...input,window:current,now:cutoff+40000});
  assert.equal(result.action,'OBSERVE');assert.equal(result.state.hubAttempted,false);
  assert.equal(result.state.reloads,0);
  result=nextStep(result.state,{...input,window:current,now:cutoff+100000});
  assert.equal(result.action,'OBSERVE');
});

test('missing current-event control or title falls back after boundary hydration without repeated hub navigation',()=>{
  const healthy=nextStep(null,{...input,now:start+840000});
  for(const missingWindow of [window,null]){
    let result=nextStep(healthy.state,{...input,window:missingWindow,usableQuote:false,now:start+904999});
    assert.equal(result.action,'WAIT');
    result=nextStep(result.state,{...input,window:missingWindow,usableQuote:false,now:start+905000});
    assert.equal(result.action,'FIND_CURRENT');
    for(const offset of [6000,30000,31000,45000,60000]){
      result=nextStep(result.state,{...input,window:missingWindow,usableQuote:false,now:start+900000+offset});
      assert.equal(result.action,'WAIT');assert.equal(result.state.hubAttempted,true);
    }
  }
});

test('interval storage boundary accepts only integer seconds from one through sixty', () => {
  for (const [value, expected] of [[0,1], [1,1], [5,5], [60,60], [61,1], ['1',1], ['abc',1], [1.5,1]]) {
    assert.equal(intervalSeconds(value), expected);
  }
});

test('one-second burst begins in the final minute and ends on a verified next window', () => {
  assert.equal(nextStep(null, {...input, now:start + 800000}).delayMs, 15000);
  const final = nextStep(null, {...input, now:start + 840000});
  assert.equal(final.delayMs, 1000);
  const rollover = nextStep(final.state, {...input, usableQuote:false,
    currentControlObserved:true, now:start + 905000});
  assert.equal(rollover.action, 'CLICK_CURRENT');
  assert.equal(rollover.delayMs, 1000);
  const next = {start:new Date(start + 900000).toISOString(), end:new Date(start + 1800000).toISOString()};
  assert.equal(nextStep(rollover.state, {...input, window:next, now:start + 906000}).delayMs, 15000);
});

test('rollover control is attempted before bounded recovery reloads', () => {
  let result = nextStep(null, {...input, usableQuote:false, currentControlObserved:true, now:start + 905000});
  assert.equal(result.action, 'CLICK_CURRENT');
  assert.equal(nextStep(result.state, {...input, usableQuote:false, now:start + 914999}).action, 'WAIT');
  for (let attempt=1; attempt<=3; attempt++) {
    result = nextStep({...result.state,hubAttempted:true}, {...input, usableQuote:false, now:start + 900000 + [65000,185000,425000][attempt-1]});
    assert.equal(result.action, 'RELOAD');
    assert.equal(result.state.reloads, attempt);
  }
  const failed = nextStep(result.state, {...input, usableQuote:false, now:start + 1325001});
  assert.equal(failed.action, 'WAIT');
  assert.equal(failed.status, 'recovery_failed');
  assert.equal(failed.delayMs, 59999);
  assert.equal(nextStep(failed.state, {...input, enabled:false, now:start + 1330000}).action, 'STOP');
});

test('healthy polls and interval edits preserve same-window reload attempts and never reload a healthy page',()=>{
  let result=nextStep(null,{...input,usableQuote:false,now:start});
  assert.equal(nextStep(result.state,{...input,usableQuote:false,now:start+59999}).action,'WAIT');
  result=nextStep(result.state,{...input,usableQuote:false,now:start+60000});assert.equal(result.action,'RELOAD');
  const healthy=nextStep(result.state,{...input,now:start+61000});assert.equal(healthy.action,'OBSERVE');
  assert.equal(healthy.state.reloads,1);assert.equal(healthy.state.lastReloadAt,start+60000);
  const edited=nextStep(healthy.state,{...input,intervalSeconds:1,usableQuote:false,now:start+62000});
  assert.equal(edited.action,'WAIT');assert.equal(edited.state.reloads,1);
  const expired=nextStep(edited.state,{...input,usableQuote:true,now:start+900001});
  assert.equal(expired.state.reloads,1);assert.notEqual(expired.action,'OBSERVE');
});

test('discovery burst expires and missing data cannot create an endless fast loop', () => {
  const discovery = {enabled:true, intervalSeconds:5, window:null, usableQuote:false};
  const first = nextStep(null, {...discovery, now:start});
  assert.equal(first.delayMs, 1000);
  const later = nextStep(first.state, {...discovery, now:start + 60001});
  assert.equal(later.delayMs, 5000);
  assert.equal(later.action, 'RELOAD');
});

test('an observed current-event control remains eligible once after reloads exhaust, without a fourth reload',()=>{
  const state={startedAt:start,lastProgressAt:start,lastReloadAt:start+45000,reloads:3,cutoff:null,controlAttempted:false};
  const result=nextStep(state,{...input,usableQuote:false,currentControlObserved:true,now:start+1000000});
  assert.equal(result.action,'CLICK_CURRENT');assert.equal(result.state.reloads,3);
  const failed=nextStep(result.state,{...input,usableQuote:false,currentControlObserved:true,now:start+1001000,
    navigationStartedAt:start+1000000,navigationPending:true});
  assert.equal(failed.action,'WAIT');assert.equal(failed.status,'verifying');
  const next={start:new Date(start+900000).toISOString(),end:new Date(start+1800000).toISOString()};
  const verified=nextStep(result.state,{...input,window:next,now:start+1001000});
  assert.equal(verified.action,'OBSERVE');assert.equal(verified.state.reloads,0);
});

test('a validated newer command replaces the old attempted navigation and exhausted reloads',()=>{
  const state={startedAt:start,lastProgressAt:start,lastReloadAt:start+420000,reloads:3,cutoff:start+900000,
    controlAttempted:true,controlCommandId:6,hubAttempted:true,windowEnd:start+900000};
  const resume={...input,usableQuote:false,currentControlObserved:true,now:start+1000000,collectorCommandId:7};
  const first=nextStep(state,resume);assert.equal(first.action,'CLICK_CURRENT');assert.equal(first.state.reloads,0);
  const repeated=nextStep(first.state,{...resume,now:resume.now+1000});
  const navigating=nextStep(first.state,{...resume,now:resume.now+1000,navigationStartedAt:resume.now,navigationPending:true});
  assert.equal(navigating.action,'WAIT');assert.equal(navigating.status,'verifying');assert.equal(navigating.state.reloads,0);
  assert.equal(repeated.action,'FIND_CURRENT');assert.equal(repeated.state.reloads,0);assert.equal(repeated.state.collectorCommandId,7);
});

test('an ineffective discovery episode expires and retries without renewing reload authority',()=>{
  const cutoff=start+900000,at=now=>({...input,window,usableQuote:false,atHub:true,collectorCommandId:7,now});
  const first=nextStep(exhausted(cutoff),at(cutoff+60000));assert.equal(first.resetDiscovery,true);
  const empty=nextStep(first.state,at(cutoff+61000));assert.equal(empty.navigationAllowed,false);
  const expired=nextStep(empty.state,at(cutoff+90000));
  assert.equal(expired.status,'recovery_failed');assert.equal(expired.state.reloads,3);
  assert.equal(expired.state.discoveryRecovery.remaining,0);
  const early=nextStep(expired.state,at(cutoff+149999));assert.equal(early.status,'recovery_failed');
  const retry=nextStep(early.state,at(cutoff+150000));
  assert.equal(retry.resetDiscovery,true);assert.equal(retry.state.discoveryRecovery.attempts,2);
  assert.equal(retry.state.reloads,3);
  const stop=nextStep(retry.state,{...at(cutoff+150001),enabled:false});assert.equal(stop.action,'STOP');
  const backward=nextStep(retry.state,at(cutoff+149000));assert.equal(backward.status,'clock_uncertain');
});

test('boundary grace and early fallback leave room for discovery before the two-minute deadline',()=>{
  const at=offset=>({...input,usableQuote:false,currentControlObserved:true,now:start+900000+offset});
  for(const offset of [0,1,4999]){
    const r=nextStep(null,at(offset));assert.equal(r.action,'WAIT');assert.equal(r.status,'boundary_wait');
  }
  const clicked=nextStep(null,at(5000));assert.equal(clicked.action,'CLICK_CURRENT');
  const prior={...clicked.state,lastProgressAt:start+929999};
  assert.equal(nextStep(prior,at(29999)).action,'WAIT');
  const catchup=nextStep(prior,at(30000));assert.equal(catchup.action,'FIND_CURRENT');assert.equal(catchup.status,'catching_up');
  assert.equal(catchup.state.hubAttempted,true);
  assert.notEqual(nextStep(catchup.state,at(121000)).action,'FIND_CURRENT');
});

test('invalid quarter alignment and backward clocks never establish a current market',()=>{
  const shifted={start:new Date(start+60000).toISOString(),end:new Date(start+960000).toISOString()};
  assert.notEqual(nextStep(null,{...input,window:shifted,now:start+120000}).action,'OBSERVE');
  const first=nextStep(null,{...input,now:start+10000});
  const reversed=nextStep(first.state,{...input,now:start+9000});
  assert.equal(reversed.status,'clock_uncertain');assert.equal(reversed.action,'WAIT');
});

test('a transient missing quote or title in an established current round never triggers early catch-up',()=>{
  const old=nextStep(null,{...input,now:start+240000});
  const healthy=nextStep(old.state,{...input,now:start+840000});
  for(const value of [window,null]){
    const missing=nextStep(healthy.state,{...input,window:value,usableQuote:false,now:start+858000});
    assert.equal(missing.action,'WAIT');assert.equal(missing.state.hubAttempted,false);
    assert.notEqual(missing.status,'catching_up');assert.equal(missing.state.reloads,0);
  }
});

test('a current round with sustained missing quotes uses bounded reloads instead of hub discovery',()=>{
  const healthy=nextStep(null,{...input,now:start+240000});
  const missing=nextStep(healthy.state,{...input,usableQuote:false,now:start+300000});
  assert.equal(missing.action,'RELOAD');assert.equal(missing.state.reloads,1);
  assert.equal(missing.state.hubAttempted,false);
  const repeated=nextStep(missing.state,{...input,usableQuote:false,now:start+301000});
  assert.equal(repeated.action,'WAIT');assert.equal(repeated.state.reloads,1);
});

test('navigation and new-document hydration receive five seconds without renewing the reload budget',()=>{
  const at=start+1080000;
  const state={startedAt:start,lastProgressAt:start,reloads:2,lastReloadAt:start+60000,cutoff:start+900000,
    windowEnd:start+900000,controlAttempted:true,hubAttempted:false};
  for(const value of [null,window]){
    let result;
    for(const offset of [0,1,4999]){
      result=nextStep(result?.state||state,{...input,window:value,usableQuote:false,now:at+offset,
        navigationStartedAt:at,navigationPending:true});
      assert.equal(result.action,'WAIT');assert.equal(result.status,'verifying');
      assert.equal(result.state.reloads,2);assert.equal(result.state.hubAttempted,false);
    }
    const expired=nextStep(result.state,{...input,window:value,usableQuote:false,now:at+5000,navigationStartedAt:at,navigationPending:true});
    assert.equal(expired.action,'FIND_CURRENT');assert.equal(expired.state.reloads,2);
  }
  const next={start:new Date(start+900000).toISOString(),end:new Date(start+1800000).toISOString()};
  assert.equal(nextStep(state,{...input,window:next,now:at,navigationStartedAt:at,navigationPending:true}).action,'OBSERVE');
});

test('missing title after a known cutoff permits early catch-up even when another progress field advanced',()=>{
  const healthy=nextStep(null,{...input,now:start+840000});
  const state={...healthy.state,lastProgressAt:start+904999};
  assert.equal(nextStep(state,{...input,window:null,usableQuote:false,now:start+904999}).action,'WAIT');
  assert.equal(nextStep(state,{...input,window:null,usableQuote:false,now:start+905000}).action,'FIND_CURRENT');
});
