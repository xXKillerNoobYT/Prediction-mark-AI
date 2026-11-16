'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {createHash,webcrypto}=require('node:crypto');
const Proof=require('../extension/public-settlement-proof.js'),Public=require('../extension/public-records.js'),Market=require('../extension/market.js');
const {sanitizeIdentity}=require('../companion/public-settlement.cjs');
const T=Date.parse('2026-11-14T23:34:00Z'),END=Date.parse('2026-11-14T23:45:00Z'),NOW=END+10000,iso=value=>new Date(value).toISOString();
const EVENT='11111111-1111-4111-8111-111111111111',ID='22222222-2222-4222-8222-222222222222';
const clone=value=>structuredClone(value);
function fixture(){
  const sourceUrl='https://robinhood.com/events/btc-original-contract',title='BTC 15 min · 6:30–6:45 PM EST';
  const condition="If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms=Market.parseAbout('Will the price of Bitcoin be at or above the $100.00 target price? '+condition,title,null);
  const symbol='KXBTC15M-26NOV141845-45',roundKey=Market.roundKey(terms.window,terms.threshold,sourceUrl);
  const evidence={kind:'companion-public-book',sourceUrl,roundKey,eventId:EVENT,instrumentId:ID,symbol,sourceUpdatedAt:iso(T-100),receivedAt:iso(T-50),
    validatedAt:iso(T),identityVerifiedAt:iso(T),metadataReceivedAt:iso(T-10),quoteState:'active'};
  const observation=Public.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:iso(T),
    sourceHealth:{sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T-100)},
    pairs:['YES','NO'].map(side=>({side,threshold:'100.00',condition:'or above',bid:40,ask:42,observedAt:iso(T-100),
      thresholdProvenance:'About',provenance:'companion-public-book',quoteEvidence:evidence}))});
  const binding={roundKey,sourceUrl,contractFingerprint:Public.contractFingerprint(observation),tabId:7,documentId:'original-doc',side:'YES',mode:'BUY'};
  const identity={sourceUrl,eventId:EVENT,instrumentId:ID,symbol,title,window:{...terms.window},threshold:'100.00',condition};
  const fingerprint=sanitizeIdentity(identity).fingerprint;
  const receipt={status:'settled',identityFingerprint:fingerprint,observedAt:iso(NOW-100),resolutionTime:iso(END),settlementTime:iso(END+4000),
    value:'100.00',winner:'YES',source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'};
  return {observation,binding,identity,response:{status:'settled',identity:{...clone(identity),fingerprint},proof:receipt}};
}

test('capture returns only the original canonical public identity bound to the native document contract',()=>{
  const f=fixture(),identity=Proof.captureIdentity(f.observation,f.binding,T);
  assert.deepEqual(identity,f.identity);assert.equal(Object.keys(identity).join(','),'sourceUrl,eventId,instrumentId,symbol,title,window,threshold,condition');
  assert.ok(Object.isFrozen(identity));assert.ok(Object.isFrozen(identity.window));
  assert.equal(createHash('sha256').update(JSON.stringify(identity)).digest('hex'),sanitizeIdentity(identity).fingerprint);
  f.observation.terms.threshold='999.00';f.binding.side='NO';assert.equal(identity.threshold,'100.00');
  assert.doesNotMatch(JSON.stringify(identity),/documentId|tabId|position|quantity|cash|fingerprint/);
});

test('capture never reads or copies private extra fields on the observation or native binding',()=>{
  const f=fixture();let reads=0;
  for(const value of [f.observation,f.binding])Object.defineProperty(value,'privateHoldings',{enumerable:true,get(){reads++;throw Error('PRIVATE_CANARY');}});
  const identity=Proof.captureIdentity(f.observation,f.binding,T);assert.deepEqual(identity,f.identity);assert.equal(reads,0);
  assert.doesNotMatch(JSON.stringify(identity),/PRIVATE_CANARY|privateHoldings|holding|balance/);
});

