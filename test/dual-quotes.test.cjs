'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const Market=require('../extension/market.js');
const Public=require('../extension/public-records.js');
const {createHistory}=require('../companion/market-context.cjs');
const {recommendation,forecastRequest}=require('../companion/forecast.cjs');
const {buildEstimate}=require('../extension/estimate.js');
const BASE=Date.parse('2026-11-14T23:34:00Z');
const title='BTC 15 min · 6:30–6:45 PM EST';
const about="Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
const terms=Market.parseAbout(about,title,null);
const iso=time=>new Date(time).toISOString();
const pair=(side,bid,ask,time)=>({side,threshold:'63,713.28',condition:'or above',bid,ask,
  ...(time===undefined?{}:{observedAt:iso(time),provenance:'visible-dom'})});
function observation(pairs=[pair('YES',40,45)],at=BASE,extra={}) {
  return Public.sanitizeObservation({sourceUrl:'https://robinhood.com/events/dual-fixture',title,terms,
    window:terms.window,observedAt:iso(at),pairs,spotContext:{price:'$63,800.00',observedAt:iso(at)},...extra});
}
function packet(o,now=BASE) {
  const h=createHistory();h.ingest({type:'observation',at:o.observedAt,evidenceReceivedAt:o.observedAt,observation:o});
  return h.packet(o,{price:'$63,800.00',observedAt:iso(now)},now,{});
}
const result={choice:'YES',probabilityYes:.64,strength:8};
const eligible={state:'none',hold:false};

test('B3 contract identity survives storage object ordering while input identity stays unchanged',()=>{
  const sort=value=>Array.isArray(value)?value.map(sort):value&&typeof value==='object'
    ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,sort(value[key])])):value;
  const original=observation(),stored=sort(original),again=Public.sanitizeObservation(stored);
  const legacy=o=>{const {displayThreshold,...terms}=o.terms;return JSON.stringify({roundKey:o.roundKey,sourceUrl:o.sourceUrl,threshold:o.threshold,terms});};
  const legacyInput=o=>{const {displayThreshold,...terms}=o.terms;return JSON.stringify({roundKey:o.roundKey,threshold:o.threshold,terms,
    pairs:o.pairs.map(p=>({side:p.side,threshold:p.threshold,condition:p.condition,bid:p.bid,ask:p.ask,thresholdProvenance:p.thresholdProvenance})),spotPrice:o.spotContext.price});};
  assert.equal(Public.contractFingerprint(original),legacy(stored));
  assert.equal(Public.contractFingerprint(again),legacy(stored));
  assert.equal(Public.contractFingerprint({...original,terms:{...original.terms,window:{end:original.terms.window.end,start:original.terms.window.start}}}),legacy(stored));
  for(const value of [original,stored,again])assert.equal(Public.marketFingerprint(value,value.spotContext),legacyInput(value));
  const record={type:'observation',at:original.observedAt,observation:original};
  assert.deepEqual(Public.sanitize(Public.sanitize(record)),Public.sanitize(record));
});

test('B3 contract identity retains material terms and ordered array values',()=>{
  const original=observation(),fingerprint=Public.contractFingerprint(original);
  for(const change of [o=>o.sourceUrl+='-other',o=>o.roundKey+='-other',o=>o.threshold='1',o=>o.terms.threshold='1',
    o=>o.terms.source+=' other',o=>o.terms.condition+=' strictly',o=>o.terms.averaging+=' other',o=>o.terms.cutoff+=' other',
    o=>o.terms.provenance='other',o=>o.terms.window.end=iso(BASE+900000),o=>o.terms.extra={facts:['a','b']}]){
    const value=structuredClone(original);change(value);assert.notEqual(Public.contractFingerprint(value),fingerprint);
  }
  const extra={...original,terms:{...original.terms,extra:{z:null,a:[{z:2,a:1},'last']}}},reordered=structuredClone(extra);
  reordered.terms.extra={a:[{a:1,z:2},'last'],z:null};assert.equal(Public.contractFingerprint(extra),Public.contractFingerprint(reordered));
  reordered.terms.extra.a.reverse();assert.notEqual(Public.contractFingerprint(extra),Public.contractFingerprint(reordered));
  assert.equal(Public.contractFingerprint({...original,terms:{...original.terms,displayThreshold:'display only'}}),fingerprint);
});

