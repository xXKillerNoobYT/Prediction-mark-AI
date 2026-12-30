'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createSafetySupervisor,assess}=require('../companion/safety-supervisor.cjs');
const {createIncidentStore,validState}=require('../companion/incident-store.cjs');
const Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
const start=Date.parse('2026-11-15T21:00:00.000Z');
function input(now,windowStart=start){const at=new Date(now).toISOString();return {connection:{connected:true,generation:'test'},collectorStopped:false,
  snapshot:{observedAt:at,spotContext:{observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'},sourceHealth:{sourceStatus:'fresh'},
    window:{start:new Date(windowStart).toISOString(),end:new Date(windowStart+900000).toISOString()},
    quoteStatus:{YES:{status:'fresh',bid:40,ask:42,observedAt:at},NO:{status:'fresh',bid:57,ask:59,observedAt:at}},
    acquisition:{generation:'test'},liveUsable:true,liveMissing:[],logStatus:'recording'}};}

for(const side of ['YES','NO'])test('one fresh actual leg stays healthy with a stale opposite '+side+' quote',()=>{
 const now=start+10000,p=input(now),other=side==='YES'?'NO':'YES';
 Object.assign(p.snapshot.quoteStatus[side],{status:'partial',ask:null,bidStatus:'fresh',askStatus:'unavailable'});
 Object.assign(p.snapshot.quoteStatus[other],{status:'stale',bidStatus:'stale',askStatus:'stale',observedAt:new Date(now-6000).toISOString()});
 const before=structuredClone(p),a=assess(p,now);assert.equal(a.ready,true);assert.deepEqual(a.reasons,[]);assert.deepEqual(p,before);
 p.snapshot.quoteStatus[side].observedAt=new Date(now-5000).toISOString();p.snapshot.quoteStatus[side].status='stale';
 const stale=assess(p,now);assert.equal(stale.ready,false);assert.ok(stale.reasons.includes('quotes_stale'));
 for(const q of Object.values(p.snapshot.quoteStatus))Object.assign(q,{status:'unavailable',bid:null,ask:null});
 const missing=assess(p,now);assert.equal(missing.ready,false);assert.ok(missing.reasons.includes('quotes_missing'));
});
test('stale required input pauses immediately, queues once, and needs explicit fresh acknowledgement',()=>{
  let now=start+10000,saved=null,queued=0;const store={supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save:v=>{assert.ok(validState(v));saved=structuredClone(v);}};
  const s=createSafetySupervisor({now:()=>now,store,onIncident:()=>queued++});const fresh=input(now);
  assert.equal(s.observe(fresh).ready,true);now+=5000;const paused=s.observe(fresh);
  assert.equal(paused.state,'paused');assert.equal(paused.ready,false);assert.ok(paused.reasons.includes('event_stale'));assert.equal(queued,0);
  now+=15000;s.observe(fresh);s.observe(fresh);assert.equal(queued,1);assert.equal(saved.incidents.length,1);
  assert.equal(s.resume(paused.incidentId),false);
  assert.equal(s.observe(input(now)).state,'paused');assert.equal(s.status().resumeAvailable,true);
  assert.equal(s.resume('wrong'),false);assert.equal(s.resume(paused.incidentId),true);assert.equal(s.status().state,'healthy');
});

function boundInput(now){const p=input(now);Object.assign(p.snapshot,{roundKey:'round-1',eventUrl:'https://robinhood.com/events/synthetic',
  terms:{threshold:'100.00',condition:'at-or-above'},exchangeContractId:'contract-1'});return p;}

const worker='11111111-1111-4111-8111-111111111111';
function workerInput(now,generation='first',instanceId=worker){const p=boundInput(now);
  p.connection={connected:true,generation,instanceId};p.snapshot.acquisition.generation=generation;return p;}

const firstInstrument='aaaa0000-1000-4001-8002-111111111111',secondInstrument='bbbb0000-1000-4001-8002-111111111111';
function priorOrderFixture({restore=false,legacy=false,disk=null,cyclesBack=null,incidentOffset=10000}={}){
  const nextStart=Date.parse('2027-01-01T00:00:00.000Z');
  const prior=cyclesBack===null?0:(nextStart-start)/900000-cyclesBack;
  let at=start+prior*900000+incidentOffset,saved,failSave=false;
  const store={supported:true,load:()=>disk?disk.load():structuredClone(saved??{version:1,activeId:null,incidents:[]}),
    save:v=>{if(failSave)throw Error('fixture storage unavailable');assert.ok(validState(v));disk?.save(v);saved=structuredClone(v);}};
  const create=()=>createSafetySupervisor({now:()=>at,store});
  let supervisor=create();
  const old=verifiedWorkerInput(at,prior,'original',firstInstrument);
  const issue=supervisor.observe({...old,executionUncertain:true,executionIssueRound:old.snapshot.roundKey});
  assert.equal(saved.incidents[0].executionRoundKey,old.snapshot.roundKey);
  if(legacy){delete saved.incidents[0].executionRoundKey;saved.incidents[0].reasonCodes.push('round_expired','event_missing','capture_unpaired','source_unverified','transport_disconnected');}
  if(restore||legacy)supervisor=create();
  at=nextStart+1000;
  const next=verifiedWorkerInput(at,(nextStart-start)/900000,'current',secondInstrument);
  const current={...next,executionUncertain:restore||legacy?null:true,...(restore||legacy?{}:{executionIssueRound:old.snapshot.roundKey})};
  const before=supervisor.observe(current);
  assert.equal(before.incidentId,issue.incidentId);
  const row={roundKey:old.snapshot.roundKey,...old.snapshot.window};
  const proof={incidentId:issue.incidentId,observerGeneration:'current',roundKey:next.snapshot.roundKey,
    eventId:'99999999-1111-4111-8111-111111111111',instrumentId:secondInstrument,symbol:'KXBTC15M-SYNTHETIC',
    contractFingerprint:Public.contractFingerprint(next.observation),priorOrderMarkets:[row]};
  return {supervisor,proof,row,current,old,create,saveFails:()=>{failSave=true;},advance:ms=>{at+=ms;},
    admit:()=>supervisor.scopePriorOrderStart(proof,next.observation,true)};
}

test('prior incident window for a bounded history lookup survives restart and legacy records',()=>{
  for(const options of [{},{restore:true},{legacy:true}]){
    const f=priorOrderFixture(options);
    assert.equal(f.supervisor.status().priorExecutionWindowStart,f.row.start);
    assert.deepEqual(f.proof.priorOrderMarkets,[f.row]);
    assert.equal(f.admit(),true);
    assert.equal(f.supervisor.status().priorExecutionWindowStart,undefined);
  }
});

test('explicit prior-order Start retires only the old dated market supervisor hold across years and restart',()=>{
  for(const options of [{},{restore:true},{legacy:true}]){
    const f=priorOrderFixture(options),before=f.supervisor.incidents()[0];
    assert.equal(f.admit(),true);
    const after=f.supervisor.incidents()[0];
    assert.deepEqual(after.reasonCodes,before.reasonCodes);assert.deepEqual(after.window,before.window);
    assert.equal(after.id,before.id);assert.equal(after.acknowledged,false);assert.equal(after.firstSeenAt,before.firstSeenAt);assert.ok(after.resolvedAt);
    const supervisor=f.create(),current=supervisor.observe({...f.current,executionUncertain:null,executionIssueRound:undefined});
    assert.equal(current.ready,true);assert.equal(current.incidentId,null);
    const newIssue=supervisor.observe({...f.current,executionUncertain:true,executionIssueRound:f.current.snapshot.roundKey});
    assert.equal(newIssue.ready,false);assert.notEqual(newIssue.incidentId,before.id);
    assert.equal(supervisor.scopePriorOrderStart(f.proof,f.current.observation,true),false);
  }
});

test('prior-order Start rejects ambiguous, current, malformed or missing evidence, stale clocks and unrelated faults',()=>{
  const bad={
    duplicate:f=>f.proof.priorOrderMarkets.push({...f.row}),missing:f=>f.proof.priorOrderMarkets=[],
    wrongWindow:f=>f.proof.priorOrderMarkets[0]={roundKey:f.current.snapshot.roundKey,...f.current.snapshot.window},
    mismatchedKey:f=>f.proof.priorOrderMarkets[0].roundKey=f.current.snapshot.roundKey,
    wrongIncident:f=>f.proof.incidentId='different',wrongGeneration:f=>f.proof.observerGeneration='original',
    wrongFingerprint:f=>f.proof.contractFingerprint+='changed',currentRound:f=>f.proof.roundKey=f.row.roundKey,
    wrongEvent:f=>f.proof.eventId=firstInstrument,wrongSymbol:f=>f.proof.symbol+='-other',wrongExchange:f=>f.proof.instrumentId=firstInstrument,
    activeCurrent:f=>{f.supervisor.observe({...f.current,executionUncertain:true,executionIssueRound:f.current.snapshot.roundKey});},
    unknownCurrent:f=>{f.supervisor.observe({...f.current,executionUncertain:true,executionIssueRound:undefined});},
    disconnected:f=>{f.supervisor.observe({...f.current,connection:{...f.current.connection,connected:false}});},
    stale:f=>f.advance(5000),reversed:f=>f.advance(-2000),
    wrongInstrument:f=>{f.current.observation={...f.current.observation,exchangeContractId:firstInstrument};},
    archive:f=>{f.supervisor.observe({...f.current,snapshot:{...f.current.snapshot,logStatus:'unavailable'}});},
    stop:f=>{f.supervisor.observe({...f.current,collectorStopped:true});},
    conflict:f=>{const current=structuredClone(f.current);current.snapshot.quoteStatus.NO.status='conflicting';f.supervisor.observe(current);f.supervisor.observe(f.current);},
    storage:f=>f.saveFails()
  };
  for(const [name,change]of Object.entries(bad)){
    const f=priorOrderFixture();change(f);
    assert.equal(f.supervisor.scopePriorOrderStart(f.proof,f.current.observation,true),false,name);
    assert.equal(f.supervisor.incidents()[0].resolvedAt,null,name);
  }
  const f=priorOrderFixture();assert.equal(f.supervisor.scopePriorOrderStart(f.proof,f.current.observation,false),false);
});

function targetPriorFixture(options={restore:true}){
  const {supervisor,current,proof}=priorOrderFixture(options);
  const o=current.observation,symbol='BTC15M-26DEC311915-15';
  const about=`Will BTC be at or above the $${o.terms.threshold} target price at the end of the 15-minute window (7:00 PM - 7:15 PM EST)? `
    +"The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "
    +"Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 7:15 PM EST on Thursday, December 31, 2026.";
  const terms=Market.parseAbout(about,o.title,o.window);
  const observation=Public.sanitizeObservation({...o,terms,pairs:o.pairs.map(p=>({...p,quoteEvidence:{...p.quoteEvidence,symbol}}))});
  const snapshot=Public.snapshot(observation,current.spot,false,'recording',Date.parse(o.observedAt));
  assert.equal(Market.settlementFamily(snapshot),'closing_brti_at_least_target');
  const status=supervisor.observe({...current,observation,snapshot});
  assert.equal(status.ratingsOnlyReady,true);assert.equal(status.resumeAvailable,false);
  const attempt={...proof,symbol,contractFingerprint:Public.contractFingerprint(observation)};
  const audit={schema:'manual-current-entry-audit/v1',contractFingerprint:attempt.contractFingerprint,
    roundKey:attempt.roundKey,coverageStartedAt:start,validatedAt:Date.parse(o.observedAt)};
  return {supervisor,attempt,observation,audit,current:{...current,observation,snapshot}};
}

for(const mode of ['manual','auto'])test('P0 '+mode+' target scopes only a verified earlier attempt at one and eight cycles',()=>{
  for(const cyclesBack of [1,8])for(const restore of [false,true]){
    const {supervisor,attempt,observation,audit}=targetPriorFixture({restore,cyclesBack});
    const before=supervisor.incidents()[0];
    assert.equal(Date.parse(observation.window.start)-Date.parse(before.window.start),cyclesBack*900000);
    const proof={...attempt,priorOrderMarkets:restore?[]:attempt.priorOrderMarkets,currentEntryAudit:{...audit,schema:mode+'-current-entry-audit/v1'}};
    assert.equal(supervisor.scopePriorOrderStart(proof,observation,true),true);
    const old=supervisor.incidents()[0];
    assert.equal(old.executionRoundKey,before.executionRoundKey);
    assert.deepEqual(old.reasonCodes,before.reasonCodes);
    assert.equal(old.acknowledged,false);
    assert.equal(supervisor.status().incidentId,null);
    assert.equal(supervisor.scopePriorOrderStart(proof,observation,true),false);
  }
  for(const fault of ['current','unknown','clock','partial','expired','stale','mixed','missing capture']){
    const {supervisor,attempt,observation,audit,current}=targetPriorFixture({cyclesBack:1});
    const proof={...attempt,currentEntryAudit:{...audit,schema:mode+'-current-entry-audit/v1'}};
    if(fault==='current'||fault==='unknown')supervisor.observe({...current,executionIssueRound:fault==='current'?attempt.roundKey:undefined});
    if(fault==='clock')proof.currentEntryAudit.validatedAt++;
    if(fault==='partial')proof.currentEntryAudit.coverageStartedAt=Date.parse(supervisor.incidents()[0].firstSeenAt)+1;
    if(fault==='expired')proof.currentEntryAudit.validatedAt-=5000;
    if(fault==='stale')proof.currentEntryAudit.validatedAt-=1001;
    if(fault==='mixed')proof.currentEntryAudit.mode=mode;
    const before=supervisor.incidents();
    assert.equal(supervisor.scopePriorOrderStart(proof,observation,fault!=='missing capture'),false,fault);
    assert.deepEqual(supervisor.incidents(),before);
  }
});

for(const mode of ['manual','auto'])test('P0 '+mode+' mid-window coverage requires the exact historical key, window and incident',()=>{
  for(const cyclesBack of [1,8])for(const scenario of ['covered','equal','late','no row','other key','other window','acknowledged','unknown','current']){
    const {supervisor,attempt,observation,audit,current}=targetPriorFixture({cyclesBack,incidentOffset:90000,restore:true});
    const issue=supervisor.incidents()[0],first=Date.parse(issue.firstSeenAt),row=attempt.priorOrderMarkets[0];
    const enrolled=Date.parse(row.start)+60000;
    assert.equal(first-enrolled,30000);
    audit.schema=mode+'-current-entry-audit/v1';
    audit.coverageStartedAt=scenario==='equal'?first:scenario==='late'?first+1:enrolled;
    if(scenario==='no row')attempt.priorOrderMarkets=[];
    if(scenario==='other key')row.roundKey=row.roundKey.replace(/\|[^|]+$/,'|51.23');
    if(scenario==='other window'){
      const older=verifiedWorkerInput(Date.parse(row.start)-1000,(Date.parse(row.start)-start)/900000-1);
      attempt.priorOrderMarkets=[{roundKey:older.snapshot.roundKey,...older.snapshot.window}];
    }
    if(scenario==='acknowledged')assert.equal(supervisor.acknowledge(issue.id),true);
    if(scenario==='unknown'||scenario==='current')supervisor.observe({...current,executionUncertain:true,
      executionIssueRound:scenario==='current'?attempt.roundKey:undefined});
    const before=supervisor.incidents(),expected=scenario==='covered'||scenario==='equal';
    assert.equal(supervisor.scopePriorOrderStart({...attempt,currentEntryAudit:audit},observation,true),expected,scenario);
    if(!expected)assert.deepEqual(supervisor.incidents(),before,scenario);
    else{
      const saved=supervisor.incidents()[0];
      assert.equal(saved.executionRoundKey,issue.executionRoundKey);
      assert.equal(saved.acknowledged,false);
      assert.equal(supervisor.status().incidentId,null);
    }
  }
});

test('Manual target accepts an audited later market and preserves the old incident and order context',()=>{
  for(const restore of [true,false]){
    const {supervisor,attempt,observation,audit}=targetPriorFixture({restore});
    const old=supervisor.incidents()[0];
    const entry={...attempt,currentEntryAudit:audit,priorOrderMarkets:restore?[]:attempt.priorOrderMarkets};
    assert.equal(require('../companion/safety-supervisor.cjs').priorStartProofShape(entry,audit.validatedAt),false);
    assert.equal(supervisor.scopePriorOrderStart(entry,observation,true),true);
    const [archived]=supervisor.incidents();
    assert.equal(supervisor.status().incidentId,null);
    assert.ok(archived.resolvedAt);
    assert.equal(archived.acknowledged,false);
    for(const field of ['id','window','executionRoundKey','reasonCodes','firstSeenAt'])assert.deepEqual(archived[field],old[field]);
    assert.equal(supervisor.scopePriorOrderStart(entry,observation,true),false);
  }
});

test('Manual target requires exact incident coverage, market, contemporaneous capture and current audit',()=>{
  for(const [label,change] of [
    ['legacy schema',a=>a.schema='current-entry-audit/v1'],
    ['partial coverage without history',(a,p)=>{a.coverageStartedAt=start+1;p.priorOrderMarkets=[];}],
    ['expired audit',a=>a.validatedAt-=5000],
    ['prior window',a=>a.validatedAt-=1001],
    ['future',a=>a.validatedAt++],
    ['other contract',a=>a.contractFingerprint+='x'],
    ['other round',a=>a.roundKey+='x'],
    ['unexpected field',a=>a.mode='manual'],
    ['unbound old attempt',()=>{}],
    ['mismatched generation',(_,p)=>p.observerGeneration='different'],
    ['missing capture',()=>{}],
  ]){
    const {supervisor,attempt,observation,audit}=targetPriorFixture({restore:true,legacy:label==='unbound old attempt'});
    const before=supervisor.incidents();
    change(audit,attempt);
    assert.equal(supervisor.scopePriorOrderStart({...attempt,currentEntryAudit:audit},observation,label!=='missing capture'),false,label);
    assert.deepEqual(supervisor.incidents(),before);
  }
});

test('the closing BRTI target family retains the earlier execution hold without a Manual audit',()=>{
  const {supervisor,attempt,observation}=targetPriorFixture();
  const incident=supervisor.incidents()[0],codes=[];
  assert.equal(supervisor.scopePriorOrderStart(attempt,observation,true,reason=>codes.push(reason)),false);
  assert.deepEqual(codes,['promotion_scope_market']);
  assert.deepEqual(supervisor.incidents()[0],incident);
});

test('earlier-order scope reports a typed failure without touching the durable hold',()=>{
  for(const [reason,change] of [
    ['promotion_scope_incident',f=>{f.proof.incidentId='different';}],
    ['promotion_scope_market',f=>{f.proof.instrumentId=firstInstrument;}],
    ['promotion_scope_history',f=>{f.proof.priorOrderMarkets=[];}],
    ['promotion_scope_capture',f=>{f.advance(5000);}],
    ['promotion_scope_persistence',f=>f.saveFails()]
  ]){
    const f=priorOrderFixture(),codes=[];
    const original=f.supervisor.incidents()[0];
    change(f);
    assert.equal(f.supervisor.scopePriorOrderStart(f.proof,f.current.observation,true,code=>codes.push(code)),false);
    assert.deepEqual(codes,[reason]);assert.deepEqual(f.supervisor.incidents()[0],original);
  }
  const f=priorOrderFixture(),codes=[];
  assert.equal(f.supervisor.scopePriorOrderStart(f.proof,f.current.observation,true,code=>codes.push(code)),true);
  assert.deepEqual(codes,[]);
});

test('a new active issue in a different market remains ambiguous after restart even if the old journal proof is replayed',()=>{
  const f=priorOrderFixture();
  f.supervisor.observe({...f.current,executionUncertain:true,executionIssueRound:f.current.snapshot.roundKey});
  const restored=f.create();restored.observe({...f.current,executionUncertain:null,executionIssueRound:undefined});
  assert.equal(restored.incidents()[0].executionRoundKey,null);
  assert.equal(restored.scopePriorOrderStart(f.proof,f.current.observation,true),false);
});

test('public faults preserve a known execution market and require a new paired capture before explicit Start',()=>{
  const faults={
    instrument:value=>{value.snapshot.exchangeContractId=firstInstrument;},
    identity:value=>{value.identityConflict=true;},
    quote:value=>{value.snapshot.quoteStatus.YES.status='conflicting';},
    transport:value=>{Object.assign(value.connection,{hardDisconnectSequence:1,lastDisconnectReason:'invalid_message'});}
  };
  for(const [name,fault] of Object.entries(faults)){
    const f=priorOrderFixture(),bad=structuredClone(f.current);
    fault(bad);f.supervisor.observe(bad);
    assert.equal(f.supervisor.incidents()[0].executionRoundKey,f.row.roundKey,name);
    assert.equal(f.admit(),false,name);
    const generation=name==='transport'?'reconnected':'current';
    const connection={...bad.connection,generation},quarter=(Date.parse(f.current.snapshot.window.start)-start)/900000;
    const at=Date.parse(f.current.snapshot.observedAt),cycle=f.current.snapshot.acquisition.cycleId;
    const next=(offset,id)=>{
      const sample=verifiedWorkerInput(at+offset,quarter,generation,secondInstrument);
      Object.assign(sample,{connection,executionUncertain:true,executionIssueRound:f.row.roundKey});
      sample.snapshot.acquisition.cycleId=id;sample.observation.acquisition.cycleId=id;
      return sample;
    };
    f.proof.observerGeneration=generation;
    const admit=sample=>f.supervisor.scopePriorOrderStart(f.proof,sample.observation,true);
    const replay=next(0,cycle);f.supervisor.observe(replay);assert.equal(admit(replay),false,name);
    f.advance(100);
    if(name!=='transport'){
      const sameCycle=next(100,cycle);
      f.supervisor.observe(sameCycle);assert.equal(admit(sameCycle),false,name);
    }
    const current=next(100,cycle+1);
    for(const [read,source] of [['eventReadAt','sourceHealth'],['spotReadAt','spotContext']]){
      const mixed=structuredClone(current),oldAt=f.current.snapshot.observedAt;
      mixed.snapshot.acquisition[read]=oldAt;mixed.snapshot[source].lastReadAt=oldAt;
      mixed.observation.acquisition[read]=oldAt;
      f.supervisor.observe(mixed);assert.equal(admit(mixed),false,name+' '+read);
    }
    f.supervisor.observe(current);
    const staleIdentity=structuredClone(current.observation);
    staleIdentity.pairs[1].quoteEvidence.domCorroboratedAt=f.current.snapshot.observedAt;
    assert.equal(f.supervisor.scopePriorOrderStart(f.proof,staleIdentity,true),false,name);
    if(name==='identity'){
      for(const pair of current.observation.pairs){
        pair.provenance='companion-public-book';
        Object.assign(pair.quoteEvidence,{kind:'companion-public-book',identityVerifiedAt:current.snapshot.observedAt,metadataReceivedAt:current.snapshot.observedAt});
      }
      for(const key of ['identityVerifiedAt','metadataReceivedAt']){
        const cached=structuredClone(current.observation);
        cached.pairs[0].quoteEvidence[key]=f.current.snapshot.observedAt;
        assert.equal(f.supervisor.scopePriorOrderStart(f.proof,cached,true),false,key);
      }
    }
    assert.equal(f.supervisor.scopePriorOrderStart(f.proof,current.observation,false),false,name);
    assert.equal(admit(current),true,name);
    assert.equal(f.supervisor.incidents()[0].executionRoundKey,f.row.roundKey,name);
  }
});

test('actual different or unbound execution reports remain ambiguous after a public fault and restart',()=>{
  for(const round of ['current','unbound']){
    const f=priorOrderFixture(),bad={...f.current,identityConflict:true};
    f.supervisor.observe(bad);
    const executionIssueRound=round==='current'?f.current.snapshot.roundKey:undefined;
    f.supervisor.observe({...bad,executionUncertain:true,executionIssueRound});
    const restored=f.create();restored.observe({...f.current,executionUncertain:null,executionIssueRound:undefined});
    assert.equal(restored.incidents()[0].executionRoundKey,null,round);
    assert.equal(restored.canClearExecutionIssue(f.row.roundKey),false,round);
    assert.equal(restored.scopePriorOrderStart(f.proof,f.current.observation,true),false,round);
    restored.observe({...f.current,executionUncertain:true,executionIssueRound:f.row.roundKey});
    assert.equal(restored.incidents()[0].executionRoundKey,null,round);
  }
});

test('a durable public fault rejects pre-fault identity evidence on a new observer before and after restart',()=>{
  let committed,pending,writes=0;
  const disk=createIncidentStore({directory:__dirname,fsImpl:{
    readFileSync(){if(committed===undefined)throw Object.assign(Error(),{code:'ENOENT'});return committed;},
    mkdirSync(){},writeFileSync(_file,bytes){pending=bytes;},renameSync(){committed=pending;writes++;},unlinkSync(){}
  }});
  const f=priorOrderFixture({disk}),quarter=(Date.parse(f.current.snapshot.window.start)-start)/900000;
  const at=Date.parse(f.current.snapshot.observedAt),first=f.current.snapshot.observedAt;
  const fault={...f.current,identityConflict:true};
  f.supervisor.observe(fault);const firstWrites=writes;
  f.supervisor.observe(fault);assert.equal(writes,firstWrites);
  f.advance(100);
  const fresh=verifiedWorkerInput(at+100,quarter,'reconnected',secondInstrument);
  const proof={...f.proof,observerGeneration:'reconnected'};
  const cached=structuredClone(fresh.observation);cached.pairs[0].quoteEvidence.domCorroboratedAt=first;
  for(const supervisor of [f.supervisor,f.create()]){
    supervisor.observe(fresh);
    assert.equal(supervisor.scopePriorOrderStart(proof,cached,true),false);
    assert.equal(supervisor.incidents()[0].resolvedAt,null);
  }
  assert.equal(disk.load().incidents[0].executionPublicFaultAt,first);
  f.advance(100);
  f.supervisor.observe({...fresh,identityConflict:true});
  const second=new Date(at+200).toISOString();
  assert.equal(disk.load().incidents[0].executionPublicFaultAt,second);
  f.advance(100);
  const latest=verifiedWorkerInput(at+300,quarter,'new-generation',secondInstrument);
  const restarted=f.create(),latestProof={...proof,observerGeneration:'new-generation'};
  restarted.observe(latest);
  const book=structuredClone(latest.observation);
  for(const pair of book.pairs){
    pair.provenance='companion-public-book';
    Object.assign(pair.quoteEvidence,{kind:'companion-public-book',identityVerifiedAt:latest.snapshot.observedAt,metadataReceivedAt:latest.snapshot.observedAt});
  }
  for(const key of ['identityVerifiedAt','metadataReceivedAt']){
    const stale=structuredClone(book);stale.pairs[1].quoteEvidence[key]=second;
    assert.equal(restarted.scopePriorOrderStart(latestProof,stale,true),false,key);
  }
  const replay=structuredClone(latest);replay.snapshot.acquisition.eventReadAt=second;replay.snapshot.sourceHealth.lastReadAt=second;
  restarted.observe(replay);
  assert.equal(restarted.scopePriorOrderStart(latestProof,book,true),false);
  restarted.observe(latest);
  assert.equal(restarted.scopePriorOrderStart(latestProof,book,true),true);
  assert.equal(disk.load().incidents[0].executionRoundKey,f.row.roundKey);
  const saved=disk.load();
  for(const value of [null,12,'invalid',first.replace('Z','+00:00'),new Date(start-1000).toISOString(),'+012026-12-02T00:00:00.000Z']){
    const copy=structuredClone(saved);copy.incidents[0].executionPublicFaultAt=value;assert.equal(validState(copy),false);
  }
  delete saved.incidents[0].executionRoundKey;saved.incidents[0].reasonCodes=['event_stale'];assert.equal(validState(saved),false);
});

function verifiedWorkerInput(now,quarter=0,generation='first',instrumentId=null){
  const begin=start+quarter*900000,at=new Date(now).toISOString();
  const parts=time=>Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'}).formatToParts(time).map(p=>[p.type,p.value]));
  const from=parts(begin),to=parts(begin+900000),clock=p=>`${p.hour}:${p.minute} ${p.dayPeriod} ${p.timeZoneName}`,date=p=>`${p.month} ${Number(p.day)}, ${p.year}`;
  const title=`BTC 15 min · ${clock(from).replace(/ (EST|EDT)$/,'')}–${clock(to)}`;
  const terms=Market.parseAbout(`Will the price of Bitcoin be at or above the $${100+quarter}.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${clock(to)} on ${date(to)} is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${clock(from)} on ${date(from)}, then the market resolves to Yes.`,title,null);
  const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at},spot={price:'$101.00',observedAt:at,...health};
  let observation=Public.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-quarter-'+quarter,title,terms,window:terms.window,observedAt:at,sourceHealth:health,
    acquisition:{generation,cycleId:quarter+1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
    pairs:['YES','NO'].map(side=>({side,threshold:terms.threshold,condition:'or above',bid:40,ask:42}))});
  if(instrumentId){
    const quoteEvidence={kind:'public-marketdata',eventId:'99999999-1111-4111-8111-111111111111',instrumentId,
      symbol:'KXBTC15M-SYNTHETIC',sourceUrl:observation.sourceUrl,roundKey:observation.roundKey,sourceUpdatedAt:at,receivedAt:at,
      validatedAt:at,domCorroboratedAt:at,domCorroboratedSide:'YES'};
    observation=Public.sanitizeObservation({...observation,pairs:observation.pairs.map(p=>({...p,provenance:'page-public-feed',quoteEvidence}))});
    assert.equal(observation.exchangeContractId,instrumentId);
  }
  return {connection:{connected:true,generation,instanceId:worker,disconnectSequence:0,hardDisconnectSequence:0},collectorStopped:false,
    observation,spot,snapshot:Public.snapshot(observation,spot,false,'recording',now)};
}

