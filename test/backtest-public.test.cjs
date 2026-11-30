'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const Public=require('../extension/public-records.js'),Market=require('../extension/market.js');
const {identityFromObservation}=require('../companion/public-settlement.cjs');
const Data=require('../companion/backtest-data.cjs'),Eval=require('../companion/backtest-evaluation.cjs'),CLI=require('../scripts/backtest-public.cjs');
const T=Date.parse('2026-11-14T23:30:00Z'),Q=900000,iso=n=>new Date(n).toISOString(),hash=Data.digest,COHORT=hash('backtest-fixture');
function observation(n=0,at=T+n*Q+1000){
 const start=T+n*Q,end=start+Q;
 const fmt=(v,options)=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',...options}).format(v);
 const clock=v=>fmt(v,{hour:'numeric',minute:'2-digit',hour12:true}),day=v=>fmt(v,{year:'numeric',month:'long',day:'numeric'});
 const title=`BTC 15 min · ${clock(start)}–${clock(end)} EST`;
 const about=`Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${clock(end)} EST on ${day(end)} is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${clock(start)} EST on ${day(start)}, then the market resolves to Yes.`;
 const terms=Market.parseAbout(about,title,null),sourceUrl='https://robinhood.com/events/btc-backtest-fixture-'+n,when=iso(at);
 const evidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',instrumentId:'22222222-2222-4222-8222-222222222222',
  symbol:'KXBTC15M-BACKTEST',sourceUrl,roundKey:Market.roundKey(terms.window,terms.threshold,sourceUrl),sourceUpdatedAt:when,receivedAt:when,
  validatedAt:when,identityVerifiedAt:when,metadataReceivedAt:when,quoteState:'active'};
 return Public.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:when,
  sourceHealth:{sourceStatus:'fresh',lastReadAt:when,lastSourceUpdateAt:when},
  pairs:['YES','NO'].map((side,i)=>({side,threshold:'100.00',condition:'or above',bid:i?58:40,ask:i?59:41,observedAt:when,
   provenance:'companion-public-book',thresholdProvenance:'About',quoteEvidence:evidence}))});
}
function forecast(n=0,offset=1000,p=.8){
 const at=T+n*Q+offset,o=observation(n,at),spot={price:'$101.00',observedAt:iso(at)};
 return Public.sanitize({type:'forecast',at:iso(at),evidenceReceivedAt:iso(at),reference:hash([n,offset,p]),forecast:{kind:'uncalibrated',method:'jev-noul-v1',
  model:'typesafe/jev-1.14',modelAction:'WAIT',probabilityYes:p,actionConfidence:.8,strength:2,inputTokens:100,reportedCost:.01,
  inputHash:hash(['input',n,offset]),inputAsOf:iso(at),expiresAt:iso(at+30000),roundKey:o.roundKey,inputObservation:{...o,spotContext:spot},
  recommendation:{action:'WAIT'}}});
}
function referenceRound(n=0,{winner='YES',exit=60,entry=40,unfilled=false}={}){
 const start=T+n*Q,end=start+Q,identity=identityFromObservation(observation(n));
 const order=(action,price,at)=>({action,wouldPrepare:true,exactLiveSubmission:false,decisionId:hash([n,action]),side:'YES',quantity:1,limitCents:price,strength:8,probability:.8,
  preparedAt:iso(at),forecastInputAt:iso(at),forecastExpiresAt:iso(at+5000),quoteSourceAt:iso(at),
  fill:{at:iso(at),sourceAt:iso(at),quoteCents:price,priceCents:price,quantity:1}});
 const buy=entry===null?null:order('BUY',entry,start+1000);if(unfilled&&buy)buy.fill=null;
 return {id:hash([COHORT,iso(start)]),cohortId:COHORT,revision:1,start:iso(start),end:iso(end),at:iso(end+1000),
  policy:{id:'price-aware-action-v1',version:1,quantity:1,minRating:7,entryFeeCents:2,exitFeeCents:2,runningCostPerRoundCents:2,settlementFeeCents:0},
  identity,entry:buy,exit:buy?.fill&&exit!==null?order('CLOSE',exit,start+2000):null,
  settlement:{status:'settled',reason:null,identityFingerprint:identity.fingerprint,observedAt:iso(end+1000),resolutionTime:iso(end),settlementTime:iso(end+1000),
   value:winner==='YES'?'100.00':'99.00',winner,source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'},
  partialStart:false,hasGap:false,observedData:true,coverage:{firstFreshAt:iso(start),lastFreshAt:iso(end-1),coveredUntil:iso(end),maxGapMs:0}};
}
function fixture(t,records=[],rounds=[]){
 const parent=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-backtest-')),runtime=path.join(parent,'runtime');fs.mkdirSync(runtime);
 t.after(()=>{const resolved=fs.realpathSync(parent);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert.match(path.basename(resolved),/^pmai-backtest-/);fs.rmSync(resolved,{recursive:true,force:true});});
 const publicFile=path.join(runtime,Data.BASENAME),shadowFile=path.join(runtime,Data.SHADOW);
 fs.writeFileSync(publicFile,records.map(r=>JSON.stringify(r)+'\n').join(''));
 fs.writeFileSync(shadowFile,rounds.map(value=>JSON.stringify({version:1,type:'round',value})+'\n').join(''));
 return {parent,runtime,publicFile,shadowFile,capture:options=>Data.captureDataset({runtimeDir:runtime,asOf:iso(T+3*Q),...options})};
}
function rehash(value){const {fingerprint,...body}=value;return {...body,fingerprint:hash(body)};}
function b3Dataset(record){return rehash({schemaVersion:'public-backtest-dataset/v1',asOf:iso(T+3*Q),sourcePolicy:'exact-local-public-basename-and-prefix/v1',
 selection:{strategy:'recent_segments',availablePublicFiles:0,selectedPublicFiles:[],excludedPublicFiles:[],requestedSegments:1,maxBytes:1024,maxRecords:1,shadowRequested:false},
 sources:[],counts:{acceptedRecords:1,duplicates:0,invalidRecords:0,futureRecords:0,legacyAvailability:0,shadowRejected:0,shadowRecords:0,lines:1},
 status:'complete_selected_prefixes',partialReasons:[],records:[record],shadow:{rounds:[],plans:[],studies:[]},privacy:'sanitized-public-research-only',
 integrityBasis:'captured-byte-prefix-hash; not independent arrival-time attestation',executionEnabled:false,modelCalls:0});}
function b3LegacyForecast(){const record=forecast(),input=record.forecast.inputObservation,{displayThreshold,...terms}=input.terms;
 record.forecast.contractFingerprint=JSON.stringify({roundKey:input.roundKey,sourceUrl:input.sourceUrl,threshold:input.threshold,terms});return record;}

test('B3 offline datasets preserve exact old and current forecast bytes and references',()=>{
 const current=forecast(),legacy=b3LegacyForecast();
 assert.notEqual(current.forecast.contractFingerprint,legacy.forecast.contractFingerprint);
 const compare=structuredClone(current);compare.forecast.contractFingerprint=legacy.forecast.contractFingerprint;assert.deepEqual(compare,legacy);
 for(const record of [legacy,current]){
  const dataset=b3Dataset(record),before=JSON.stringify(dataset),reference=record.reference,inputHash=record.forecast.inputHash;
  assert.equal(Data.validateDataset(dataset),dataset);assert.equal(JSON.stringify(dataset),before);
  assert.equal(dataset.records[0].reference,reference);assert.equal(dataset.records[0].forecast.inputHash,inputHash);
  assert.equal(dataset.records[0].evidenceReceivedAt,record.evidenceReceivedAt);
 }
 assert.equal(Public.sanitize(legacy).forecast.contractFingerprint,current.forecast.contractFingerprint);
});

test('B3 offline legacy compatibility rejects every change beyond the exact previous fingerprint',()=>{
 const legacy=b3LegacyForecast();
 for(const alter of [r=>r.forecast.contractFingerprint='arbitrary',r=>r.forecast.contractFingerprint=' '+r.forecast.contractFingerprint,
  r=>r.forecast.contractFingerprint=JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(r.forecast.contractFingerprint)).reverse())),
  r=>r.forecast.contractFingerprint=r.forecast.contractFingerprint.replace('BRTI','WRONG'),
  r=>r.privateCanary='synthetic-private-reject',r=>r.forecast.inputObservation.privateCanary='synthetic-private-reject',
  r=>r.forecast.inputObservation.pairs[0].bid=999,r=>r.forecast.inputFingerprint='different',
  r=>r.at='2027-01-01T00:00:00.000Z',r=>r.forecast.inputHash='invalid',r=>r.forecast.expiresAt='invalid']){
  const record=structuredClone(legacy);alter(record);const dataset=b3Dataset(record),before=JSON.stringify(dataset);
  assert.throws(()=>Data.validateDataset(dataset),/dataset_integrity_failed|invalid/);assert.equal(JSON.stringify(dataset),before);
 }
 const badHash=b3Dataset(legacy);badHash.records[0].reference='f'.repeat(64);assert.throws(()=>Data.validateDataset(badHash),/dataset_integrity_failed/);
 const badSchema=rehash({...b3Dataset(legacy),schemaVersion:'public-backtest-dataset/v2'});assert.throws(()=>Data.validateDataset(badSchema),/dataset_integrity_failed/);
});
test('snapshot hashes immutable captured prefixes while the public archive appends',async t=>{
 const first=forecast(),f=fixture(t,[first]);const original=fs.readFileSync(f.publicFile),pending=f.capture();
 fs.appendFileSync(f.publicFile,JSON.stringify(forecast(0,2000))+'\n');const dataset=await pending;
 const receipt=dataset.sources.find(s=>s.basename===Data.BASENAME);assert.equal(receipt.prefixBytes,original.length);assert.equal(receipt.sha256,hash(original));
 assert.equal(dataset.records.length,1);assert.ok(Object.isFrozen(dataset.records[0].forecast));assert.match(receipt.fileId.inode,/^\d+$/);
 assert.equal((await f.capture()).records.length,2);assert.equal(Data.validateDataset(dataset),dataset);
});
test('recent selection and byte/record limits explicitly report omissions and incomplete lines',async t=>{
 const f=fixture(t,[forecast()]);fs.writeFileSync(path.join(f.runtime,'records.isolwbox.part-0001.jsonl'),JSON.stringify(forecast(1))+'\n{"type":');
 const selected=await f.capture({segments:1});assert.deepEqual(selected.selection.selectedPublicFiles,['records.isolwbox.part-0001.jsonl']);
 assert.ok(selected.partialReasons.includes('older_segments_not_selected'));assert.ok(selected.partialReasons.includes('incomplete_source_tail'));
 assert.equal(selected.records.length,1);const limited=await f.capture({segments:2,maxRecords:1});assert.ok(limited.partialReasons.includes('record_limit'));
 const bytes=await f.capture({maxBytes:1024});assert.ok(bytes.partialReasons.includes('selected_source_byte_limit'));assert.equal(bytes.records.length,0);
});
test('only exact public basenames are opened and unsafe file identities are refused',async t=>{
 const f=fixture(t,[forecast()]);fs.writeFileSync(path.join(f.runtime,'settings.auth.json'),'{"privateCanary":"NEVER_EXPORT"}');
 fs.writeFileSync(path.join(f.runtime,'records.isolwbox.private.jsonl'),'{"privateCanary":"NEVER_EXPORT"}');
 assert.doesNotMatch(JSON.stringify(await f.capture()),/NEVER_EXPORT|settings.auth/);
 const link=path.join(f.runtime,'records.isolwbox.part-0001.jsonl');fs.linkSync(f.publicFile,link);
 await assert.rejects(f.capture(),/unsafe_source_file/);
});
test('sanitization strips private fields and rejects unknown, future and malformed records',async t=>{
 const r=forecast();r.privateCanary='NEVER_EXPORT';r.forecast.inputObservation.privateCanary='NEVER_EXPORT';
 const f=fixture(t,[r,{type:'execution',at:iso(T),privateCanary:'NEVER_EXPORT'},
  {type:'spot',at:iso(T+4*Q),spot:{price:'$101.00',observedAt:iso(T+4*Q)}}]);
 fs.appendFileSync(f.publicFile,'{bad json}\n');const data=await f.capture();assert.equal(data.records.length,1);assert.equal(data.counts.invalidRecords,2);
 assert.equal(data.counts.futureRecords,1);assert.doesNotMatch(JSON.stringify(data),/NEVER_EXPORT|privateCanary/);
});
test('compatible receipts dedupe to their earliest original availability; conflicting forecast IDs quarantine all variants',async t=>{
 const first=forecast(),later=structuredClone(first);later.evidenceReceivedAt=iso(T+2000);
 const f=fixture(t,[later,first]);let data=await f.capture();assert.equal(data.records.length,1);assert.equal(data.records[0].evidenceReceivedAt,first.evidenceReceivedAt);
 const conflict=structuredClone(first);conflict.forecast.probabilityYes=.1;fs.appendFileSync(f.publicFile,JSON.stringify(conflict)+'\n');
 data=await f.capture();assert.equal(data.records.length,0);assert.ok(data.partialReasons.includes('conflicting_forecast_references'));
});
test('replay import rejects rehashed private drift throughout the envelope and checks original fingerprint',async t=>{
 const f=fixture(t,[forecast()],[referenceRound()]),data=await f.capture();assert.equal(data.shadow.rounds.length,1);
 for(const mutate of [d=>d.privateCanary='NEVER_EXPORT',d=>d.selection.privateCanary='NEVER_EXPORT',d=>d.sources[0].privateCanary='NEVER_EXPORT',
  d=>d.counts.privateCanary='NEVER_EXPORT',d=>d.shadow.privateCanary='NEVER_EXPORT',d=>d.shadow.rounds[0].entry.privateCanary='NEVER_EXPORT',
  d=>d.shadow.plans.push({privateCanary:'NEVER_EXPORT'}),d=>d.shadow.studies.push({privateCanary:'NEVER_EXPORT'}),d=>d.partialReasons.push('private_canary')]){
  const changed=structuredClone(data);mutate(changed);assert.throws(()=>Data.validateDataset(rehash(changed)),/dataset_integrity_failed/);
 }
 const changed=structuredClone(data);changed.records[0].forecast.probabilityYes=.2;assert.throws(()=>Data.validateDataset(changed),/dataset_integrity_failed/);
});
test('shadow duplicate revisions dedupe and conflicting revisions are quarantined',async t=>{
 const r=referenceRound(),f=fixture(t,[],[r,r]);let d=await f.capture();assert.equal(d.shadow.rounds.length,1);assert.ok(d.counts.duplicates>0);
 const changed=structuredClone(r);changed.entry.limitCents=41;changed.entry.fill.priceCents=41;
 fs.appendFileSync(f.shadowFile,JSON.stringify({version:1,type:'round',value:changed})+'\n');d=await f.capture();
 assert.equal(d.shadow.rounds.length,0);assert.ok(d.partialReasons.includes('conflicting_shadow_revisions'));
});
test('shadow date text is canonicalized and undeclared cost metadata never enters the public envelope',async t=>{
 const r=referenceRound();r.entry.preparedAt=new Date(Date.parse(r.entry.preparedAt)).toUTCString()+' (NEVER_EXPORT)';
 r.policy.runningCostEstimate={status:'NEVER_EXPORT',value:2,source:'user-baseline-per-round',asOf:null,roundStart:null};
 const f=fixture(t,[],[r]);const rejected=await f.capture();assert.equal(rejected.shadow.rounds.length,0);assert.doesNotMatch(JSON.stringify(rejected),/NEVER_EXPORT/);
 delete r.policy.runningCostEstimate;fs.writeFileSync(f.shadowFile,JSON.stringify({version:1,type:'round',value:r})+'\n');
 const clean=await f.capture();assert.equal(clean.shadow.rounds.length,1);assert.equal(clean.shadow.rounds[0].entry.preparedAt,iso(T+1000));
 assert.doesNotMatch(JSON.stringify(clean),/NEVER_EXPORT/);Data.validateDataset(clean);
});
test('coverage patches cannot erase gaps or move original coverage backward',async t=>{
 const r=referenceRound();r.hasGap=true;
 const patch={version:1,type:'coverage',value:{id:r.id,revision:2,at:iso(T+Q+2000),coverage:r.coverage,hasGap:false}};
 const f=fixture(t,[],[r]);fs.appendFileSync(f.shadowFile,JSON.stringify(patch)+'\n');const data=await f.capture();
 assert.equal(data.shadow.rounds[0].hasGap,true);assert.equal(data.shadow.rounds[0].revision,1);
 assert.ok(data.partialReasons.includes('invalid_shadow_coverage_patch'));
});
test('forecast accuracy includes untraded weak and expired-at-publication predictions with separate per-cycle denominator',async t=>{
 const records=[forecast(0,1000,.8),forecast(0,2000,.7),forecast(0,3000,.6),forecast(1,1000,.9)];
 records[2].forecast.expiresAt=iso(T+3100);records[2].at=records[2].evidenceReceivedAt=iso(T+4000);
 const f=fixture(t,records,[referenceRound(),referenceRound(1,{winner:'NO'})]),report=Eval.evaluateBacktest(await f.capture());
 assert.equal(report.forecasts.allIssued.denominator,4);assert.equal(report.forecasts.allIssued.directionalWins,3);
 assert.equal(report.forecasts.fixedFirstAvailablePerCycle.denominator,2);assert.equal(report.forecasts.fixedFirstAvailablePerCycle.directionalWins,1);
 assert.equal(report.forecasts.allIssued.modelSideDenominator,0);assert.equal(report.forecasts.rows[2].tradingFreshAtPublication,false);
 assert.equal(report.economics.referenceProfitableCycles,2);assert.equal(report.forecasts.rows.at(-1).directionalWin,false);
 assert.equal(report.economics.cycles[1].settlementOutcome,'loss');
});
test('a recent dataset beginning midway through a cycle cannot claim its first captured forecast was the first issued',async t=>{
 const f=fixture(t,[forecast(0,1000)],[referenceRound()]),captured=[forecast(0,7*60000),forecast(0,8*60000)];
 fs.writeFileSync(path.join(f.runtime,'records.isolwbox.part-0001.jsonl'),captured.map(r=>JSON.stringify(r)+'\n').join(''));
 const data=await f.capture({segments:1}),report=Eval.evaluateBacktest(data),fixed=report.forecasts.fixedFirstAvailablePerCycle;
 assert.ok(data.partialReasons.includes('older_segments_not_selected'));assert.equal(report.forecasts.allIssued.denominator,2);
 assert.equal(fixed.denominator,1);assert.match(fixed.selectionRule,/within selected dataset/);assert.match(fixed.selectionRule,/earlier receipts may be omitted/);
 assert.equal(fixed.firstInCompleteCycleVerified,false);assert.equal(report.forecasts.rows[0].inputAsOf,iso(T+7*60000));
 assert.equal(Eval.createReviewPacket(data,report).forecastMetrics.fixedFirstAvailablePerCycle.firstInCompleteCycleVerified,false);
});
for(const side of ['YES','NO'])test(side+' entry marketability compares the original limit with its own available ask without claiming execution',async t=>{
 for(const [ask,expected]of [[41,'marketable'],[42,'marketable'],[43,'resting'],[null,'unknown']]){
  const o=observation(),pair=o.pairs.find(p=>p.side===side);pair.bid=40;pair.ask=ask;
  const r=referenceRound(0,{entry:42,unfilled:true,exit:null});r.entry.side=side;
  const record={type:'observation',at:iso(T+1000),evidenceReceivedAt:iso(T+1000),observation:o};
  const f=fixture(t,[record],[r]),report=Eval.evaluateBacktest(await f.capture()),entry=report.entries.rows[0];
  assert.equal(entry.originalLimitCents,42);assert.equal(Object.hasOwn(entry,'passiveLimitCents'),false);
  assert.equal(entry.marketabilityAtDecision,expected);assert.equal(entry.decisionAskCents,ask);
  assert.match(entry.marketabilityBasis,/not proof of an order resting or executing/);assert.equal(entry.referenceFill,null);assert.equal(entry.actualExecutionVerified,false);
 }
});
for(const side of ['YES','NO'])test(side+' ambiguous and stale or late ask evidence leaves original marketability unknown',async t=>{
 for(const reason of ['ambiguous','stale']){
  const o=observation(),pair=o.pairs.find(p=>p.side===side);pair.bid=40;pair.ask=41;
  const record={type:'observation',at:iso(T+1000),evidenceReceivedAt:iso(T+1000),observation:o},records=[record];
  if(reason==='ambiguous'){const conflicting=structuredClone(record);conflicting.observation.pairs.find(p=>p.side===side).ask=43;records.push(conflicting);}
  else record.at=record.evidenceReceivedAt=iso(T+7000);
  const r=referenceRound(0,{entry:42,unfilled:true,exit:null});r.entry.side=side;
  const f=fixture(t,records,[r]),entry=Eval.evaluateBacktest(await f.capture()).entries.rows[0];
  assert.equal(entry.marketabilityAtDecision,'unknown');assert.equal(entry.decisionAskCents,null);
  assert.equal(entry.actualExecutionVerified,false);assert.equal(entry.referenceFill,null);
 }
});
test('missing receipts, postcutoff forecasts and mismatched official labels remain unscored',async t=>{
 const missing=forecast(),late=forecast(0,2000),wrong=referenceRound();delete missing.evidenceReceivedAt;
 late.at=late.evidenceReceivedAt=iso(T+Q+1);wrong.settlement.identityFingerprint=hash('wrong');
 const f=fixture(t,[missing,late],[wrong]),r=Eval.evaluateBacktest(await f.capture());
 assert.equal(r.forecasts.scored,0);assert.equal(r.forecasts.rejected.missingOriginalReceipt,1);assert.equal(r.forecasts.rejected.latePublication,1);
 assert.equal(r.economics.allInNetCents,null);
});
test('reference profits and reported Jev expense are separate and counted once per observed calendar cycle',async t=>{
 const f=fixture(t,[forecast(0,1000),forecast(0,2000),forecast(0,3000),forecast(1,1000)],
  [referenceRound(),referenceRound(1,{entry:null,exit:null})]);const r=Eval.evaluateBacktest(await f.capture());
 assert.equal(r.economics.calendarCycles,2);assert.equal(r.economics.knownTradingSubtotalCents,16);
 assert.equal(r.economics.reportedJevCalls,4);assert.equal(r.economics.reportedJevSubtotalCents,4);
 assert.equal(r.economics.conditionalAllInAfterReportedJevSubtotalCents,12);assert.equal(r.economics.cycles[1].allInAfterReportedJevCents,-1);
 assert.equal(r.economics.allInNetCents,null);assert.equal(r.economics.actualProfitVerified,false);
});
test('gaps preserve unknown calendar net and 128-cycle limits expose selected versus dataset call counts',async t=>{
 const f=fixture(t,[forecast(0),forecast(150)],[referenceRound(150)]),d=await f.capture({asOf:iso(T+152*Q)}),r=Eval.evaluateBacktest(d);
 assert.equal(r.economics.calendarCycles,128);assert.equal(r.economics.observedCalendarSpanCycles,151);assert.equal(r.economics.excludedOlderCalendarCycles,23);
 assert.equal(r.economics.datasetReportedJevCalls,2);assert.equal(r.economics.reportedJevCalls,1);assert.equal(r.economics.tradingNetCents,null);
 assert.equal(r.economics.knownTradingSubtotalCents,16);
});
test('passive targets stay unknown without ex-ante conditional fill and win evidence and cannot use later lows',async t=>{
 const o=observation(0,T+5000);o.pairs[0].bid=1;o.pairs[0].ask=2;
 const f=fixture(t,[forecast(),{type:'observation',at:iso(T+5000),evidenceReceivedAt:iso(T+5000),observation:o}],[referenceRound()]);
 const r=Eval.evaluateBacktest(await f.capture());assert.equal(r.targets.status,'unknown');
 for(const field of ['yellowMinimumCents','greenRecommendedCents','redMaximumCents'])assert.equal(r.targets[field],null);
 assert.match(r.targets.semantics.yellow,/never current bid\/ask or a later minimum/);assert.match(r.targets.semantics.red,/declared required EV margin/);
 assert.match(r.targets.semantics.opportunityValueFormula,/one separately allocated cycle expense/);
 assert.equal(r.entries.rows[0].decisionQuoteEvidence,'unavailable_or_ambiguous');
});
test('review packets accept only module-created frozen reports and never export arbitrary report fields',async t=>{
 assert.throws(()=>Eval.TARGET_SEMANTICS.requiredEvidence.push('NEVER_EXPORT'),TypeError);
 const f=fixture(t,[forecast()],[referenceRound()]),d=await f.capture(),r=Eval.evaluateBacktest(d),packet=Eval.createReviewPacket(d,r);
 assert.equal(packet.executionEnabled,false);assert.equal(packet.modelCalls,0);assert.equal(packet.recordedForecastExamples.length,1);
 const fake=structuredClone(r);fake.targets.privateCanary='NEVER_EXPORT';fake.forecasts.rows[0].privateCanary='NEVER_EXPORT';
 assert.throws(()=>Eval.createReviewPacket(d,fake),/untrusted_report/);assert.doesNotMatch(JSON.stringify(packet),/NEVER_EXPORT/);
 assert.throws(()=>r.targets.semantics.requiredEvidence.push('NEVER_EXPORT'),TypeError);assert.doesNotMatch(JSON.stringify(Eval.createReviewPacket(d)),/NEVER_EXPORT/);
});
test('CLI once capture and offline replay write isolated public outputs and refuse collisions',async t=>{
 const f=fixture(t,[forecast()],[referenceRound()]),out=path.join(f.parent,'capture');
 const result=await CLI.run(CLI.parseArgs(['--once','--runtime',f.runtime,'--out',out,'--as-of',iso(T+3*Q)]));
 assert.equal(result.snapshots.length,1);assert.equal(result.networkCalls,0);assert.equal(result.modelCalls,0);
 const output=Data.loadDataset(path.join(out,'dataset.json'));assert.equal(output.records.length,1);
 const replay=path.join(f.parent,'replay');await CLI.run(CLI.parseArgs(['--once','--dataset',path.join(out,'dataset.json'),'--out',replay]));
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out,'report.json'))),JSON.parse(fs.readFileSync(path.join(replay,'report.json'))));
 await assert.rejects(CLI.run(CLI.parseArgs(['--once','--runtime',f.runtime,'--out',out])),/output_already_exists/);
 await assert.rejects(CLI.run(CLI.parseArgs(['--once','--runtime',f.runtime,'--out',path.join(f.runtime,'nested')])),/output_inside_source/);
});
test('finite watch ends without a schedule or network and malformed modes are refused',async t=>{
 const f=fixture(t,[forecast()]);let now=T+3*Q;const out=path.join(f.parent,'watch');
 const result=await CLI.run(CLI.parseArgs(['--watch-seconds','3','--every-seconds','1','--runtime',f.runtime,'--out',out]),{now:()=>now,wait:async ms=>{now+=ms;}});
 assert.equal(result.snapshots.length,3);assert.equal(result.mode,'finite_passive_watch');assert.ok(fs.existsSync(path.join(out,'snapshot-0003','review-packet.json')));
 for(const args of [[],['--once','--watch-seconds','2'],['--once','--runtime',f.runtime,'--out',out,'--unknown','x'],
  ['--watch-seconds','3600','--every-seconds','1','--runtime',f.runtime,'--out',out]])assert.throws(()=>CLI.parseArgs(args),/invalid_arguments/);
 assert.equal(CLI.parseArgs(['--watch-seconds','3600','--every-seconds','60','--runtime',f.runtime,'--out',out]).watchSeconds,3600);
});