function feedObservation(at=BASE){
  const sourceUrl='https://robinhood.com/events/dual-fixture',instrumentId='22222222-2222-2222-2222-222222222222';
  const evidence={kind:'public-marketdata',eventId:'11111111-1111-1111-1111-111111111111',instrumentId,symbol:'KXBTC15M-SYNTHETIC',
    sourceUrl,roundKey:Market.roundKey(terms.window,terms.threshold,sourceUrl),sourceUpdatedAt:iso(at-1000),receivedAt:iso(at-500),
    validatedAt:iso(at),domCorroboratedSide:'YES'};
  return {sourceUrl,title,terms,window:terms.window,observedAt:iso(at),exchangeContractId:instrumentId,selectedSide:'YES',
    sourceHealth:{lastReadAt:iso(at),lastSourceUpdateAt:evidence.sourceUpdatedAt,sourceStatus:'fresh'},
    pairs:[{...pair('YES',40,45,at-1000),provenance:'page-public-feed',quoteEvidence:evidence},
      {...pair('NO',67,71,at-1000),provenance:'page-public-feed',quoteEvidence:evidence}]};
}

test('explicit feed quotes preserve independent actual values and whitelisted identity evidence through serialization',()=>{
  const input=feedObservation();input.pairs[0].quoteEvidence.rawPayload='drop';
  const clean=Public.sanitizeObservation(input);
  assert.equal(clean.pairs.length,2);assert.equal(clean.selectedSide,'YES');assert.equal(clean.exchangeContractId,input.exchangeContractId);
  assert.deepEqual(clean.pairs.map(value=>[value.bid,value.ask]),[[40,45],[67,71]]);
  assert.equal(clean.pairs[0].observedAt,iso(BASE-1000));assert.equal(clean.pairs[0].quoteEvidence.validatedAt,iso(BASE));
  assert.equal(clean.pairs[0].quoteEvidence.rawPayload,undefined);
  assert.deepEqual(Public.sanitize({type:'observation',at:clean.observedAt,observation:clean}).observation,clean);
});

test('feed provenance requires exact event, source time, instrument and bounded receipt evidence',()=>{
  for(const alter of [
    o=>{delete o.pairs[0].quoteEvidence;},o=>{o.pairs[0].quoteEvidence.sourceUrl='https://robinhood.com/events/another';},
    o=>{o.pairs[0].quoteEvidence.roundKey='another-round';},o=>{o.pairs[0].quoteEvidence.eventId='private arbitrary ID';},
    o=>{o.pairs[0].quoteEvidence.instrumentId='invalid';},o=>{o.pairs[0].quoteEvidence.symbol='UNRELATED';},
    o=>{o.pairs[0].quoteEvidence.sourceUpdatedAt=iso(BASE);},o=>{o.pairs[0].quoteEvidence.receivedAt=iso(BASE+1);},
    o=>{o.pairs[0].quoteEvidence.receivedAt=iso(BASE-5000);},o=>{o.pairs[0].quoteEvidence.validatedAt=iso(BASE+1);},
    o=>{o.exchangeContractId='33333333-3333-3333-3333-333333333333';},
  ]){
    const value=structuredClone(feedObservation());alter(value);const invalid=Public.sanitizeObservation(value);
    assert.equal(invalid.pairs.length,0);assert.equal(invalid.exchangeContractId,null);assert.ok(invalid.conflicts.length);
  }
});