test('ratings-only permission uses current public evidence and preserves the original order incident',()=>{
  const now=start+12000;
  const store={supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}};
  const supervisor=createSafetySupervisor({now:()=>now,store});
  const healthy=verifiedWorkerInput(now);
  assert.equal(supervisor.observe(healthy).ratingsOnlyReady,false);
  const held={...healthy,executionUncertain:true};
  const original=supervisor.observe(held);
  assert.equal(original.ready,false);
  assert.equal(original.ratingsOnlyReady,true);
  const stale=structuredClone(held);
  stale.snapshot.observedAt=new Date(now-5000).toISOString();
  assert.equal(supervisor.observe(stale).ratingsOnlyReady,false);
  const recovered=supervisor.observe(held);
  assert.equal(recovered.ratingsOnlyReady,true);
  assert.equal(recovered.incidentId,original.incidentId);
  assert.equal(recovered.acknowledged,false);
  assert.equal(recovered.resumeAvailable,false);
  assert.ok(recovered.reasons.includes('event_stale'));
  const conflict=structuredClone(held);
  conflict.snapshot.quoteStatus.NO.status='conflicting';
  assert.equal(supervisor.observe(conflict).ratingsOnlyReady,false);
  for(const corrupt of [
    value=>{value.snapshot.logStatus='restore_partial';},
    value=>{value.snapshot.terms.condition='unverified';},
    value=>{value.snapshot.acquisition.spotReadAt=new Date(now-2000).toISOString();},
    value=>{value.collectorStopped=true;},
    value=>{value.connection.connected=false;},
  ]){
    const faulty=structuredClone(held);corrupt(faulty);
    assert.equal(supervisor.observe(faulty).ratingsOnlyReady,false);
  }
  assert.equal(createSafetySupervisor({now:()=>now}).observe(held).ratingsOnlyReady,false);
  assert.equal(createSafetySupervisor({now:()=>now,store:{...store,save(){throw Error('unavailable');}}}).observe(held).ratingsOnlyReady,false);
});