test('capture refuses changed bindings, missing public sides and stale or unverified original evidence',()=>{
  const mutations=[
    f=>f.binding.roundKey+='other',f=>f.binding.sourceUrl+='-other',f=>f.binding.contractFingerprint+='other',f=>delete f.binding.contractFingerprint,
    f=>f.observation.pairs.pop(),f=>delete f.observation.pairs[0].quoteEvidence,
    f=>f.observation.pairs[1].quoteEvidence.instrumentId=EVENT,f=>f.observation.pairs[0].quoteEvidence.eventId='invalid',
    f=>f.observation.pairs[0].quoteEvidence.symbol='ETH-15M',f=>f.observation.pairs[0].quoteEvidence.sourceUrl+='other',
    f=>f.observation.pairs[0].quoteEvidence.roundKey+='other',f=>f.observation.pairs[0].quoteEvidence.validatedAt=iso(T+1),
    f=>f.observation.sourceHealth.sourceStatus='missing',f=>f.observation.sourceHealth.lastSourceUpdateAt=iso(T-5000),
    f=>f.observation.sourceHealth.lastReadAt=iso(T+1),f=>f.observation.observedAt=iso(T+1),
    f=>f.observation.terms.source='another settlement feed',f=>f.observation.terms.averaging='spot',
    f=>f.observation.terms.condition=f.observation.terms.condition.replace('at least','greater than'),
    f=>f.observation.window.end=iso(END+900000),f=>f.observation.sourceUrl='https://evil.example/events/btc-original-contract',
  ];
  for(const mutate of mutations){const f=fixture();mutate(f);assert.equal(Proof.captureIdentity(f.observation,f.binding,T),null,mutate.toString());}
  const f=fixture();assert.equal(Proof.captureIdentity(f.observation,f.binding,T+4900),null,'source time reaches five seconds');
  assert.equal(Proof.captureIdentity(f.observation,f.binding,END),null,'identity is not captured from an expired market');
  assert.equal(Proof.captureIdentity(f.observation,f.binding,T-1),null,'future capture cannot prove the original binding');
});

test('a fresh official receipt matches the exact original identity and literal equality resolves YES',async()=>{
  const f=fixture(),proof=await Proof.verifyTerminalProof(f.identity,f.response,NOW);
  assert.deepEqual(proof,{...f.response.proof,reason:null});assert.ok(Object.isFrozen(proof));
  assert.equal(proof.winner,'YES');assert.doesNotMatch(JSON.stringify(proof),/cash|payout|position|quantity|fee|fill/);
  f.response.proof.value='99.99999999';f.response.proof.winner='NO';assert.equal((await Proof.verifyTerminalProof(f.identity,f.response,NOW)).winner,'NO');
  f.response.proof.value='100.00000000';f.response.proof.winner='YES';assert.equal((await Proof.verifyTerminalProof(f.identity,f.response,NOW)).winner,'YES');
  f.response.proof.reason=null;assert.ok(await Proof.verifyTerminalProof(f.identity,f.response,NOW),'optional reader reason:null remains compatible');
});

test('self-consistent response fingerprints cannot substitute a different original contract',async()=>{
  for(const [key,value]of [['sourceUrl','https://robinhood.com/events/btc-other'],['eventId',ID],['instrumentId',EVENT],['symbol','KXBTC15M-OTHER'],
    ['title','BTC 15 min · 6:45–7:00 PM EST'],['threshold','101.00'],['condition','Different exact equality terms']]){
    const f=fixture();f.response.identity[key]=value;
    const altered={...f.response.identity};delete altered.fingerprint;
    const hash=createHash('sha256').update(JSON.stringify(altered)).digest('hex');f.response.identity.fingerprint=hash;f.response.proof.identityFingerprint=hash;
    assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,NOW),null,key);
  }
  const f=fixture();f.response.identity.window.start=iso(END);f.response.identity.window.end=iso(END+900000);
  assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,NOW),null);
});