test('cached actual feed quotes retain original per-side evidence when a later DOM side arrives',()=>{
  const prior=Public.sanitizeObservation(feedObservation());
  const next=observation([pair('YES',41,46,BASE+6000)],BASE+6000,{selectedSide:'YES'});
  const merged=Public.mergeObservations(prior,next),old=merged.pairs.find(value=>value.side==='NO');
  assert.equal(old.observedAt,iso(BASE-1000));assert.equal(old.quoteEvidence.validatedAt,iso(BASE));
  assert.equal(Public.quoteStatuses(merged,BASE+6000,5000).NO.status,'stale');
  assert.equal(merged.exchangeContractId,prior.exchangeContractId);
  assert.equal(Public.sanitizeObservation(merged).pairs.length,2);
});

test('both direct observed sides are usable without inventing a selected side or complementary price',()=>{
  const o=observation([pair('YES',40,45),pair('NO',67,71)]);
  const status=Public.snapshot(o,o.spotContext,false,'recording',BASE);
  assert.equal(o.selectedSide,null);assert.equal(status.selectedQuote,null);assert.equal(status.usable,true);
  assert.equal(status.quoteStatus.YES.ask,45);assert.equal(status.quoteStatus.NO.ask,71);
  assert.equal(status.quoteStatus.YES.status,'fresh');assert.equal(status.quoteStatus.NO.status,'fresh');
  const request=forecastRequest(packet(o));
  assert.equal(request.state.current.observation.pairs.length,2);
  assert.equal(request.state.current.quoteStatus.NO.ask,71);
  assert.match(request.questions.action.instructions,/derivedQuoteEstimates.*not observed or executable/);
});

test('alternating actual sides retain the opposite quote with immutable per-side time and current selection',()=>{
  const first=observation([pair('YES',40,45)],BASE);
  const second=Public.mergeObservations(first,observation([pair('NO',67,71)],BASE+5000));
  assert.equal(second.pairs.length,2);assert.equal(second.selectedSide,'NO');
  assert.equal(second.pairs.find(v=>v.side==='YES').observedAt,iso(BASE));
  assert.equal(second.pairs.find(v=>v.side==='NO').observedAt,iso(BASE+5000));
  const third=Public.mergeObservations(second,observation([pair('YES',41,46)],BASE+10000));
  assert.equal(third.pairs.find(v=>v.side==='NO').observedAt,iso(BASE+5000));
  assert.equal(third.pairs.find(v=>v.side==='YES').observedAt,iso(BASE+10000));
  assert.equal(Public.snapshot(third,third.spotContext,false,'recording',BASE+10000).selectedQuote.side,'YES');
});

test('stale opposite remains labeled for display but is not ranked or eligible for a BUY',()=>{
  const old=observation([pair('YES',40,45)],BASE-30000);
  const merged=Public.mergeObservations(old,observation([pair('NO',20,21)],BASE));
  const status=Public.snapshot(merged,merged.spotContext,false,'recording',BASE);
  assert.equal(status.usable,true);assert.equal(status.quoteStatus.YES.status,'stale');
  assert.equal(status.quoteStatus.YES.ageMs,30000);assert.equal(status.quoteStatus.YES.ask,45);
  assert.equal(status.selectedQuote.side,'NO');
  const input=packet(merged);
  assert.equal(recommendation(result,input,eligible).action,'WAIT');
  const no=recommendation({...result,choice:'NO'},input,eligible);
  assert.equal(no.action,'BUY NO');assert.match(no.comparison,/partial/);
  assert.equal(recommendation({...result,choice:'NO'},input,{state:'filled',hold:true}).action,'WAIT');
});