function ratingsResponse(){
  return new Response(JSON.stringify({model:'typesafe/jev-test',usage:{cost:0,input_tokens:1},answers:{
    action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},
    settlement_yes:{type:'noul',noul:.8},strength:{type:'score',score:7,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))}}}));
}
function manualRatingsRun(initialTime=start+60000,initialQuarter=0){
  const {createProviderSession}=require('../companion/provider-session.cjs'),{createHistory}=require('../companion/market-context.cjs');
  const Workflow=require('../extension/workflow-session.js'),history=createHistory(),commands=[];
  let now=initialTime,input=verifiedWorkerInput(now,initialQuarter),calls=0,accepted=0,append=async()=>{},commandId=0;
  const supervisor=createSafetySupervisor({now:()=>now,store:{supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}}});
  const safety=()=>supervisor.observe({...input,executionUncertain:true});
  const provider=createProviderSession({now:()=>now,getSafety:safety,requireLive:true,
    getContext:settings=>history.packet(input.observation,input.spot,now,settings),requestReady:p=>p.current.liveUsable===true,
    fetchImpl:async()=>{calls++;return ratingsResponse();},appendForecast:r=>append(r),onAcceptedForecast:()=>{accepted++;},
    schedule:()=>({unref(){}}),cancelSchedule(){}});
  const flow=Workflow.create({now:()=>now,readProvider:async()=>provider.status(),pauseActions:async()=>true,
    configureProvider:async settings=>provider.updateSettings(settings),controlProvider:async body=>{commands.push(body.action);return provider.control({...body,commandId:++commandId});},
    automatic:{status:()=>({state:'disarmed'}),disarm(){},arm(){assert.fail('unexpected Auto arm');}}});
  provider.configure({key:'offline-only',commandId:++commandId});
  return {safety,provider,flow,commands,calls:()=>calls,accepted:()=>accepted,append:fn=>{append=fn;},
    start:()=>flow.start({mode:'manual',requireStopped:true,cycleLimit:5,limits:Workflow.defaults},'ratings_only'),
    at(time,index,missing=false,instrumentId=null){now=time;input=verifiedWorkerInput(now,index,'first',instrumentId);if(missing){input.observation=null;input.snapshot=Public.snapshot(null,input.spot,false,'recording',now);}return input;}};
}

