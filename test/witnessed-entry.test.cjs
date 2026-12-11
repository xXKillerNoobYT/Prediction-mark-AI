'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Policy=require('../extension/auto-policy.js');
const LiveSync=require('../extension/live-sync.js');
const at=Date.parse('2026-11-14T23:34:00Z'),iso=t=>new Date(t).toISOString();
function fixture() {
  const roundKey='test-period-1',instrumentId='22222222-2222-4222-8222-222222222222',sourceUrl='https://robinhood.com/events/fixture';
  const evidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',sourceUrl,roundKey,instrumentId,symbol:'KXBTC15M-SYNTHETIC',
    sourceUpdatedAt:iso(at-100),receivedAt:iso(at-75),validatedAt:iso(at),identityVerifiedAt:iso(at-50),metadataReceivedAt:iso(at-40),
    bidVenueTimestamp:iso(at-120),askVenueTimestamp:iso(at-130),quoteState:'inactive',eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'};
  const witness={side:'YES',bid:46.3,ask:47.1,observedAt:iso(at-20),roundKey,instrumentId};
  return {sourceUrl,roundKey,exchangeContractId:instrumentId,window:{start:iso(at-240000),end:iso(at+660000)},pairs:[
    {side:'YES',bid:46.3,ask:47.1,observedAt:evidence.sourceUpdatedAt,provenance:'companion-public-book',quoteEvidence:{...evidence,nativeTicketQuote:witness}},
    {side:'NO',bid:52.9,ask:53.7,observedAt:evidence.sourceUpdatedAt,provenance:'companion-public-book',quoteEvidence:{...evidence}}]};
}
test('a witnessed selected bid/ask can qualify that side; opposite requires a complete two-way same-epoch observed book',()=>{
  const o=fixture();
  assert.equal(Policy.initialBuyQuoteProof(o,'YES',at)?.ask,47.1);
  assert.equal(Policy.initialBuyQuoteProof(o,'NO',at)?.ask,53.7);
  for(const mutate of [
    row=>row.ask=null,row=>row.bid=52.8999,row=>row.ask=53.7001,row=>row.quoteEvidence.sourceUpdatedAt=iso(at-99),
    row=>row.quoteEvidence.instrumentId='wrong',row=>row.quoteEvidence.askVenueTimestamp=null,
    row=>row.quoteEvidence.bidVenueTimestamp=iso(at-5000),row=>row.quoteEvidence.askVenueTimestamp=iso(at+1),
  ]){const f=fixture();mutate(f.pairs[1]);assert.equal(Policy.initialBuyQuoteProof(f,'NO',at),null);}
  for(const mutate of [
    row=>delete row.quoteEvidence.nativeTicketQuote,row=>row.quoteEvidence.nativeTicketQuote.instrumentId='wrong',
    row=>row.quoteEvidence.nativeTicketQuote.bid=46.29,row=>row.quoteEvidence.nativeTicketQuote.roundKey='another',
    row=>row.quoteEvidence.nativeTicketQuote.observedAt=iso(at-5000),row=>row.quoteEvidence.contractTradability='unknown',
    row=>row.quoteEvidence.eventState='unknown',
  ]){const f=fixture();mutate(f.pairs[0]);for(const side of ['YES','NO'])assert.equal(Policy.initialBuyQuoteProof(f,side,at),null);}
  assert.equal(Policy.initialBuyQuoteProof(o,'NO',at+5000),null);
});
test('a witnessed entry cannot arm form synchronization or update draft fields',()=>{
  let writes=0;
  const engine=LiveSync.create({read:()=>({}),write:()=>{writes++;},now:()=>at});
  engine.setEnabled(true);
  for(const only of [{initialBuyQuoteProof:Policy.initialBuyQuoteProof(fixture(),'YES',at)},{reviewOnlyId:'synthetic-owned'}]){
    assert.equal(engine.arm({eligible:true,...only},at+1000).reason,'native_entry_quote_unverified');
    engine.update({eligible:true,...only},at+1000);
    assert.equal(writes,0);
  }
});