test('cached quotes clear on source, round, target or unverified current terms and preserve conflict markers',()=>{
  const prior=observation([pair('YES',40,45)]);
  for(const next of [observation([pair('NO',20,21)],BASE+1000,{sourceUrl:'https://robinhood.com/events/other'}),
    observation([pair('NO',20,21)],BASE+1000,{window:null}),
    observation([pair('NO',20,21)],BASE+1000,{terms:null}),
    observation([pair('NO',20,21)],BASE+1000,{terms:{...terms,threshold:'63,714.28'}})]) {
    assert.equal(Public.mergeObservations(prior,next).pairs.some(v=>v.side==='YES'),false);
  }
  const conflict=observation([pair('NO',20,21),pair('NO',22,23)],BASE+1000);
  assert.deepEqual(conflict.pairs,[]);assert.ok(conflict.conflicts.length);
  const logged=Public.sanitize({type:'observation',at:conflict.observedAt,observation:conflict}).observation;
  assert.deepEqual(logged.conflicts,conflict.conflicts);
  assert.deepEqual(Public.mergeObservations(prior,logged).pairs,[]);
});

test('fresh input pair expiry uses original side timestamps and never extends via cached or identical refresh',()=>{
  const o=Public.mergeObservations(observation([pair('YES',40,45)],BASE-20000),observation([pair('NO',67,71)],BASE));
  assert.equal(Public.inputExpiryMs(o,o.spotContext,BASE),BASE+10000);
  const fresh=Public.mergeObservations(o,observation([pair('NO',67,71)],BASE+5000));
  assert.equal(Public.inputExpiryMs(fresh,fresh.spotContext,BASE+5000),BASE+10000);
  const original={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',probabilityYes:.64,
    actionConfidence:.9,strength:8,reportedCost:0,inputAsOf:iso(BASE),inputHash:'a'.repeat(64),
    inputObservation:o,roundKey:o.roundKey,expiresAt:iso(BASE+30000),recommendation:{action:'WAIT'}};
  const clean=Public.sanitize({type:'forecast',at:iso(BASE),reference:'b'.repeat(64),forecast:original}).forecast;
  assert.equal(clean.expiresAt,iso(BASE+10000));
  assert.equal(clean.inputFingerprint,Public.marketFingerprint(o,o.spotContext));
  assert.equal(buildEstimate(clean).targets.YES.observedAskCents,45);
  const stale=Public.mergeObservations(observation([pair('YES',40,45)],BASE-30000),observation([pair('NO',67,71)],BASE));
  assert.equal(Public.inputExpiryMs(stale,stale.spotContext,BASE),BASE+30000);
});

test('public forecasts preserve only allowlisted original model actions independently of policy WAIT',()=>{
  const o=observation(),forecast={model:'typesafe/jev-1.14',probabilityYes:.64,actionConfidence:.9,strength:8,
    reportedCost:0,inputAsOf:iso(BASE),inputHash:'a'.repeat(64),inputObservation:o,roundKey:o.roundKey,recommendation:{action:'WAIT'}};
  for(const action of ['YES','NO','WAIT',undefined,null,'BUY YES','private text',{choice:'YES'}]){
    const clean=Public.sanitize({type:'forecast',at:iso(BASE),reference:'b'.repeat(64),forecast:{...forecast,modelAction:action}}).forecast;
    assert.equal(clean.recommendation.action,'WAIT');
    assert.equal(clean.modelAction,['YES','NO','WAIT'].includes(action)?action:undefined);
  }
});

test('central fingerprint ignores timestamp-only updates, sorts both sides, and preserves legacy single-pair encoding',()=>{
  const o=observation();
  const legacy={...o,pairs:o.pairs.map(({observedAt,provenance,...rest})=>rest)};
  const oldFingerprint=JSON.stringify({roundKey:legacy.roundKey,threshold:legacy.threshold,terms:legacy.terms,
    pairs:legacy.pairs,spotPrice:legacy.spotContext.price});
  assert.equal(Public.marketFingerprint(o,o.spotContext),oldFingerprint);
  const newer=observation([pair('YES',40,45)],BASE+5000);
  assert.equal(Public.marketFingerprint(newer,newer.spotContext),oldFingerprint);
  const both=observation([pair('YES',40,45),pair('NO',67,71)]);
  assert.equal(Public.marketFingerprint(both,both.spotContext),Public.marketFingerprint({...both,pairs:both.pairs.slice().reverse()},both.spotContext));
});