for(const missing of [false,true])test(`Explicit Manual ratings recover a same-quarter ${missing?'event':'quote'} refresh`,async()=>{
  const r=manualRatingsRun(),held=r.safety(),at=start+3*900000+60000;
  const initial=r.at(at,3,false,firstInstrument);
  r.provider.updateSettings({...r.provider.status().settings,intervalSeconds:30});
  const admitted=await r.start();
  assert.equal(admitted.state,'running');assert.equal(admitted.remainingCycles,5);
  assert.equal((await r.provider.tick()).status,'forecast_recorded');

  const gap=r.at(at+26000,3,missing,firstInstrument);
  if(!missing)for(const quote of Object.values(gap.snapshot.quoteStatus))
    Object.assign(quote,{status:'stale',bidStatus:'stale',askStatus:'stale'});
  const waiting=r.provider.status();
  assert.equal(waiting.running,true);assert.equal(waiting.purpose,'ratings_only');
  assert.equal(waiting.state,'waiting_for_current_data');
  assert.equal(waiting.ratingsRolloverWaiting,undefined);
  assert.equal(waiting.lastForecast,null);assert.equal(waiting.recommendation,null);
  assert.equal(waiting.safety.ratingsOnlyReady,false);assert.equal(waiting.safety.incidentId,held.incidentId);
  const paused=await r.flow.refresh();
  assert.equal(paused.state,'paused');assert.equal(paused.reason,'source_recovery_wait');
  assert.equal(paused.deadline,admitted.deadline);assert.equal(paused.remainingCycles,5);
  assert.equal(r.flow.check({action:'BUY'}),'own_submission_unresolved');
  assert.equal((await r.provider.tick()).status,'waiting_for_current_data');assert.equal(r.calls(),1);

  const fresh=r.at(at+30999,3,false,firstInstrument),cycleId=initial.observation.acquisition.cycleId+1;
  fresh.observation.acquisition.cycleId=cycleId;fresh.snapshot.acquisition.cycleId=cycleId;
  assert.equal((await r.provider.tick()).status,'forecast_recorded');
  const current=r.provider.status(),resumed=await r.flow.refresh();
  assert.equal(r.calls(),2);assert.equal(r.accepted(),2);
  assert.equal(current.lastForecast.inputAsOf,new Date(at+30999).toISOString());
  assert.equal(current.safety.incidentId,held.incidentId);assert.equal(current.safety.ready,false);
  assert.equal(current.recommendation,null);assert.equal(current.estimateValidity.eligible,false);
  assert.equal(resumed.state,'running');assert.equal(resumed.purpose,'ratings_only');
  assert.equal(resumed.deadline,admitted.deadline);assert.equal(resumed.remainingCycles,5);
  assert.equal(r.flow.check({action:'BUY'}),'own_submission_unresolved');assert.deepEqual(r.commands,['start']);
  await r.flow.stop();
});

test('Explicit Manual ratings refresh expires without renewal and rejects Stop or changed authority',async()=>{
  for(const failure of ['cap','stop','instrument','worker','archive']){
    const r=manualRatingsRun(),at=start+3*900000+60000;
    r.safety();
    r.at(at,3,false,firstInstrument);
    assert.equal((await r.start()).state,'running',failure);
    assert.equal((await r.provider.tick()).status,'forecast_recorded',failure);
    r.at(at+26000,3,true);
    assert.equal((await r.flow.refresh()).reason,'source_recovery_wait',failure);
    r.at(at+30999,3,true);
    assert.equal((await r.provider.tick()).status,'waiting_for_current_data',failure);
    assert.equal(r.provider.status().state,'waiting_for_current_data',failure);
    if(failure==='stop')await r.flow.stop();
    else if(failure==='instrument')r.at(at+30999,3,false,secondInstrument);
    else if(failure==='worker')r.at(at+30999,3,true).connection.instanceId='22222222-2222-4222-8222-222222222222';
    else if(failure==='archive')r.at(at+30999,3,true).snapshot.logStatus='restore_partial';
    else r.at(at+31000,3,false,firstInstrument);
    await r.flow.refresh();await new Promise(setImmediate);
    const stopped=await r.flow.refresh();
    assert.equal(stopped.reason,failure==='stop'?'user_stopped':'session_changed',failure);
    r.at(at+32000,3,false,firstInstrument);
    const status=r.provider.status();
    assert.equal(status.running,false,failure);assert.equal(status.purpose,null,failure);
    assert.equal(status.lastForecast,null,failure);assert.equal((await r.provider.tick()).status,'not_started',failure);
    assert.equal(r.calls(),1,failure);assert.deepEqual(r.commands,['start','stop'],failure);
  }
});

test('Manual ratings remember the first identified adjacent market throughout bounded waits and publication',async()=>{
  const end=start+900000;
  for(const [scenario,firstSeen,interim,final,expected] of [
    ['changed',firstInstrument,null,secondInstrument,'not_started'],
    ['same',firstInstrument,null,firstInstrument,'forecast_recorded'],
    ['initially_unknown',null,null,secondInstrument,'forecast_recorded'],
    ['acquired_during_wait',null,firstInstrument,secondInstrument,'not_started'],
    ['acquired_then_missing',null,firstInstrument,null,'forecast_recorded'],
    ['changed_while_waiting',firstInstrument,secondInstrument,firstInstrument,'not_started'],
    ['changed_url',firstInstrument,null,null,'not_started'],
    ['known_then_missing',firstInstrument,null,null,'forecast_recorded'],
    ['late_publication',firstInstrument,null,null,'discarded'],
    ['original_expiry',firstInstrument,null,firstInstrument,'not_started'],
  ]){
    const r=manualRatingsRun();
    const waiting=(time,id)=>{
      const input=r.at(time,1,false,id);
      input.observation.sourceHealth.sourceStatus='stale';
      input.snapshot=Public.snapshot(input.observation,input.spot,false,'recording',time);
      const proof=r.safety();assert.equal(proof.ratingsOnlyReady,false);assert.equal(proof.ratingsOnlyMarket.boundary,true);
      assert.equal(proof.ratingsOnlyMarket.exchangeContractId,id);
    };
    try{
      r.at(end-1000,0);const opened=await r.start();assert.equal(opened.state,'running');
      const incident=r.safety().incidentId;
      waiting(end+1000,firstSeen);
      assert.equal((await r.provider.tick()).status,'waiting_for_current_data');
      r.at(end+3000,1,true);assert.equal((await r.provider.tick()).status,'waiting_for_current_data');
      waiting(end+50000,interim);
      assert.equal((await r.provider.tick()).status,scenario==='changed_while_waiting'?'not_started':'waiting_for_current_data');assert.equal(r.calls(),0);
      const time=end+(scenario==='original_expiry'?120000:119999);
      const next=r.at(time,1,false,final);
      if(scenario==='changed_url'){
        next.observation=Public.sanitizeObservation({...next.observation,sourceUrl:'https://robinhood.com/events/other-parsed-btc'});
        next.snapshot=Public.snapshot(next.observation,next.spot,false,'recording',time);
      }
      assert.equal(r.safety().ratingsOnlyReady,true);
      if(scenario==='late_publication')r.append(async()=>{r.at(time+1,1,false,secondInstrument);});
      const result=await r.provider.tick(),state=r.provider.status();
      const accepted=expected==='forecast_recorded';
      assert.equal(result.status,expected,scenario);
      assert.equal(r.calls(),accepted||scenario==='late_publication'?1:0,scenario);
      assert.equal(r.accepted(),accepted?1:0,scenario);assert.equal(state.safety.incidentId,incident);
      if(accepted){
        assert.equal(state.ratingsOnlyInstrumentId,scenario==='initially_unknown'?secondInstrument:firstInstrument,scenario);
        assert.equal((await r.flow.refresh()).deadline,opened.deadline);
      }else{
        assert.equal(state.running,false);assert.equal(state.lastForecast,null);
        assert.equal((await r.provider.tick()).status,'not_started');
      }
    }finally{r.provider.stop();}
  }
});

test('Manual ratings start on a fresh market preserves an older window uncertainty and five elapsed windows across missing events',async()=>{
  const r=manualRatingsRun(start-1000,-1),q=900000,deadline=start+5*q;
  try{
    r.at(start-1000,-1);const incident=r.safety().incidentId;
    r.at(start+1000,0,true);assert.equal(r.safety().ratingsOnlyReady,false);
    r.at(start+60000,0);const current=r.safety();
    assert.ok(current.reasons.includes('round_unverified'));assert.equal(current.ratingsOnlyReady,true);
    const started=await r.start();assert.equal(started.state,'running');assert.equal(Date.parse(started.deadline),deadline);
    for(let i=0;i<5;i++){
      const open=await r.flow.refresh(),s=r.provider.status();
      assert.equal(open.state,'running');assert.equal(open.remainingCycles,5-i);assert.equal(s.analysisSession.firstPartial,true);
      assert.equal(s.analysisSession.elapsedWindows,i+1);assert.equal(Date.parse(s.analysisSession.anchorStart),start);
      assert.equal(s.safety.incidentId,incident);assert.equal(s.safety.ready,false);assert.equal(s.safety.acknowledged,false);
      assert.equal((await r.provider.tick()).status,'forecast_recorded');assert.equal(r.calls(),i+1);
      assert.equal((await r.flow.refresh()).remainingCycles,5-i);assert.equal(r.flow.check({action:'BUY'}),'own_submission_unresolved');
      const cutoff=start+(i+1)*q;r.at(cutoff-1,i);assert.equal(r.provider.status().running,true);
      r.at(cutoff+(i===4?0:1000),i,true);const paused=await r.flow.refresh();await new Promise(setImmediate);
      if(i===4){assert.equal(r.flow.status().reason,'countdown_complete');break;}
      assert.equal(paused.reason,'source_recovery_wait');assert.equal(paused.stopPending,false);assert.equal(paused.recoveryPending,true);
      assert.equal(Date.parse(paused.deadline),deadline);assert.equal(r.provider.status().lastForecast,null);
      assert.equal((await r.provider.tick()).status,'waiting_for_current_data');assert.equal(r.calls(),i+1);
      r.at(cutoff+54000,i+1);
    }
    assert.equal(r.flow.status().remainingCycles,0);assert.equal((await r.provider.tick()).status,'not_started');
    assert.equal(r.calls(),5);assert.equal(r.accepted(),5);assert.deepEqual(r.commands,['start','stop']);
  }finally{r.provider.stop();}
});

test('Manual ratings discard a forecast that loses its market or expires during archive append',async()=>{
  for(const change of ['successor','expired','same_market_expiry','unchanged']){
    const r=manualRatingsRun(),end=start+900000;
    try{
      r.at(change==='same_market_expiry'?end-60000:end-1500,0);assert.equal((await r.start()).state,'running');
      r.append(async()=>{if(change==='successor')r.at(end+1,1);if(change==='expired')r.at(end,0);if(change==='same_market_expiry')r.at(end-30000,0);});
      const result=await r.provider.tick(),s=r.provider.status();
      assert.equal(result.status,change==='unchanged'?'forecast_recorded':'discarded',change);
      assert.equal(r.accepted(),change==='unchanged'?1:0);
      if(change!=='unchanged'){assert.equal(s.lastForecast,null);assert.equal(s.lastSuccessfulForecast,null);}
    }finally{r.provider.stop();}
  }
});

