'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {sanitizeCollectorDiagnostics,sanitizeSpot}=require('../extension/public-records.js');
const T=Date.parse('2026-11-15T22:01:00Z'),iso=t=>new Date(t).toISOString();

test('collector diagnostics preserve bounded recovery facts and discard unrelated text and URL queries',()=>{
  const clean=sanitizeCollectorDiagnostics({at:iso(T),phase:'hub',plannedAction:'FIND_CURRENT',attemptedAction:'FIND_CURRENT',
    sourceUrl:'https://robinhood.com/prediction-markets?private=excluded',windowStart:iso(T-60000),windowEnd:iso(T+840000),
    publicFeedStatus:'unavailable',publicFeedReason:'dom_quote_not_corroborated',discoveryCandidateCount:2,
    account:'excluded',rawDOM:'excluded'});
  assert.equal(clean.sourceUrl,'https://robinhood.com/prediction-markets');
  assert.equal(clean.windowStart,iso(T-60000));assert.equal(clean.attemptedAction,'FIND_CURRENT');
  assert.equal(clean.publicFeedReason,'dom_quote_not_corroborated');assert.equal(clean.discoveryCandidateCount,2);
  assert.doesNotMatch(JSON.stringify(clean),/excluded|private|rawDOM|account/);
  const bad=sanitizeCollectorDiagnostics({...clean,sourceUrl:'https://other.example/events/x',publicFeedReason:'raw failure detail',windowEnd:'invalid',discoveryCandidateCount:1001});
  assert.equal(bad.sourceUrl,null);assert.equal(bad.publicFeedReason,null);assert.equal(bad.windowEnd,null);assert.equal(bad.discoveryCandidateCount,null);
});

test('market title diagnostics accept only fixed layout and failure codes',()=>{
  const base={at:iso(T),phase:'title_guard',plannedAction:'WAIT',attemptedAction:'NONE'};
  for(const titleCheck of ['heading','split_heading','tab_title','heading_missing','heading_conflict',
    'heading_ambiguous','about_unverified','book_unverified']){
    assert.equal(sanitizeCollectorDiagnostics({...base,titleCheck}).titleCheck,titleCheck);
  }
  for(const titleCheck of [null,'raw page title','constructor',['heading'],{body:'raw text'}]){
    assert.deepEqual(sanitizeCollectorDiagnostics({...base,titleCheck}),sanitizeCollectorDiagnostics(base));
  }
  const conflict={...base,titleCheck:'heading_conflict'};
  assert.equal(sanitizeCollectorDiagnostics({...conflict,headingReason:'card_multiple'}).headingReason,'card_multiple');
  for(const headingReason of [null,'arbitrary heading','constructor',['label'],{raw:'private'},false]){
    assert.deepEqual(sanitizeCollectorDiagnostics({...conflict,headingReason}),sanitizeCollectorDiagnostics(conflict));
  }
  const success={...base,phase:'event',titleCheck:'split_heading'};
  assert.deepEqual(sanitizeCollectorDiagnostics({...success,headingReason:'label'}),sanitizeCollectorDiagnostics(success));
});

test('public BTC evidence retains original source timestamps and rejects stale or mismatched bindings',()=>{
  const spot={price:'$60,000.00',observedAt:iso(T),lastReadAt:iso(T),lastSourceUpdateAt:iso(T-1000),sourceStatus:'fresh',
    sourceEvidence:{kind:'robinhood-public-btc',pairId:'3d961844-d360-45fc-989b-f6fca761d511',symbol:'BTCUSD',
      sourceUpdatedAt:iso(T-1000),receivedAt:iso(T-500),raw:'excluded'}};
  const clean=sanitizeSpot(spot);assert.equal(clean.sourceEvidence.sourceUpdatedAt,iso(T-1000));
  assert.doesNotMatch(JSON.stringify(clean),/excluded|raw/);
  assert.equal(sanitizeSpot({...spot,lastReadAt:iso(T+5000),observedAt:iso(T+5000)}),null);
  assert.equal(sanitizeSpot({...spot,sourceEvidence:{...spot.sourceEvidence,symbol:'ETHUSD'}}),null);
  assert.equal(sanitizeSpot({...spot,sourceEvidence:{...spot.sourceEvidence,receivedAt:iso(T+1)}}),null);
});