test('quote timestamp/provenance survives log resanitization and future/unknown provenance is rejected',()=>{
  const o=observation([pair('YES',40,45,BASE-1000),pair('NO',67,71,BASE)]);
  const clean=Public.sanitize({type:'observation',at:o.observedAt,observation:o}).observation;
  assert.deepEqual(clean,o);
  for(const bad of [{...pair('YES',40,45),observedAt:iso(BASE+1)},
    {...pair('YES',40,45),provenance:'100-minus-opposite'}]) {
    const invalid=observation([bad]);assert.equal(invalid.pairs.length,0);assert.ok(invalid.conflicts.length);
  }
});

test('actual content collector pairs both visible sections and records immutable DOM provenance',async()=>{
  class Element {
    constructor(tag,value='',children=[]){this.tagName=tag.toUpperCase();this.value=value;this.children=children;for(const c of children)c.parentElement=this;}
    get innerText(){return this.value||this.children.map(c=>c.innerText).join(' ');}get textContent(){return this.innerText;}
    getClientRects(){return [1];}contains(n){return n===this||this.children.some(c=>c.contains(n));}
    closest(tag){for(let n=this;n;n=n.parentElement)if(n.tagName.toLowerCase()===tag)return n;return null;}
  }
  const h1=new Element('h1',title),h2=new Element('h2','About');
  const side=(label,bid,ask)=>new Element('section','',[new Element('div',label),new Element('div',`Bid ${bid}¢ · Ask ${ask}¢`)]);
  const body=new Element('body','',[h1,side('Yes · $63,713.28 or above',40,45),side('No · $63,713.28 or above',67,71),new Element('section','',[h2,new Element('p',about)])]);
  const nodes=[];function walk(n){for(const c of n.children){nodes.push(c);walk(c);}}walk(body);
  const messages=[];class ClockDate extends Date{constructor(...a){super(...(a.length?a:[BASE]));}static now(){return BASE;}}
  const context={Market,URL,Date:ClockDate,location:{origin:'https://robinhood.com',pathname:'/events/dual-fixture',href:'https://robinhood.com/events/dual-fixture'},
    chrome:{runtime:{sendMessage:async message=>{messages.push(message);return {};}}},
    document:{querySelector:s=>s==='h1'?h1:null,querySelectorAll:s=>s==='body *'?nodes:s==='h2'?[h2]:[]}};
  const source=fs.readFileSync(require.resolve('../extension/content.js'),'utf8').split('\nlet busy = false;')[0];
  vm.runInNewContext(source+'\nglobalThis.inspectActual=inspect;',context);const info=await context.inspectActual();
  const o=info.observation;
  assert.equal(messages.some(m=>m.type==='observation'),false,'inspection must not publish before the activation check');
  assert.equal(o.pairs.length,2);assert.equal(o.selectedSide,null);
  assert.equal(o.pairs[0].observedAt,iso(BASE));assert.equal(o.pairs[1].provenance,'visible-dom');
  assert.deepEqual(Array.from(o.pairs,v=>v.ask),[45,71]);
  assert.equal(info.diagnostics.observedSideCount,2);assert.equal(info.diagnostics.pairedQuoteCount,2);
  h1.value='An unrelated page';await context.inspectActual();
  const diagnostic=messages.find(m=>m.type==='collectorDiagnostics');
  assert.equal(diagnostic.phase,'title_guard');assert.equal(diagnostic.titleRecognized,false);
  assert.equal(diagnostic.plannedAction,'NONE');assert.equal(diagnostic.attemptedAction,'NONE');
  assert.equal(diagnostic.recoveryAttemptCount,0);
  assert.doesNotMatch(JSON.stringify(diagnostic),/An unrelated page|63,713|BTC 15|Bid|Ask|condition/);
});