test('only a scoped ratings run can wait on a missing event and only until its original recovery cutoff',async()=>{
  const end=start+900000;
  for(const fault of ['early_gap','unobserved_early_gap','stale_prior','expired','straddling_expired','stale_spot','stale_btc_source','stopped_collector','archive','disconnect','foreign_generation','foreign_worker','contradiction','foreign_event','skip_quarter','user_stop']){
    const r=manualRatingsRun();
    try{
      const early=fault==='early_gap'||fault==='unobserved_early_gap';
      const gapAt=early?end-7000:fault==='straddling_expired'?end-4000:end+1;
      const priorAt=early?end-8000:fault==='straddling_expired'?end-6000:fault==='stale_prior'?end-5001:end-1000;
      r.at(priorAt,0);assert.equal((await r.start()).state,'running');
      const input=r.at(gapAt,0,true);
      if(fault==='stale_spot')input.spot.observedAt=new Date(end-4999).toISOString();
      if(fault==='stale_btc_source')input.spot.lastSourceUpdateAt=new Date(end-4999).toISOString();
      if(fault==='stopped_collector')input.collectorStopped=true;
      if(fault==='archive')input.snapshot.logStatus='unavailable';
      if(fault==='disconnect')input.connection.connected=false;
      if(fault==='foreign_generation')input.connection.generation='replacement';
      if(fault==='foreign_worker')input.connection.instanceId='22222222-2222-4222-8222-222222222222';
      if(fault==='contradiction')input.snapshot.quoteStatus.NO.status='conflicting';
      if(fault==='foreign_event')input.snapshot.eventUrl='https://robinhood.com/events/another-market';
      if(early){
        assert.equal((await r.provider.tick()).status,'waiting_for_current_data',fault);
        if(fault==='unobserved_early_gap')r.at(end+1,1);
        else r.at(gapAt+5000,0,true);
      }
      if(['expired','straddling_expired','skip_quarter','user_stop'].includes(fault)){
        assert.equal((await r.provider.tick()).status,'waiting_for_current_data',fault);
        if(fault==='expired'||fault==='straddling_expired'){
          r.at(end+119999,0,true);assert.equal((await r.provider.tick()).status,'waiting_for_current_data');
          r.at(end+120000,0,true);
        }
        if(fault==='skip_quarter')r.at(end+900001,2);
        if(fault==='user_stop'){await r.flow.stop();r.at(end+2000,1);}
      }
      assert.equal((await r.provider.tick()).status,'not_started',fault);assert.equal(r.calls(),0,fault);
      r.at(end+900002,2);assert.equal((await r.provider.tick()).status,'not_started',fault);
    }finally{r.provider.stop();}
  }
});

test('restored null-window execution incident allows only fresh current ratings and retains every recorded reason',()=>{
  let now=start-1,saved;const store={supported:true,load:()=>saved??({version:1,activeId:null,incidents:[]}),save:value=>{saved=structuredClone(value);}};
  const first=createSafetySupervisor({now:()=>now,store}),old=verifiedWorkerInput(now,-1);
  old.snapshot=Public.snapshot(null,old.spot,false,'recording',now);
  const original=first.observe({...old,executionUncertain:true});
  assert.equal(original.ratingsOnlyReady,false);assert.equal(saved.incidents[0].window,null);
  const sealed=structuredClone(saved);
  now=start+1000;
  const restored=createSafetySupervisor({now:()=>now,store}),fresh=verifiedWorkerInput(now);
  const value=restored.observe({...fresh,executionUncertain:true});
  assert.equal(value.ratingsOnlyReady,true);assert.equal(value.incidentId,original.incidentId);
  assert.equal(value.ready,false);assert.equal(value.resumeAvailable,false);assert.equal(value.acknowledged,false);
  assert.deepEqual(value.reasons,original.reasons);assert.deepEqual(saved,sealed);
  fresh.snapshot.window=null;
  assert.equal(restored.observe({...fresh,executionUncertain:true}).ratingsOnlyReady,false);
  for(const code of ['round_future','archive_unavailable','unrecognized_failure']){
    const bad=structuredClone(sealed);bad.incidents[0].reasonCodes.push(code);
    const supervisor=createSafetySupervisor({now:()=>now,store:{...store,load:()=>bad}});
    assert.equal(supervisor.observe({...verifiedWorkerInput(now),executionUncertain:true}).ratingsOnlyReady,false,code);
  }
});
test('ratings-only holds the original execution incident throughout a verified finite or unlimited rollover',async()=>{
  const {createProviderSession}=require('../companion/provider-session.cjs');
  const {createHistory}=require('../companion/market-context.cjs');
  const Workflow=require('../extension/workflow-session.js');
  for(const limit of [0,1,5]){
    const end=start+900000,history=createHistory(),records=[];
    let now=end-2500,current=verifiedWorkerInput(now,0,'first',firstInstrument),calls=0;
    const supervisor=createSafetySupervisor({now:()=>now,store:{supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}}});
    const safety=()=>supervisor.observe({...current,executionUncertain:true});
    const provider=createProviderSession({now:()=>now,requireLive:true,getSafety:safety,
      getContext:settings=>history.packet(current.observation,current.spot,now,settings),
      requestReady:packet=>packet.current.liveUsable===true,
      fetchImpl:async()=>{calls++;return ratingsResponse();},
      appendForecast:r=>records.push(r),schedule:()=>({unref(){}}),cancelSchedule(){}});
    let command=1;
    const flow=Workflow.create({now:()=>now,readProvider:async()=>provider.status(),
      configureProvider:async settings=>provider.updateSettings(settings),
      controlProvider:async body=>provider.control({...body,commandId:++command}),
      ensureObservations:async()=>{},pauseActions:async()=>true,delay:async()=>{},
      automatic:{status:()=>({state:'disarmed'}),disarm(){},arm(){assert.fail('Manual ratings must not arm Auto');}}});
    try{
      provider.configure({key:'test-session-only',commandId:1});
      const incident=safety().incidentId;
      const started=await flow.start({mode:'manual',requireStopped:true,cycleLimit:limit,
        limits:{...Workflow.defaults,roundLimit:limit}},'ratings_only');
      assert.equal(started.state,'running',started.reason);
      assert.equal(started.purpose,'ratings_only');
      const initial=provider.status();
      assert.equal(initial.running,true);assert.equal(initial.safety.ready,false);
      assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(calls,1);
      now=end+5000;current=verifiedWorkerInput(now,0);
      const waiting=provider.status();
      assert.equal(waiting.running,limit!==1);
      assert.equal(waiting.lastForecast,null);
      assert.equal((await provider.tick()).status,limit===1?'not_started':'waiting_for_current_data');
      assert.equal(calls,1);
      await flow.refresh();
      if(limit===1){
        const completed=await flow.refresh();
        assert.equal(completed.reason,'countdown_complete');
        assert.equal(completed.remainingCycles,0);
      }else{
        assert.equal(provider.status().running,true,'waiting for the next market must preserve the Manual run');
        assert.equal(flow.status().deadline,started.deadline);
      }
      now=end+6000;current=verifiedWorkerInput(now,1,'first',secondInstrument);
      if(limit!==1){
        const waiting=await provider.tick();
        assert.equal(waiting.status,'not_due');assert.equal(waiting.reason,'round_changed');assert.equal(calls,1);
        assert.equal(provider.status().estimateValidity.forecastCurrent,false);
        now=Date.parse(waiting.retryAt);current=verifiedWorkerInput(now,1,'first',secondInstrument);
      }
      assert.equal((await provider.tick()).status,limit===1?'not_started':'forecast_recorded');
      assert.equal(calls,limit===1?1:2);
      if(limit!==1){
        const resumedFlow=await flow.refresh();
        assert.equal(resumedFlow.state,'running',resumedFlow.reason);
        assert.equal(resumedFlow.purpose,'ratings_only');
        assert.equal(resumedFlow.deadline,started.deadline);
      }
      const resumed=provider.status();
      assert.equal(resumed.ratingsOnlyInstrumentId,limit===1?null:secondInstrument);
      assert.equal(resumed.analysisSession.deadline,initial.analysisSession.deadline);
      assert.equal(resumed.safety.incidentId,incident);assert.equal(resumed.safety.acknowledged,false);
      assert.equal(resumed.safety.ready,false);
      for(const record of records)assert.equal(record.forecast.recommendation.action,'WAIT');
      await flow.stop();
      assert.equal((await provider.tick()).status,'not_started');
    }finally{provider.stop();}
  }
});

test('ratings-only binds a known instrument within its quarter before dispatch and publication across missing metadata',async()=>{
  const {createProviderSession}=require('../companion/provider-session.cjs'),{createHistory}=require('../companion/market-context.cjs');
  for(const timing of ['before','in_flight'])for(const changed of [true,false]){
    let now=start+10000,current=verifiedWorkerInput(now,0,'first',firstInstrument),calls=0,release;
    const history=createHistory(),records=[];
    const supervisor=createSafetySupervisor({now:()=>now,store:{supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}}});
    const safety=()=>supervisor.observe({...current,executionUncertain:true});
    const provider=createProviderSession({now:()=>now,requireLive:true,getSafety:safety,
      getContext:settings=>history.packet(current.observation,current.spot,now,settings),requestReady:packet=>packet.current.liveUsable,
      appendForecast:r=>records.push(r),fetchImpl:()=>{calls++;return new Promise(resolve=>{release=resolve;});}});
    try{
      provider.configure({key:'synthetic-no-credential',commandId:1});
      const original=safety(),opened=provider.control({action:'start',newSession:true,purpose:'ratings_only',commandId:2,
        observerGeneration:'first',ratingsIncidentId:original.incidentId});
      assert.equal(opened.running,true);assert.equal(opened.ratingsOnlyInstrumentId,firstInstrument);
      const pending=timing==='in_flight'?provider.tick():null;
      now+=100;current=verifiedWorkerInput(now);
      const domOnly=provider.status();
      assert.equal(domOnly.purpose,'ratings_only');assert.equal(domOnly.ratingsOnlyInstrumentId,firstInstrument);
      assert.equal(domOnly.safety.ratingsOnlyMarket.exchangeContractId,null);
      now+=100;current=verifiedWorkerInput(now,0,'first',changed?secondInstrument:firstInstrument);
      const result=pending||provider.tick();
      assert.equal(calls,changed&&timing==='before'?0:1);
      release?.(ratingsResponse());
      assert.equal((await result).status,changed?(timing==='before'?'not_started':'discarded'):'forecast_recorded');
      const status=provider.status();
      assert.equal(status.ratingsOnlyInstrumentId,changed?null:firstInstrument);
      assert.equal(status.estimateValidity.forecastCurrent,!changed);
      assert.equal(records.length,changed?0:1);
      assert.equal(status.safety.incidentId,original.incidentId);
      assert.equal(status.safety.ready,false);
    }finally{provider.stop();}
  }
});