test('forged hashes, altered equality, cutoff, time and outcome state remain unknown',async()=>{
  const mutations=[
    f=>f.response.identity.fingerprint='0'.repeat(64),f=>f.response.proof.identityFingerprint='0'.repeat(64),
    f=>f.response.proof.resolutionTime=iso(END+1),f=>f.response.proof.settlementTime=iso(END-1),
    f=>f.response.proof.settlementTime=iso(NOW),f=>f.response.proof.observedAt=iso(NOW+1),
    f=>f.response.proof.observedAt=iso(NOW-5000),f=>f.response.proof.observedAt='bad',
    f=>f.response.proof.source='BTC context quote',f=>f.response.proof.derivation='strictly-above',
    f=>f.response.proof.winner='NO',f=>f.response.proof.status='pending',f=>f.response.status='unknown',
    f=>f.response.identity.condition=f.response.identity.condition.replace('at least','greater than'),
    f=>f.response.proof.reason='unverified',
  ];
  for(const mutate of mutations){const f=fixture();mutate(f);assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,NOW),null,mutate.toString());}
  for(const value of ['1e2',' 100.00','100,000.00','100.000000001','-100','NaN',100,null]){
    const f=fixture();f.response.proof.value=value;assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,NOW),null,String(value));
  }
  const f=fixture();f.response.proof.observedAt=iso(NOW-4999);assert.ok(await Proof.verifyTerminalProof(f.identity,f.response,NOW));
  assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,END-1),null);
  assert.equal(await Proof.verifyTerminalProof(f.identity,{status:'unknown',reason:'reader_busy',identityFingerprint:f.response.identity.fingerprint},NOW),null);
});

test('receipt validation rejects extra private fields, inherited fields and accessors without reading them',async()=>{
  for(const path of ['response','identity','proof','window']){
    const f=fixture(),value=path==='response'?f.response:path==='identity'?f.response.identity:path==='window'?f.response.identity.window:f.response.proof;
    value.privateHoldings='PRIVATE_CANARY';assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,NOW),null,path);
  }
  for(const target of ['identity','proof']){
    const f=fixture();Object.setPrototypeOf(f.response[target],{privateHoldings:'PRIVATE_CANARY'});
    assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,NOW),null);
  }
  const f=fixture();let reads=0;Object.defineProperty(f.response.proof,'winner',{enumerable:true,get(){reads++;throw Error('PRIVATE_CANARY');}});
  assert.equal(await Proof.verifyTerminalProof(f.identity,f.response,NOW),null);assert.equal(reads,0);
  const symbol=fixture();symbol.response.proof[Symbol('private')]='PRIVATE_CANARY';assert.equal(await Proof.verifyTerminalProof(symbol.identity,symbol.response,NOW),null);
});

test('validation copies the original receipt before awaiting the fingerprint and never mutates inputs',async()=>{
  const f=fixture(),before=JSON.stringify(f),pending=Proof.verifyTerminalProof(f.identity,f.response,NOW);
  assert.equal(JSON.stringify(f),before);f.response.proof.value='0';f.response.proof.winner='NO';f.response.identity.threshold='999.00';
  const proof=await pending;assert.equal(proof.value,'100.00');assert.equal(proof.winner,'YES');assert.equal(proof.reason,null);
});

test('browser UMD capture and SubtleCrypto verification match the existing companion identity hash',async()=>{
  const context=vm.createContext({crypto:webcrypto,TextEncoder,URL});
  for(const file of ['market.js','public-records.js','public-settlement-proof.js'])vm.runInContext(fs.readFileSync(require.resolve('../extension/'+file),'utf8'),context);
  const f=fixture();context.fixtureJSON=JSON.stringify(f);context.captureNow=T;context.verifyNow=NOW;
  vm.runInContext('fixture=JSON.parse(fixtureJSON); captured=PublicSettlementProof.captureIdentity(fixture.observation,fixture.binding,captureNow)',context);
  assert.equal(JSON.stringify(context.captured),JSON.stringify(f.identity));
  const proof=await vm.runInContext('PublicSettlementProof.verifyTerminalProof(captured,fixture.response,verifyNow)',context);
  assert.equal(proof.identityFingerprint,sanitizeIdentity(f.identity).fingerprint);assert.equal(proof.winner,'YES');assert.ok(Object.isFrozen(proof));
  vm.runInContext('crypto={subtle:{digest:async()=>new Uint8Array(32).buffer}}',context);
  assert.equal(await vm.runInContext('PublicSettlementProof.verifyTerminalProof(captured,fixture.response,verifyNow)',context),null,'wrong browser digest fails closed');
});
