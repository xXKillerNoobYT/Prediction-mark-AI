'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{createHash}=require('node:crypto');
const {planRecord,cleanResearchRecord}=require('../companion/research-store.cjs'),{createShadowLedger}=require('../companion/shadow-ledger.cjs');
const {freezeHoldout}=require('../companion/research-evaluation.cjs'),Review=require('../extension/research-review.js'),P=require('../extension/public-records.js'),M=require('../extension/market.js');
const T=Date.parse('2026-11-14T23:34:00Z'),Q=900000,iso=n=>new Date(n).toISOString(),hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function plan(){const title='BTC 15 min · 6:30–6:45 PM EST',terms=M.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  const health={sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T)},spot={price:'$101.00',observedAt:iso(T),...health};
  const observation=P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/research-persistence',title,terms,window:terms.window,observedAt:iso(T),sourceHealth:health,
    pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:40,ask:41},{side:'NO',threshold:'100.00',condition:'or above',bid:58,ask:59}]});
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',probabilityYes:.7,strength:8,inputHash:hash('input'),modelAction:'YES',actionConfidence:.8,
    inputObservation:{...observation,spotContext:spot},inputAsOf:iso(T),expiresAt:iso(T+30000),roundKey:observation.roundKey};
  return Review.buildPublicPlan({observation,spot,forecast,privateFacts:{privateCanary:'PRIVATE'},assumptions:{jevExpenseCents:2,
    fees:{openingFeeCentsPerContract:2,closingFeeCentsPerContract:2,settlementFeeCentsPerContract:2}}},T);
}
function study(){const feeBasis={openingFeeCentsPerContract:2,closingFeeCentsPerContract:2,settlementFeeCentsPerContract:2,declaredRunningCostPerRoundCents:null,
  developmentCostMethod:'previous-three-completed-rounds-else-two-cent-baseline',nativeFeeSchedule:null,actualFeesVerified:false};
  const codeFingerprints={rule:hash('rule'),input:hash('input'),cost:hash('cost'),regime:hash('regime')},start=Math.floor(T/Q)*Q+Q;
  const manifest=freezeHoldout({frozenAt:iso(T),trainingEnd:iso(T),evaluationStart:iso(start),evaluationEnd:iso(start+10*Q),trainingRoundIds:[],
    ruleFingerprint:codeFingerprints.rule,inputFingerprint:codeFingerprints.input,costFingerprint:hash([codeFingerprints.cost,feeBasis]),regimeDefinitionFingerprint:codeFingerprints.regime});
  return {schemaVersion:'research-study-record/v1',id:manifest.fingerprint,createdAt:iso(T),feeBasis,codeFingerprints,manifest};}
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-research-store-')),filePath=path.join(dir,'public.shadow.jsonl');let now=T;
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return {filePath,open:()=>createShadowLedger({filePath,now:()=>now}),advance:ms=>now+=ms};}

test('original public plans and holdout studies append once, survive restart and never rewrite after expiry',t=>{
  const f=fixture(t),ledger=f.open(),original=planRecord('a'.repeat(64),plan()),frozen=study();
  assert.equal(ledger.recordResearch('research_plan',original),true);assert.equal(ledger.recordResearch('research_study',frozen),true);
  const bytes=fs.readFileSync(f.filePath,'utf8');assert.equal(ledger.recordResearch('research_plan',original),true);
  assert.equal(fs.readFileSync(f.filePath,'utf8'),bytes);f.advance(20*Q);
  const restored=f.open();assert.deepEqual(restored.research().plans,[original]);assert.deepEqual(restored.research().studies,[frozen]);
  assert.equal(fs.readFileSync(f.filePath,'utf8'),bytes);assert.doesNotMatch(bytes,/PRIVATE|privateFacts|actualTradeCosts|Authorization|budgetComparison/);
  const changed=structuredClone(original.plan);changed.sides.YES.entryPriceCents=41;
  assert.equal(restored.recordResearch('research_plan',planRecord(original.forecastReference,changed)),false);
  assert.equal(fs.readFileSync(f.filePath,'utf8'),bytes);
});

test('durable plans reject private or unknown nested fields, arbitrary fingerprint text and native facts',()=>{
  const original=planRecord('b'.repeat(64),plan());assert.ok(cleanResearchRecord('research_plan',original));
  for(const mutate of [x=>x.plan.privateFacts={},x=>x.plan.sides.YES.actualTradeCosts={},x=>x.plan.binding.forecastSignature='PRIVATE',
    x=>x.plan.limitations[0]='PRIVATE',x=>x.plan.sides.YES.holdToSettlement.entryFee.source='verified_native_review',
    x=>x.plan.binding.marketFingerprint=JSON.stringify({privateCanary:'PRIVATE'})]){
    const bad=structuredClone(original);mutate(bad);bad.id=hash([bad.forecastReference,bad.plan]);assert.equal(cleanResearchRecord('research_plan',bad),null);
  }
});

test('study cost/code/frozen fields are hash-bound and malformed archive research records block replay',t=>{
  const frozen=study();assert.ok(cleanResearchRecord('research_study',frozen));
  const bad=structuredClone(frozen);bad.feeBasis.settlementFeeCentsPerContract=0;assert.equal(cleanResearchRecord('research_study',bad),null);
  const f=fixture(t),ledger=f.open();assert.equal(ledger.recordResearch('research_study',frozen),true);
  fs.appendFileSync(f.filePath,JSON.stringify({version:1,type:'research_plan',value:{privateCanary:'PRIVATE'}})+'\n');
  assert.equal(f.open().status().status,'blocked');assert.doesNotMatch(JSON.stringify(f.open().research()),/PRIVATE|privateCanary/);
});