test('R1 adjacent incomplete BTC successor retains only bounded analysis recovery',()=>{
  for(const crosses of [false,true]){
    let now=start+894000;const s=createSafetySupervisor({now:()=>now});s.observe(verifiedWorkerInput(now));
    if(crosses){now=start+899000;const old=verifiedWorkerInput(now);old.snapshot.liveUsable=false;
      assert.equal(s.observe(old).acquisitionGrace,true);}
    now=start+920000;const next=verifiedWorkerInput(now,1);next.snapshot.liveUsable=false;next.snapshot.liveMissing=['event source freshness unverified'];
    const waiting=s.observe(next);assert.equal(waiting.dataRecoveryEligible,true);assert.equal(waiting.ready,false);assert.equal(waiting.boundaryGrace,false);
    assert.equal(waiting.recoveryDeadline,new Date(start+1800000).toISOString());
    now=start+932000;s.observe(verifiedWorkerInput(now,1));
    assert.equal(s.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),true);assert.equal(s.status().ready,true);
  }
});
test('R1 rollover candidate deadline never slides and expires even without another observation',()=>{
  let now=start+894000;const s=createSafetySupervisor({now:()=>now});s.observe(verifiedWorkerInput(now));
  const bad=()=>{const value=verifiedWorkerInput(now,1);value.snapshot.liveUsable=false;return value;};
  now=start+920000;const deadline=s.observe(bad()).recoveryDeadline;assert.equal(s.status().dataRecoveryEligible,true);
  for(const at of [950000,1020000,1799999]){now=start+at;assert.equal(s.observe(bad()).dataRecoveryEligible,true);assert.equal(s.status().recoveryDeadline,deadline);}
  now=start+1800000;assert.equal(s.status().dataRecoveryEligible,false);s.observe(verifiedWorkerInput(now,1));
  assert.equal(s.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),false);
});
test('R1 rollover candidate rejects hard faults, identity hopping and invalid completion proof',()=>{
  const faults={worker:p=>p.connection.instanceId='22222222-2222-4222-8222-222222222222',hardDisconnect:p=>p.connection.hardDisconnectSequence=1,
    unknownHardProof:p=>delete p.connection.hardDisconnectSequence,execution:p=>p.executionUncertain=true,archive:p=>p.snapshot.logStatus='unavailable',
    conflict:p=>p.snapshot.quoteStatus.NO.status='conflicting',stop:p=>p.collectorStopped=true,
    wrongWindow:p=>p.snapshot.window=verifiedWorkerInput(now,2).snapshot.window,source:p=>p.snapshot.terms.source='another source',
    identity:p=>{p.snapshot.eventUrl='https://robinhood.com/events/another';p.snapshot.roundKey=Market.roundKey(p.snapshot.window,p.snapshot.threshold,p.snapshot.eventUrl);},clock:p=>{}};
  let now;
  for(const [fault,change]of Object.entries(faults)){
    now=start+894000;const s=createSafetySupervisor({now:()=>now});s.observe(verifiedWorkerInput(now));
    now=start+920000;const bad=verifiedWorkerInput(now,1);bad.snapshot.liveUsable=false;assert.equal(s.observe(bad).dataRecoveryEligible,true);
    now=start+(fault==='clock'?919999:921000);const changed=verifiedWorkerInput(now,1);changed.snapshot.liveUsable=false;change(changed);s.observe(changed);
    now=start+932000;s.observe(verifiedWorkerInput(now,1));assert.equal(s.status().dataRecoveryEligible,false,fault);
    assert.equal(s.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),false,fault);
  }
  for(const field of ['prior_terms','prior_pair','prior_hard_proof','current_pair','current_source','current_future','current_skew']){
    now=start+894000;const s=createSafetySupervisor({now:()=>now}),prior=verifiedWorkerInput(now);
    if(field==='prior_terms')prior.snapshot.terms.source='unverified';if(field==='prior_pair')prior.snapshot.acquisition.status='unpaired';
    if(field==='prior_hard_proof')delete prior.connection.hardDisconnectSequence;s.observe(prior);
    now=start+920000;const bad=verifiedWorkerInput(now,1);bad.snapshot.liveUsable=false;const waiting=s.observe(bad);
    if(field.startsWith('prior'))assert.equal(waiting.dataRecoveryEligible,false,field);else assert.equal(waiting.dataRecoveryEligible,true,field);
    now=start+932000;const fresh=verifiedWorkerInput(now,1);
    if(field==='current_pair')fresh.snapshot.acquisition.status='unpaired';if(field==='current_source')fresh.snapshot.sourceHealth.lastSourceUpdateAt=new Date(now-5000).toISOString();
    if(field==='current_future')fresh.snapshot.acquisition.capturedAt=new Date(now+1).toISOString();if(field==='current_skew')fresh.snapshot.acquisition.pairSkewMs=2001;
    const before=structuredClone(fresh);
    s.observe(fresh);assert.equal(s.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),false,field);
    assert.deepEqual(fresh,before,'source evidence is never renewed');
  }
});
test('R1 new-first candidate admits valid proof only before the immediate successor ends',()=>{
  for(const offset of [119999,120000,268000,899999,900000]){
    let now=start+894000;const s=createSafetySupervisor({now:()=>now});s.observe(verifiedWorkerInput(now));
    now=start+920000;const first=verifiedWorkerInput(now,1);first.snapshot.liveUsable=false;const waiting=s.observe(first);assert.equal(waiting.dataRecoveryEligible,true);
    const deadline=waiting.recoveryDeadline;now=start+950000;const next=verifiedWorkerInput(now,1);next.snapshot.liveUsable=false;
    assert.equal(s.observe(next).dataRecoveryEligible,true);assert.equal(s.status().recoveryDeadline,deadline);
    now=start+900000+offset;s.observe(verifiedWorkerInput(now,1));
    assert.equal(s.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),offset<900000);
  }
});
test('an incomplete successor stays idle across a proven ACK timeout until a fresh same-worker pair',()=>{
  for(const fault of ['none','unknown','worker','Stop','stale','unproven','replayed generation','no generation','hard']){
    let now=start+894000;const s=createSafetySupervisor({now:()=>now}),intent={startedAt:start+1000,generation:'first',instanceId:worker};
    s.observe(verifiedWorkerInput(now));
    now=start+920000;const gap=verifiedWorkerInput(now,1);gap.snapshot.liveUsable=false;
    assert.equal(s.observe(gap).dataRecoveryEligible,true);
    now=start+1020000;const lost=structuredClone(gap);
    Object.assign(lost.connection,{connected:false,generation:null,lastDisconnectReason:'capture_ack_timeout',disconnectSequence:1});
    if(fault==='unknown')lost.connection.lastDisconnectReason='unknown';
    if(fault==='unproven')delete lost.connection.disconnectSequence;
    if(fault==='worker')lost.connection.instanceId='other';
    if(fault==='Stop')lost.collectorStopped=true;
    if(fault==='hard')lost.connection.hardDisconnectSequence++;
    const paused=s.observe(lost);
    assert.equal(paused.dataRecoveryEligible,['none','stale','replayed generation','no generation'].includes(fault),fault);
    assert.equal(paused.resumeAvailable,false,fault);
    assert.equal(s.recoverData(intent),false,fault);
    now=start+1168000;const fresh=verifiedWorkerInput(now,1,fault==='replayed generation'?'first':'new');
    Object.assign(fresh.connection,{disconnectSequence:1,lastDisconnectReason:'capture_ack_timeout'});
    if(fault==='stale')fresh.snapshot.acquisition.capturedAt=new Date(now-5000).toISOString();
    if(fault==='no generation')delete fresh.connection.generation;
    s.observe(fresh);
    assert.equal(s.recoverData(intent),fault==='none',fault);
  }
});
test('R2 existing OLD-first incidents retain verified later-quarter recovery after cutoff plus 901 seconds',()=>{
  let now=start+894000;const s=createSafetySupervisor({now:()=>now});assert.equal(s.observe(verifiedWorkerInput(now)).ready,true);
  now=start+920000;const old=verifiedWorkerInput(now);old.snapshot.liveUsable=false;const waiting=s.observe(old);
  assert.equal(waiting.dataRecoveryEligible,true);
  now=start+1801000;s.observe(verifiedWorkerInput(now,2));
  assert.equal(s.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),true);
  assert.equal(waiting.recoveryDeadline,null);assert.equal(s.status().ready,true);
});
test('R1 rollover candidate cannot resume through a store failure or restored RAM boundary',()=>{
  let now=start+894000,fail=false,saved={version:1,activeId:null,incidents:[]};
  const store={supported:true,load:()=>structuredClone(saved),save:value=>{if(fail)throw Error('synthetic failure');saved=structuredClone(value);}};
  const s=createSafetySupervisor({now:()=>now,store});s.observe(verifiedWorkerInput(now));now=start+920000;
  const bad=verifiedWorkerInput(now,1);bad.snapshot.liveUsable=false;const waiting=s.observe(bad);assert.equal(waiting.dataRecoveryEligible,true);
  const restored=createSafetySupervisor({now:()=>now,store});now=start+932000;restored.observe(verifiedWorkerInput(now,1));
  assert.equal(restored.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),false);
  fail=true;assert.equal(s.acknowledge(waiting.incidentId),false);s.observe(verifiedWorkerInput(now,1));
  assert.equal(s.status().dataRecoveryEligible,false);assert.equal(s.recoverData({startedAt:start+1000,generation:'first',instanceId:worker}),false);
});

test('a later clock-current quarter can recover only the same RAM worker and parser-verified BTC settlement family',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now});assert.equal(s.observe(verifiedWorkerInput(now)).ready,true);
  now+=1000;const gap=verifiedWorkerInput(now);gap.connection.connected=false;gap.connection.generation=null;gap.connection.lastDisconnectReason='socket_closed';
  assert.equal(s.observe(gap).dataRecoveryEligible,true);now=start+3*900000+1000;
  const fresh=verifiedWorkerInput(now,3,'second');assert.equal(s.observe(fresh).resumeAvailable,true);
  assert.equal(s.recoverData({startedAt:start,generation:'first',instanceId:worker}),true);assert.equal(s.status().ready,true);
});

test('multi-quarter catchup rejects unverified semantics, identity, source freshness, pairing and transport proof',()=>{
  const faults={
    source:p=>p.snapshot.terms.source='another index',average:p=>p.snapshot.terms.averaging='spot price',
    equality:p=>p.snapshot.terms.condition=p.snapshot.terms.condition.replace('is at least','is greater than'),
    asset:p=>p.snapshot.terms.condition=p.snapshot.terms.condition.replace('BRTI','ETH'),
    cutoff:p=>p.snapshot.terms.cutoff='different cutoff',provenance:p=>p.snapshot.terms.provenance='inferred',
    termsWindow:p=>p.snapshot.terms.window.start=new Date(start).toISOString(),
    target:p=>p.snapshot.threshold='999.00',roundKey:p=>p.snapshot.roundKey='unrelated',
    url:p=>p.snapshot.eventUrl='https://robinhood.com/events/unrelated',
    eventStale:p=>p.snapshot.sourceHealth.lastSourceUpdateAt=new Date(now-5000).toISOString(),
    spotStale:p=>p.snapshot.spotContext.lastSourceUpdateAt=new Date(now-5000).toISOString(),
    futureRead:p=>p.snapshot.sourceHealth.lastReadAt=new Date(now+1).toISOString(),
    unpaired:p=>p.snapshot.acquisition.status='unpaired',skew:p=>p.snapshot.acquisition.pairSkewMs=2001,
    oldCapture:p=>p.snapshot.acquisition.capturedAt=new Date(now-5000).toISOString(),
    futureWindow:p=>p.snapshot.window=verifiedWorkerInput(now,4).snapshot.window,
    oldWindow:p=>p.snapshot.window=verifiedWorkerInput(now,2).snapshot.window,
    worker:p=>p.connection.instanceId='22222222-2222-4222-8222-222222222222',
    unknownSequence:p=>delete p.connection.hardDisconnectSequence,hardFault:p=>p.connection.hardDisconnectSequence=1,
    execution:p=>p.executionUncertain=true,stop:p=>p.collectorStopped=true,
  };
  let now;
  for(const [fault,change] of Object.entries(faults)){
    now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(verifiedWorkerInput(now));
    now+=1000;const gap=verifiedWorkerInput(now);gap.connection.connected=false;gap.connection.generation=null;gap.connection.lastDisconnectReason='socket_closed';s.observe(gap);
    now=start+3*900000+1000;const fresh=verifiedWorkerInput(now,3,'second');change(fresh);s.observe(fresh);
    assert.equal(s.recoverData({startedAt:start,generation:'first',instanceId:worker}),false,fault);
  }
  for(const missing of ['semantics','hardSequence']){
    now=start+10000;const s=createSafetySupervisor({now:()=>now}),initial=verifiedWorkerInput(now);
    if(missing==='semantics')initial.snapshot.terms.source='unverified';else delete initial.connection.hardDisconnectSequence;
    s.observe(initial);now+=1000;const gap=structuredClone(initial);gap.connection.connected=false;gap.connection.generation=null;s.observe(gap);
    now=start+3*900000+1000;s.observe(verifiedWorkerInput(now,3,'second'));
    assert.equal(s.recoverData({startedAt:start,generation:'first',instanceId:worker}),false,'original '+missing);
  }
});

test('same RAM worker recovers a transport pause using only a fresh new-generation pair',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(workerInput(now));
  now+=1000;const gap=workerInput(now);gap.connection.connected=false;gap.connection.generation=null;gap.connection.lastDisconnectReason='capture_ack_timeout';
  const paused=s.observe(gap);assert.equal(paused.ready,false);assert.equal(paused.dataRecoveryEligible,true);
  const proof={startedAt:start,generation:'first',instanceId:worker};assert.equal(s.recoverData(proof),false);
  now+=30000;const fresh=workerInput(now,'second');assert.equal(s.observe(fresh).resumeAvailable,true);
  assert.equal(s.recoverData(proof),true);assert.equal(s.status().ready,true);
});

test('new workers, legacy reconnects, protocol faults, Stop and hard faults revoke transport recovery',()=>{
  for(const fault of ['new_worker','legacy','protocol','stop','execution','archive','clock']){
    let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(workerInput(now));
    now+=1000;const gap=workerInput(now);gap.connection.connected=false;gap.connection.generation=null;
    gap.connection.lastDisconnectReason='socket_closed';s.observe(gap);
    const fresh=workerInput(now+100,'second');now+=100;
    if(fault==='new_worker')fresh.connection.instanceId='22222222-2222-4222-8222-222222222222';
    if(fault==='legacy')fresh.connection.instanceId=null;
    if(fault==='protocol')fresh.connection.lastDisconnectReason='invalid_message';
    if(fault==='stop')fresh.collectorStopped=true;
    if(fault==='execution')fresh.executionUncertain=true;
    if(fault==='archive')fresh.snapshot.logStatus='unavailable';
    if(fault==='clock')now-=200;
    s.observe(fresh);now+=1000;s.observe(workerInput(now,'third'));
    assert.equal(s.recoverData({startedAt:start,generation:'first',instanceId:worker}),false,fault);
  }
});

test('a replacement worker cannot bypass a pause by publishing a fresh first pair',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(workerInput(now));now+=100;
  const replacement=workerInput(now,'second','22222222-2222-4222-8222-222222222222');
  assert.equal(s.observe(replacement).ready,false);assert.equal(s.status().dataRecoveryEligible,false);
});

test('a soft reconnect cannot hide an unobserved hard transport fault from the original intent',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now}),first=workerInput(now);
  first.connection.hardDisconnectSequence=0;s.observe(first);now+=100;
  const recovered=workerInput(now,'third');Object.assign(recovered.connection,{lastDisconnectReason:'socket_closed',disconnectSequence:3,hardDisconnectSequence:1});
  const paused=s.observe(recovered);assert.equal(paused.ready,false);assert.equal(paused.dataRecoveryEligible,false);
  s.observe(recovered);assert.equal(s.recoverData({startedAt:start,generation:'first',instanceId:worker}),false);
  assert.equal(s.resume(paused.incidentId),true,'only explicit fresh acknowledgement establishes a new baseline');
  now+=100;const gap=workerInput(now,'third');Object.assign(gap.connection,{connected:false,generation:null,lastDisconnectReason:'socket_closed',disconnectSequence:4,hardDisconnectSequence:1});
  assert.equal(s.observe(gap).dataRecoveryEligible,true,'a later explicitly activated baseline can recover ordinary disconnections');
});

test('a 226ms late paired publication waits without relabeling the original five-second quote as fresh',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(boundInput(now));
  now+=5061;const delayed=boundInput(now);for(const side of ['YES','NO'])delayed.snapshot.quoteStatus[side].observedAt=new Date(now-5061).toISOString();
  delayed.snapshot.liveUsable=false;delayed.snapshot.liveMissing=['event source freshness unverified'];
  const waiting=s.observe(delayed);assert.equal(waiting.state,'syncing');assert.equal(waiting.ready,false);
  assert.equal(waiting.acquisitionGrace,true);assert.equal(waiting.incidentId,null);assert.ok(waiting.reasons.includes('quotes_stale'));
  now+=226;const recovered=s.observe(boundInput(now));assert.equal(recovered.state,'healthy');assert.equal(recovered.incidentId,null);
});

test('fresh proof within the fixed acquisition deadline ends waiting without an incident',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(boundInput(now));now+=5061;
  const delayed=boundInput(now);delayed.snapshot.liveUsable=false;
  const waiting=s.observe(delayed);assert.equal(waiting.acquisitionGrace,true);now+=226;
  const recovered=s.observe(boundInput(now));assert.equal(recovered.state,'healthy');assert.equal(recovered.acquisitionGrace,false);assert.equal(recovered.incidentId,null);
});

test('acquisition deadline does not slide and late fresh data cannot silently resolve its incident',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(boundInput(now));now+=100;
  const bad=boundInput(now);bad.snapshot.liveUsable=false;const deadline=s.observe(bad).recoveryDeadline;
  for(const offset of [1000,2000,4999]){now=start+10100+offset;assert.equal(s.observe({...bad,snapshot:{...bad.snapshot,observedAt:new Date(now).toISOString()}}).recoveryDeadline,deadline);}
  now=start+15100;assert.equal(s.observe(boundInput(now)).state,'paused');assert.equal(s.observe(boundInput(now)).resumeAvailable,true);
});

test('acquisition waiting rejects identity, transport, execution, archive, store, conflicting quote and changed window',()=>{
  const faults=[p=>p.snapshot.roundKey='other',p=>p.snapshot.eventUrl+='other',p=>p.snapshot.terms.threshold='101.00',
    p=>p.snapshot.exchangeContractId='other',p=>p.connection.generation='other',p=>p.snapshot.acquisition.generation='other',
    p=>p.connection.connected=false,p=>p.executionUncertain=true,p=>p.snapshot.logStatus='unavailable',
    p=>p.snapshot.quoteStatus.NO.status='conflicting',p=>p.snapshot.window.end=new Date(start+1800000).toISOString()];
  for(const fault of faults){let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(boundInput(now));now+=100;
    const bad=boundInput(now);bad.snapshot.liveUsable=false;fault(bad);const paused=s.observe(bad);
    assert.equal(paused.state,'paused');assert.equal(paused.acquisitionGrace,false);}
});

test('stopped observations and a restored supervisor do not restore acquisition recovery authority',()=>{
  let now=start+10000;const s=createSafetySupervisor({now:()=>now});s.observe(boundInput(now));now+=100;
  const bad=boundInput(now);bad.snapshot.liveUsable=false;assert.equal(s.observe(bad).acquisitionGrace,true);
  assert.equal(s.observe({...bad,collectorStopped:true}).state,'stopped');assert.equal(s.observe(bad).acquisitionGrace,false);
  assert.equal(createSafetySupervisor({now:()=>now}).observe(bad).acquisitionGrace,false);
});

test('restricted data recovery cannot resolve an older, restored or execution-uncertain incident',()=>{
  let now=start+10000,saved={version:1,activeId:null,incidents:[]};const store={supported:true,load:()=>structuredClone(saved),save:value=>{saved=structuredClone(value);}};
  const s=createSafetySupervisor({now:()=>now,store});s.observe(boundInput(now));now+=100;
  const bad=boundInput(now);bad.snapshot.liveUsable=false;s.observe(bad);now+=5000;s.observe(bad);s.observe(boundInput(now));
  assert.equal(s.recoverData({startedAt:now,generation:'test'}),false,'an incident from before this Start is not owned');
  const restored=createSafetySupervisor({now:()=>now,store});restored.observe(boundInput(now));
  assert.equal(restored.recoverData({startedAt:start,generation:'test'}),false);
  s.observe({...boundInput(now),executionUncertain:true});s.observe({...boundInput(now),executionUncertain:false});
  assert.equal(s.recoverData({startedAt:start,generation:'test'}),false);
});
test('a retained opposite quote stays stale without blocking a fresh actual leg',()=>{
  const now=start+20000,s=createSafetySupervisor({now:()=>now});assert.equal(s.observe(input(now)).ready,true);
  const p=input(now);p.snapshot.quoteStatus.NO.observedAt=new Date(now-5000).toISOString();
  const healthy=s.observe(p);assert.equal(healthy.state,'healthy');assert.equal(healthy.ready,true);assert.equal(assess(p,now).captureAgesMs.no,5000);
  assert.equal(p.snapshot.quoteStatus.NO.observedAt,new Date(now-5000).toISOString());
  p.snapshot.quoteStatus.YES.observedAt=new Date(now-5000).toISOString();
  assert.equal(s.observe(p).state,'paused');assert.ok(s.status().reasons.includes('quotes_stale'));
});
test('conflicting opposite evidence stays blocked while unavailable history does not veto a fresh leg',()=>{
  const now=start+20000;
  for(const status of ['conflicting','unavailable','stale',undefined]){
    const s=createSafetySupervisor({now:()=>now});assert.equal(s.observe(input(now)).ready,true);
    const p=input(now);p.snapshot.quoteStatus.NO.status=status;
    const result=s.observe(p);assert.equal(result.ready,status!=='conflicting');
    if(status==='conflicting')assert.ok(result.reasons.includes('capture_unpaired'));
  }
});
test('verified rollover recovery lasts less than two minutes and complete fresh next data ends it',()=>{
  let now=start+899000,queued=0;const s=createSafetySupervisor({now:()=>now,onIncident:()=>queued++});s.observe(input(now));
  for(const offset of [0,4999,5000,30000,119999]){
    now=start+900000+offset;assert.equal(s.observe(input(now)).state,'syncing');assert.equal(s.status().boundaryGrace,true);
    assert.equal(s.status().recoveryDeadline,new Date(start+1020000).toISOString());assert.equal(s.status().incidentId,null);
  }
  assert.equal(queued,0);assert.equal(s.observe(input(now,start+900000)).state,'healthy');
  assert.equal(s.status().boundaryGrace,false);assert.equal(s.status().recoveryDeadline,null);
});
test('old, navigating and partial next windows expire at the same old cutoff deadline exactly once',()=>{
  for(const mode of ['old','missing','partial']){
    let now=start+899000,queued=0;const s=createSafetySupervisor({now:()=>now,onIncident:()=>queued++});s.observe(input(now));
    const pending=()=>{const p=input(now,mode==='partial'?start+900000:start);
      if(mode==='missing')p.snapshot.window=null;if(mode==='partial')p.snapshot.quoteStatus.NO=null;
      p.snapshot.liveUsable=false;return p;};
    now=start+1019999;assert.equal(s.observe(pending()).state,'syncing');assert.equal(queued,0);
    now++;assert.equal(s.observe(pending()).state,'paused');assert.equal(s.status().boundaryGrace,false);assert.equal(queued,1);
    s.observe(pending());assert.equal(queued,1);
    assert.equal(s.observe(input(now,start+900000)).state,'paused');assert.equal(s.status().resumeAvailable,true);
  }
});
test('startup stale and a healthy reading before the final five seconds never authorize recovery',()=>{
  for(const healthyOffset of [null,-5001]){
    let now=start+900000+(healthyOffset||0);const s=createSafetySupervisor({now:()=>now});
    if(healthyOffset!==null)s.observe(input(now));now=start+900001;
    assert.equal(s.observe(input(now)).boundaryGrace,false);assert.equal(s.status().recoveryDeadline,null);
  }
  let now=start+895000;const s=createSafetySupervisor({now:()=>now});s.observe(input(now));now=start+900000;
  assert.equal(s.observe(input(now)).boundaryGrace,true);
});
test('rollover never masks unrelated source, transport, execution, archive, identity or incident faults',()=>{
  const faults=[
    p=>p.connection.connected=false,p=>p.connection.generation='other',p=>p.snapshot.acquisition.generation='other',
    p=>p.executionUncertain=true,p=>p.snapshot.logStatus='unavailable',p=>p.snapshot.logStatus='restore_unavailable',
    p=>p.snapshot.spotContext.sourceStatus='stale',p=>p.snapshot.spotContext.lastSourceUpdateAt=new Date(start+895001).toISOString(),
    p=>p.snapshot.spotContext.lastReadAt=null,p=>p.snapshot.spotContext.observedAt=new Date(start+900002).toISOString(),
    p=>p.snapshot.quoteStatus.NO.status='conflicting',p=>p.snapshot.window={start:'bad',end:'bad'},
    p=>p.snapshot.window=input(start+900001,start-900000).snapshot.window,
    p=>p.snapshot.window=input(start+900001,start+1800000).snapshot.window,
  ];
  for(const fault of faults){
    let now=start+899000;const s=createSafetySupervisor({now:()=>now});s.observe(input(now));
    now=start+900001;const p=input(now);fault(p);assert.equal(s.observe(p).state,'paused');assert.equal(s.status().boundaryGrace,false);
    assert.equal(s.observe(input(now)).state,'paused');assert.equal(s.status().boundaryGrace,false);
  }
  let now=start+899000;const broken=createSafetySupervisor({now:()=>now,store:{supported:true,load:()=>{throw Error('unavailable');}}});
  broken.observe(input(now));now=start+900001;assert.equal(broken.observe(input(now)).boundaryGrace,false);
});
test('a restored pause survives fresh public data and unresolved execution needs explicit reconciliation',()=>{
  let now=start+10000,saved={version:1,activeId:null,incidents:[]};const store={supported:true,load:()=>structuredClone(saved),save:v=>{saved=structuredClone(v);}};
  const first=createSafetySupervisor({now:()=>now,store});first.observe(input(now));const fault=input(now);fault.executionUncertain=true;
  first.observe(fault);const id=first.status().incidentId;
  const second=createSafetySupervisor({now:()=>now,store});assert.equal(second.observe(input(now)).state,'paused');
  assert.equal(second.resume(id),false);assert.ok(second.status().reasons.includes('execution_uncertain'));
  const reconciled=input(now);reconciled.executionUncertain=false;second.observe(reconciled);assert.equal(second.resume(id),true);
});
test('incident payload excludes raw input and a corrupted store blocks resume',()=>{
  let now=start+10000,saved;const store={supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save:v=>{saved=structuredClone(v);}};
  const s=createSafetySupervisor({now:()=>now,store});s.observe(input(now));const fault=input(now);
  fault.snapshot.holdings='PRIVATE_CANARY';fault.snapshot.error='PRIVATE_CANARY';fault.executionUncertain=true;s.observe(fault);
  assert.doesNotMatch(JSON.stringify(saved),/PRIVATE_CANARY|holdings|error/);assert.ok(validState(saved));
  const broken=createSafetySupervisor({now:()=>now,store:{supported:true,load:()=>{throw Error('corrupt');},save:()=>{throw Error('unwritable');}}});
  assert.equal(broken.observe(input(now)).state,'paused');assert.equal(broken.resume(),false);assert.equal(broken.status().persistence,'unavailable');
});
test('a startup without data becomes one incident after two minutes, while explicitly stopped observation does not',()=>{
  let now=start;const s=createSafetySupervisor({now:()=>now});assert.equal(s.observe({}).state,'syncing');now+=120000;
  assert.equal(s.observe({}).state,'paused');assert.equal(s.queued().length,1);
  const stopped=createSafetySupervisor({now:()=>now});stopped.observe({collectorStopped:true});now+=130000;
  assert.equal(stopped.observe({collectorStopped:true}).state,'stopped');assert.equal(stopped.queued().length,0);
});
test('restart marks an interrupted repair blocked without automatically retrying a running job',()=>{
  let now=start+10000,saved={version:1,activeId:null,incidents:[]};const store={supported:true,load:()=>structuredClone(saved),save:v=>{saved=structuredClone(v);}};
  const s=createSafetySupervisor({now:()=>now,store});s.observe(input(now));s.observe({...input(now),executionUncertain:true});
  s.updateDelivery(s.status().incidentId,{state:'running',attempts:1});
  const restored=createSafetySupervisor({now:()=>now,store});restored.observe(input(now));
  assert.equal(restored.status().incidentDelivery.state,'blocked');assert.equal(restored.status().incidentDelivery.reason,'repair_interrupted');
  assert.equal(restored.queued().length,0);
});

test('fresh partial books preserve market observation health while all missing prices stay blocked',()=>{
 const now=start+10000,p=input(now),s=createSafetySupervisor({now:()=>now});
 Object.assign(p.snapshot.quoteStatus.YES,{status:'partial',ask:null,bidStatus:'fresh',askStatus:'unavailable'});
 Object.assign(p.snapshot.quoteStatus.NO,{status:'partial',bid:null,bidStatus:'unavailable',askStatus:'fresh'});
 assert.equal(s.observe(p).ready,true);
 p.executionUncertain=true;assert.equal(s.observe(p).ready,false);
 const empty=input(now);for(const q of Object.values(empty.snapshot.quoteStatus))Object.assign(q,{status:'unavailable',bid:null,ask:null});
 const other=createSafetySupervisor({now:()=>now});assert.equal(other.observe(empty).ready,false);assert.ok(other.status().reasons.includes('quotes_missing'));
});

function auditedPriorFixture(options={}){
  const f=priorOrderFixture(options);
  f.proof.currentEntryAudit={schema:'current-entry-audit/v1',roundKey:f.proof.roundKey,
    contractFingerprint:f.proof.contractFingerprint,coverageStartedAt:Date.parse(f.row.start),validatedAt:Date.parse(f.current.snapshot.acquisition.capturedAt)};
  f.proof.priorOrderMarkets=[];
  return f;
}
test('durably bound historical execution can be scoped by a fresh funded current-entry audit before a matching history row appears',()=>{
  for(const restore of [false,true])for(const delayed of [false,true]){
    const f=auditedPriorFixture({restore}),before=f.supervisor.incidents()[0];
    assert.equal(f.supervisor.status().boundPriorExecution,true);
    if(delayed){
      const other=verifiedWorkerInput(Date.parse(f.row.end)+1000,1,'other',secondInstrument);
      f.proof.priorOrderMarkets=[{roundKey:other.snapshot.roundKey,...other.snapshot.window}];
    }
    assert.equal(f.admit(),true);
    const after=f.supervisor.incidents()[0];assert.ok(after.resolvedAt);
    for(const key of ['id','window','executionRoundKey','firstSeenAt','lastSeenAt','reasonCodes','acknowledged'])
      assert.deepEqual(after[key],before[key]);
    assert.equal(f.create().incidents()[0].resolvedAt,after.resolvedAt);
  }
});
test('current-entry audit cannot scope a missing, ambiguous, current or contradictory incident, stale audit, or invalid history',()=>{
  const cases={
    'legacy incident has no bound key':()=>auditedPriorFixture({legacy:true}),
    'missing audit':f=>{delete f.proof.currentEntryAudit;},'wrong type':f=>{f.proof.currentEntryAudit.schema='display-score';},
    'uncovered historical liability':f=>{f.proof.currentEntryAudit.coverageStartedAt=Date.parse(f.row.start)+1;},
    'newly enrolled ledger':f=>{f.proof.currentEntryAudit.coverageStartedAt=f.proof.currentEntryAudit.validatedAt;},
    'missing coverage':f=>{delete f.proof.currentEntryAudit.coverageStartedAt;},'unexpected field':f=>{f.proof.currentEntryAudit.score=10;},'old ledger read':f=>{f.proof.currentEntryAudit.validatedAt-=5000;},
    'future read':f=>{f.proof.currentEntryAudit.validatedAt++;},'different public fingerprint':f=>{f.proof.currentEntryAudit.contractFingerprint+='x';},
    'different bound round':f=>{f.proof.currentEntryAudit.roundKey=f.row.roundKey;},'ambiguous signal':f=>{f.supervisor.observe({...f.current,executionUncertain:true,executionIssueRound:null});},
    'current signal':f=>{f.supervisor.observe({...f.current,executionUncertain:true,executionIssueRound:f.current.snapshot.roundKey});},
    'same old window different target':f=>{f.proof.priorOrderMarkets=[{...f.row,roundKey:f.row.roundKey.replace(/\|[^|]+$/,'|51.23')}];},
    'current row':f=>{f.proof.priorOrderMarkets=[{roundKey:f.current.snapshot.roundKey,...f.current.snapshot.window}];},
    'duplicate history rows':f=>{f.proof.priorOrderMarkets=[f.row,f.row];},'malformed row':f=>{f.proof.priorOrderMarkets=[{}];},
    'storage failure':f=>{f.saveFails();}
  };
  for(const [name,change] of Object.entries(cases)){
    const original=auditedPriorFixture(),f=change(original)||original;
    assert.equal(f.admit(),false,name);assert.equal(f.supervisor.incidents()[0].resolvedAt,null,name);
  }
});
