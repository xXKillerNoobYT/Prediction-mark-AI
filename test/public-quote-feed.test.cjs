'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const Feed=require('../extension/public-quote-feed.js'),{install}=require('../extension/public-quote-bridge.js');
const Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=value=>new Date(value).toISOString();
const EVENT='11111111-1111-4111-8111-111111111111',CONTRACT='22222222-2222-4222-8222-222222222222';
const SYMBOL='KXBTC15M-26NOV141845-45',SLUG='btc-synthetic-'+EVENT;
const EVENT_URL='https://api.robinhood.com/prediction-markets/v1/events/'+EVENT;
const HYDRATED_EVENT_URL=EVENT_URL+'?hydrateContractGroups=true&experiments=EXPERIMENT_NUMERIC_CONTRACT_REORDERING'
  +'&experiments=EXPERIMENT_TENNIS_GDP&experiments=EXPERIMENT_BASEBALL_POST_MVP&experiments=EXPERIMENT_CRICKET_GDP&experiments=EXPERIMENT_CONTRACT_GROUP_PANELS';
const QUOTE_URL='https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+CONTRACT;
const TITLE='BTC 15 min · 6:30–6:45 PM EST';
const ABOUT="Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
const clone=value=>JSON.parse(JSON.stringify(value));
function metadata(){return {event:{id:EVENT,name:TITLE,urlSlugs:[SLUG],longDescription:ABOUT,eventContracts:{'0':{
  id:CONTRACT,eventId:EVENT,symbol:SYMBOL,displayShortName:'$100.00 or above',floorStrikeValue:'100.00',openDate:'2026-11-14T23:30:00Z',
  expirationDate:'2026-11-21T23:45:00Z',expectedExpirationTime:'2026-11-14T23:50:00Z'}}}};}
function quotes(){return {status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:CONTRACT,symbol:SYMBOL,state:'active',
  yes_bid_price:'0.42',yes_ask_price:'0.43',no_bid_price:'0.55',no_ask_price:'0.60',updated_at:iso(T-100),
  bid_venue_timestamp:iso(T-120),ask_venue_timestamp:iso(T-110)}}]};}
function observation(){const terms=Market.parseAbout(ABOUT,TITLE,null);return Public.sanitizeObservation({
  sourceUrl:'https://robinhood.com/events/'+SLUG,title:TITLE,terms,window:terms.window,observedAt:iso(T),
  pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:42,ask:43,observedAt:iso(T),provenance:'visible-dom'}]});}
const records=(url,body,at=T)=>Feed.sanitizeResponse(Feed.classifyRequest(url),body,iso(at));
function cached(meta=metadata(),book=quotes()){
  let now=T;const cache=Feed.createCache({now:()=>now,market:Market});
  for(const r of [...records(EVENT_URL,meta),...records(QUOTE_URL,book)])cache.ingest(r);
  return {cache,setNow:value=>{now=value;}};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function browser(){
  const listeners=new Set(),messages=[],calls=[];
  class XHR{
    constructor(){this.listeners=[];this.status=200;this.responseType='';}
    open(...args){this.args=args;this.responseURL=args[1];calls.push(['open',...args]);return 'open-result';}
    send(...args){calls.push(['send',...args]);return 'send-result';}
    addEventListener(name,fn){if(name==='loadend')this.listeners.push(fn);}
    finish(body){this.responseText=JSON.stringify(body);for(const fn of this.listeners.splice(0))fn();}
  }
  const win={XMLHttpRequest:XHR,addEventListener(name,fn){if(name==='message')listeners.add(fn);},removeEventListener(_name,fn){listeners.delete(fn);},
    postMessage(data,origin){messages.push(data);for(const fn of [...listeners])fn({source:win,origin,data});},
    fetch(...args){calls.push(['fetch',...args]);return win.nextResponse;}};
  return {win,calls,messages,emit(event){for(const fn of [...listeners])fn(event);}};
}
function response(url,body,status=200){return {url,status,clone(){return {body:null,async text(){return JSON.stringify(body);}};}};}

test('exact public GET endpoints are the only response candidates',()=>{
  assert.equal(Feed.classifyRequest(EVENT_URL).kind,'event');assert.equal(Feed.classifyRequest(QUOTE_URL).kind,'quotes');
  for(const url of [QUOTE_URL+'&account=private',QUOTE_URL.replace('https:','http:'),QUOTE_URL.replace('api.robinhood.com','example.invalid'),
    QUOTE_URL.replace('/quotes/','/orders/'),QUOTE_URL+'#x',QUOTE_URL.replace('ids=','other='),EVENT_URL+'?extra=1',
    'https://api.robinhood.com/accounts/',QUOTE_URL.replace('api.robinhood.com','user@api.robinhood.com')])assert.equal(Feed.classifyRequest(url),null,url);
  assert.equal(Feed.classifyRequest(QUOTE_URL,'POST'),null);
});

test('event metadata accepts only bounded hydration and unique experiment query parameters',()=>{
  const request=Feed.classifyRequest(HYDRATED_EVENT_URL);
  assert.deepEqual(request,{kind:'event',url:HYDRATED_EVENT_URL,eventId:EVENT});
  assert.equal(records(HYDRATED_EVENT_URL,metadata())[0].value.id,EVENT);
  for(const suffix of ['?hydrateContractGroups=false','?experiments=EXPERIMENT_A','?hydrateContractGroups=true',
    '?'+Array.from({length:8},(_,i)=>'experiments=EXPERIMENT_'+i).join('&')]){
    assert.equal(Feed.classifyRequest(EVENT_URL+suffix)?.kind,'event',suffix);
  }
  for(const suffix of ['?account=synthetic','?hydrateContractGroups=true&account=synthetic',
    '?hydrateContractGroups=true&hydrateContractGroups=false','?hydrateContractGroups=true&hydrateContractGroups=true',
    '?hydrateContractGroups=1','?hydrateContractGroups=True','?hydrateContractGroups=',
    '?experiments=EXPERIMENT_A&experiments=EXPERIMENT_A','?experiments=EXPERIMENT_',
    '?experiments=EXPERIMENT_lower','?experiments=EXPERIMENT_A-B','?experiments=',
    '?experiments=EXPERIMENT_'+ 'A'.repeat(81),
    '?'+Array.from({length:9},(_,i)=>'experiments=EXPERIMENT_'+i).join('&')]){
    assert.equal(Feed.classifyRequest(EVENT_URL+suffix),null,suffix);
  }
  for(const url of [HYDRATED_EVENT_URL.replace('/events/','/orders/'),
    HYDRATED_EVENT_URL.replace('/prediction-markets/v1/events/','/accounts/'),
    HYDRATED_EVENT_URL.replace(EVENT,'not-a-uuid'),HYDRATED_EVENT_URL.replace('https:','http:')]){
    assert.equal(Feed.classifyRequest(url),null,url);
  }
  assert.equal(Feed.classifyRequest(HYDRATED_EVENT_URL,'POST'),null);
});

test('BTC event slug routes require exact response membership and consistent UUID contract identity',()=>{
  const slugs=['btc-up-or-down-15-minutes-nov-13-2026-11111111','btc-15-min-10000-target-nov-14-2026'];
  for(const slug of slugs){
    const url=HYDRATED_EVENT_URL.replace(EVENT,slug),meta=metadata();meta.event.urlSlugs=slugs;
    assert.deepEqual(Feed.classifyRequest(url),{kind:'event',url,eventSlug:slug});
    assert.equal(records(url,meta)[0]?.value.id,EVENT);
    for(const mutate of [m=>m.event.urlSlugs=[],m=>m.event.urlSlugs=['btc-other-round'],
      m=>m.event.urlSlugs=[slug.toUpperCase()],m=>m.event.id='not-a-uuid',m=>m.event.id=CONTRACT,
      m=>m.event.eventContracts[0].eventId=CONTRACT,m=>m.event.name='ETH 15 min · 6:30–6:45 PM EST']){
      const invalid=clone(meta);mutate(invalid);assert.deepEqual(records(url,invalid),[]);
    }
    assert.equal(Feed.classifyRequest(url,'POST'),null);
    assert.equal(Feed.classifyRequest(url+'&account=synthetic'),null);
  }
  for(const route of ['contracts','not-a-uuid','eth-synthetic','btc-','btc-'+ 'x'.repeat(197),
    'btc-synthetic/private','btc-synthetic%2Fprivate','%62tc-synthetic','btc-synthetic.json']){
    assert.equal(Feed.classifyRequest(EVENT_URL.replace(EVENT,route)),null,route);
  }
});

test('slug metadata still requires exact DOM dates, target, window and instrument before quotes become usable',()=>{
  const slug='btc-up-or-down-15-minutes-nov-13-2026-11111111',url=EVENT_URL.replace(EVENT,slug);
  const meta=metadata();meta.event.urlSlugs=[slug];
  const o=observation();o.sourceUrl='https://robinhood.com/events/'+slug;o.roundKey=Market.roundKey(o.window,o.terms.threshold,o.sourceUrl);
  const read=m=>{const cache=Feed.createCache({now:()=>T,market:Market});
    for(const record of [...records(url,m),...records(QUOTE_URL,quotes())])cache.ingest(record);
    return cache.read(o,T);};
  const value=read(meta);assert.equal(value.status,'verified');assert.equal(value.pairs.length,2);
  assert.equal(value.evidence.eventId,EVENT);assert.equal(value.evidence.instrumentId,CONTRACT);
  assert.equal(value.evidence.sourceUpdatedAt,iso(T-100));assert.equal(value.evidence.domCorroboratedAt,iso(T));
  for(const mutate of [m=>m.event.longDescription=ABOUT.replaceAll('14, 2026','13, 2026'),
    m=>m.event.eventContracts[0].openDate=iso(T-900000),m=>m.event.eventContracts[0].floorStrikeValue='101.00',
    m=>m.event.eventContracts[0].id='33333333-3333-4333-8333-333333333333',
    m=>m.event.eventContracts[0].symbol='KXBTC15M-OTHER']){
    const invalid=clone(meta);mutate(invalid);assert.equal(read(invalid).status,'unavailable');
  }
});

test('slug fetch responses retain exact request URL binding before body access',async()=>{
  const slug='btc-15-min-10000-target-nov-14-2026',url=HYDRATED_EVENT_URL.replace(EVENT,slug),meta=metadata();meta.event.urlSlugs=[slug];
  const b=browser(),guard=install(b.win,Feed,{now:()=>T});
  b.win.nextResponse=Promise.resolve(response(url,meta));b.win.fetch(url);await flush();
  assert.equal(b.messages.filter(message=>message.type==='record').length,1);
  let reads=0;const mismatched={status:200,url:HYDRATED_EVENT_URL};
  Object.defineProperty(mismatched,'clone',{get(){reads++;throw Error('wrong response body read');}});
  b.win.nextResponse=Promise.resolve(mismatched);b.win.fetch(url);await flush();
  assert.equal(reads,0);assert.equal(b.messages.filter(message=>message.type==='record').length,1);guard.stop();
});

test('companion books bind to fresh About identity when ticket quotes are absent without changing passive evidence',()=>{
  const o=observation();o.pairs=[];o.sourceHealth={sourceStatus:'missing',lastReadAt:iso(T),lastSourceUpdateAt:null};
  const payload={status:'fresh',records:[...records(EVENT_URL,metadata()),...records(QUOTE_URL,quotes())]};
  assert.equal(cached().cache.read(o,T).reason,'dom_quote_not_corroborated');
  const feed=Feed.readNetwork(o,payload,T,Market);assert.equal(feed.status,'verified');assert.equal(feed.pairs.length,2);
  assert.equal(feed.evidence.identityVerifiedAt,iso(T));assert.equal(feed.evidence.sourceUpdatedAt,iso(T-100));
  assert.equal(feed.evidence.domCorroboratedAt,undefined);
  const candidate=Public.sanitizeObservation({...o,sourceHealth:feed.sourceHealth,exchangeContractId:feed.exchangeContractId,
    pairs:feed.pairs.map(pair=>({...pair,quoteEvidence:feed.evidence}))});
  assert.deepEqual(candidate.conflicts,[]);assert.equal(candidate.pairs.length,2);
  assert.deepEqual(candidate.pairs.map(pair=>[pair.side,pair.bid,pair.ask]),[['YES',42,43],['NO',55,60]]);
  assert.ok(candidate.pairs.every(pair=>pair.provenance==='companion-public-book'&&pair.observedAt===iso(T-100)));
});

test('network books reject stale or conflicting identity, missing prices and changed contract provenance',()=>{
  const make=()=>({o:observation(),payload:{status:'fresh',records:[...records(EVENT_URL,metadata()),...records(QUOTE_URL,quotes())]}});
  for(const mutate of [
    f=>f.o.observedAt=iso(T-5000),f=>f.o.observedAt=iso(T+1),f=>f.o.terms.source='other',f=>f.o.conflicts=['Quote threshold conflicts with About'],
    f=>f.o.sourceUrl='https://robinhood.com/events/btc-unrelated',f=>f.payload.records[0].receivedAt=iso(T-5000),
    f=>f.payload.records[0].receivedAt=iso(T+1),f=>f.payload.records[0].value.eventContracts[0].openDate=iso(T-900000),
    f=>f.payload.records[0].value.eventContracts[0].displayShortName='$100.00 or below',
    f=>f.payload.records[0].value.eventContracts[0].floorStrikeValue='101.00',
    f=>f.payload.records[1].value.instrumentId=EVENT,f=>f.payload.records[1].value.symbol='KXBTC15M-OTHER',
    f=>f.payload.records[1].value.state='expired',f=>delete f.payload.records[1].value.book.NO.ask,
    f=>f.payload.records[1].value.updatedAt=iso(T-5000),f=>f.payload.records[1].receivedAt=iso(T-5000),
    f=>f.payload.records[1].value.updatedAt=iso(T+1),f=>f.payload.records[1].receivedAt=iso(T+1)]){
    const f=make();mutate(f);assert.equal(Feed.readNetwork(f.o,f.payload,T,Market).status,'unavailable');
  }
  const f=make();assert.equal(Feed.readNetwork(f.o,f.payload,Date.parse(f.o.window.end),Market).status,'unavailable');
});

test('inactive quote flags remain visible observations only with current active and tradable metadata',()=>{
  const meta=metadata(),book=quotes(),o=observation();o.pairs=[];
  meta.event.state='ARSENAL_EVENT_STATE_ACTIVE';meta.event.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_TRADABLE';
  book.data[0].data.state='inactive';
  const payload={status:'fresh',records:[...records(EVENT_URL,meta),...records(QUOTE_URL,book)]};
  const feed=Feed.readNetwork(o,payload,T,Market);assert.equal(feed.status,'verified');
  assert.equal(feed.evidence.quoteState,'inactive');assert.equal(feed.evidence.eventState,'ARSENAL_EVENT_STATE_ACTIVE');
  assert.equal(feed.evidence.contractTradability,'EVENT_CONTRACT_TRADABILITY_TRADABLE');
  const spot={price:'$101.00',observedAt:iso(T),sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T-100)};
  const candidate=Public.sanitizeObservation({...o,sourceHealth:feed.sourceHealth,
    acquisition:{generation:'state-fixture',cycleId:1,capturedAt:iso(T),eventReadAt:iso(T),spotReadAt:iso(T),status:'paired'},
    pairs:feed.pairs.map(pair=>({...pair,quoteEvidence:feed.evidence}))});
  assert.equal(Public.snapshot(candidate,spot,false,'ok',T).liveUsable,true);
  assert.deepEqual(candidate.pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',42,43],['NO',55,60]]);
  assert.ok(candidate.pairs.every(p=>p.observedAt===iso(T-100)&&p.quoteEvidence.quoteState==='inactive'));
  assert.equal(cached(meta,book).cache.read(observation(),T).reason,'quote_identity_or_state','passive path does not gain an inactive exception');
  for(const mutate of [m=>delete m.event.state,m=>m.event.state='ARSENAL_EVENT_STATE_INACTIVE',m=>m.event.state='unexpected',
    m=>delete m.event.eventContracts[0].tradability,m=>m.event.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE']){
    const altered=clone(meta);mutate(altered);
    assert.equal(Feed.readNetwork(o,{status:'fresh',records:[...records(EVENT_URL,altered),...records(QUOTE_URL,book)]},T,Market).status,'unavailable');
  }
  for(const mutate of [p=>p.records[0].receivedAt=iso(T-5000),p=>p.records[1].value.updatedAt=iso(T-5000),
    p=>p.records[1].value.updatedAt=iso(T+1),p=>p.records[1].value.instrumentId=EVENT,p=>delete p.records[1].value.book.NO.ask]){
    const altered=clone(payload);mutate(altered);assert.equal(Feed.readNetwork(o,altered,T,Market).status,'unavailable');
  }
  for(const mutate of [e=>delete e.eventState,e=>delete e.contractTradability,e=>e.eventState='ARSENAL_EVENT_STATE_INACTIVE',
    e=>e.contractTradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE',e=>e.quoteState='settled',e=>e.kind='public-marketdata']){
    const evidence=clone(feed.evidence);mutate(evidence);
    assert.equal(Public.sanitizeObservation({...o,pairs:feed.pairs.map(pair=>({...pair,quoteEvidence:evidence}))}).pairs.length,0);
  }
});

test('explicit inactive event or untradable contract metadata rejects an active quote',()=>{
  for(const mutate of [m=>m.event.state='ARSENAL_EVENT_STATE_INACTIVE',m=>m.event.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE']){
    const meta=metadata();mutate(meta);
    assert.equal(Feed.readNetwork(observation(),{status:'fresh',records:[...records(EVENT_URL,meta),...records(QUOTE_URL,quotes())]},T,Market).reason,'quote_identity_or_state');
    assert.equal(cached(meta).cache.read(observation(),T).reason,'quote_identity_or_state');
  }
});

test('network proof survives sanitization only with its own fresh identity and metadata timestamps',()=>{
  const o=observation(),payload={status:'fresh',records:[...records(EVENT_URL,metadata()),...records(QUOTE_URL,quotes())]};
  const feed=Feed.readNetwork(o,payload,T,Market);
  for(const mutate of [e=>delete e.identityVerifiedAt,e=>delete e.metadataReceivedAt,e=>e.identityVerifiedAt=iso(T-5000),
    e=>e.metadataReceivedAt=iso(T-5000),e=>e.identityVerifiedAt=iso(T+1),e=>e.metadataReceivedAt=iso(T+1),
    e=>e.kind='public-marketdata',e=>e.instrumentId=EVENT,e=>e.receivedAt=iso(T-101)]){
    const evidence=clone(feed.evidence);mutate(evidence);
    const invalid=Public.sanitizeObservation({...o,exchangeContractId:feed.exchangeContractId,
      pairs:feed.pairs.map(pair=>({...pair,quoteEvidence:evidence}))});
    assert.equal(invalid.pairs.length,0);assert.ok(invalid.conflicts.includes('Quote timestamp or provenance not verified'));
  }
});

test('hydrated metadata capture preserves exact response URL binding and ignores unknown queries before body access',async()=>{
  const b=browser(),guard=install(b.win,Feed,{now:()=>T});
  b.win.nextResponse=Promise.resolve(response(HYDRATED_EVENT_URL,metadata()));
  b.win.fetch(HYDRATED_EVENT_URL);await flush();
  assert.equal(b.messages.filter(message=>message.type==='record').length,1);
  const xhr=new b.win.XMLHttpRequest();xhr.open('GET',HYDRATED_EVENT_URL);xhr.send();xhr.finish(metadata());
  assert.equal(b.messages.filter(message=>message.type==='record').length,2);
  let unapprovedReads=0;const forbidden=()=>{unapprovedReads++;throw Error('unapproved response body read');};
  const mismatched={status:200,url:EVENT_URL};Object.defineProperty(mismatched,'clone',{get:forbidden});
  b.win.nextResponse=Promise.resolve(mismatched);b.win.fetch(HYDRATED_EVENT_URL);await flush();
  const unknown={status:200,url:HYDRATED_EVENT_URL+'&account=synthetic'};
  Object.defineProperty(unknown,'clone',{get:forbidden});
  b.win.nextResponse=Promise.resolve(unknown);b.win.fetch(unknown.url);await flush();
  assert.equal(b.messages.filter(message=>message.type==='record').length,2);assert.equal(unapprovedReads,0);
  guard.stop();
});

test('sanitization copies only public fields and preserves four independent nullable prices',()=>{
  const raw=quotes();Object.defineProperty(raw.data[0].data,'privateAccount',{get(){throw Error('private field read');}});
  const parsed=records(QUOTE_URL,raw)[0];
  assert.deepEqual(parsed.value.book,{YES:{bid:42,ask:43},NO:{bid:55,ask:60}});
  assert.equal(parsed.value.updatedAt,iso(T-100));assert.equal(parsed.value.bidVenueTimestamp,iso(T-120));
  assert.doesNotMatch(JSON.stringify(parsed),/privateAccount/);
  raw.data[0].data.yes_bid_price=null;raw.data[0].data.yes_ask_price='0.001';raw.data[0].data.no_bid_price='0.999';raw.data[0].data.no_ask_price=null;
  assert.deepEqual(records(QUOTE_URL,raw)[0].value.book,{YES:{bid:null,ask:.1},NO:{bid:99.9,ask:null}});
  for(const invalid of ['',false,0,'NaN','Infinity','1.01','-0.1','1e-2',undefined]){
    const bad=quotes();bad.data[0].data.yes_bid_price=invalid;assert.deepEqual(records(QUOTE_URL,bad),[],String(invalid));
  }
  const meta=records(EVENT_URL,metadata())[0];assert.doesNotMatch(JSON.stringify(meta),/expirationDate|expectedExpirationTime/);
});

test('error, duplicate, oversized and wrong-identity payloads produce no evidence',()=>{
  for(const mutate of [q=>q.status='ERROR',q=>q.data[0].status='ERROR',q=>q.data.push(clone(q.data[0])),
    q=>q.data[0].data.instrument_id=EVENT,q=>q.data[0].data.symbol='BTC',q=>q.data[0].data.yes_bid_price='0.9']){
    const q=quotes();mutate(q);assert.deepEqual(records(QUOTE_URL,q),[]);
  }
  for(const mutate of [m=>m.event.longDescription='x'.repeat(5001),m=>m.event.id=CONTRACT,
    m=>m.event.eventContracts[1]=clone(m.event.eventContracts[0])]){
    const m=metadata();mutate(m);assert.deepEqual(records(EVENT_URL,m),[]);
  }
  const message=records(EVENT_URL,metadata())[0];message.value.eventContracts=Array(17).fill(message.value.eventContracts[0]);
  assert.equal(Feed.sanitizeRecord(message),null);
});

test('verified feed quotes bind to DOM terms, target, window, slug, symbol and selected-side prices',()=>{
  const f=cached(),o=observation(),value=f.cache.read(o,T);
  assert.equal(value.status,'verified');assert.equal(value.pairs.length,2);assert.equal(value.exchangeContractId,CONTRACT);
  assert.deepEqual(value.pairs.map(pair=>[pair.side,pair.bid,pair.ask]),[['YES',42,43],['NO',55,60]]);
  assert.ok(value.pairs.every(pair=>pair.provenance==='page-public-feed'&&pair.observedAt===iso(T-100)));
  assert.equal(value.sourceHealth.lastSourceUpdateAt,iso(T-100));assert.equal(value.evidence.receivedAt,iso(T));
  assert.equal(value.evidence.sourceUrl,o.sourceUrl);assert.equal(value.evidence.roundKey,o.roundKey);
  f.setNow(T+1000);assert.equal(f.cache.read(o,T+1000).pairs[0].observedAt,iso(T-100));
  for(const mutate of [o=>o.sourceUrl='https://robinhood.com/events/other',o=>o.title='BTC 15 min · 6:45–7:00 PM EST',
    o=>o.terms.threshold='101.00',o=>o.pairs=[],o=>o.pairs[0].provenance='page-public-feed']){
    const bad=observation();mutate(bad);assert.equal(f.cache.read(bad,T).status,'unavailable');
  }
  for(const mutate of [m=>m.event.eventContracts[0].openDate=iso(T),m=>m.event.eventContracts[0].symbol='KXBTC15M-OTHER',
    m=>m.event.longDescription=ABOUT.replace('$100.00','$101.00')]){
    const m=metadata();mutate(m);assert.equal(cached(m).cache.read(o,T).status,'unavailable');
  }
});

test('missing half-books stay nullable and never create a complete opposite pair',()=>{
  const q=quotes();q.data[0].data.no_bid_price=null;
  const value=cached(metadata(),q).cache.read(observation(),T);
  assert.equal(value.status,'verified');assert.equal(value.pairs.length,2);assert.equal(value.pairs[1].bid,null);assert.equal(value.pairs[1].ask,60);assert.equal(value.book.NO.bid,null);assert.equal(value.book.NO.ask,60);
});

test('independent DOM and public-book arrivals use a short exact corroboration lease with original times',()=>{
  const f=cached(),o=observation(),first=f.cache.read(o,T);
  assert.equal(first.status,'verified');assert.equal(first.evidence.domCorroboratedAt,iso(T));
  const newer=quotes();newer.data[0].data.updated_at=iso(T+1000);
  newer.data[0].data.yes_bid_price='0.44';newer.data[0].data.yes_ask_price='0.45';
  f.setNow(T+1100);f.cache.ingest(records(QUOTE_URL,newer,T+1100)[0]);
  const lagging=observation();lagging.pairs[0].observedAt=iso(T+1100);
  const latest=f.cache.read(lagging,T+1100);
  assert.equal(latest.status,'verified');assert.equal(latest.pairs[0].bid,44);
  assert.equal(latest.pairs[0].observedAt,iso(T+1000));assert.equal(latest.evidence.receivedAt,iso(T+1100));
  assert.equal(latest.evidence.domCorroboratedAt,iso(T));
  const leading=observation();leading.pairs[0].bid=46;leading.pairs[0].ask=47;leading.pairs[0].observedAt=iso(T+1200);
  assert.equal(f.cache.read(leading,T+1200).evidence.domCorroboratedAt,iso(T));
  const caughtUp=observation();caughtUp.pairs[0].bid=44;caughtUp.pairs[0].ask=45;caughtUp.pairs[0].observedAt=iso(T+1300);
  assert.equal(f.cache.read(caughtUp,T+1300).evidence.domCorroboratedAt,iso(T+1300));
});

test('corroboration expires without renewal from a replay or repeated reads of the same matched book',()=>{
  const f=cached(),o=observation();assert.equal(f.cache.read(o,T).status,'verified');
  f.setNow(T+4000);const repeated=observation();repeated.pairs[0].observedAt=iso(T+4000);
  assert.equal(f.cache.ingest(records(QUOTE_URL,quotes(),T+4000)[0]),false);
  assert.equal(f.cache.read(repeated,T+4000).evidence.domCorroboratedAt,iso(T));
  const newer=quotes();newer.data[0].data.updated_at=iso(T+4500);newer.data[0].data.yes_ask_price='0.44';
  f.setNow(T+4500);f.cache.ingest(records(QUOTE_URL,newer,T+4500)[0]);
  repeated.pairs[0].observedAt=iso(T+4999);assert.equal(f.cache.read(repeated,T+4999).status,'verified');
  repeated.pairs[0].observedAt=iso(T+5000);assert.equal(f.cache.read(repeated,T+5000).reason,'dom_quote_not_corroborated');
  repeated.pairs[0].observedAt=iso(T+5001);assert.equal(f.cache.read(repeated,T+5001).status,'unavailable');
});

test('side, identity, invalid DOM, stale source and clock changes cannot borrow a corroboration lease',()=>{
  for(const mutate of [o=>o.pairs[0].side='NO',o=>o.pairs=[],o=>o.pairs[0].bid=null,
    o=>o.pairs[0].bid=99,o=>o.pairs[0].observedAt=iso(T-5000),o=>o.pairs[0].observedAt=iso(T+2000),
    o=>o.pairs[0].condition='or below',o=>o.pairs[0].threshold='101.00',
    o=>o.sourceUrl='https://robinhood.com/events/other',o=>o.roundKey+='other',
    o=>o.window={...o.window,start:iso(T+900000),end:iso(T+1800000)}]){
    const f=cached();assert.equal(f.cache.read(observation(),T).status,'verified');
    const newer=quotes();newer.data[0].data.updated_at=iso(T+1000);newer.data[0].data.yes_ask_price='0.44';
    f.setNow(T+1000);f.cache.ingest(records(QUOTE_URL,newer,T+1000)[0]);
    const bad=observation();bad.pairs[0].observedAt=iso(T+1000);mutate(bad);
    assert.equal(f.cache.read(bad,T+1000).status,'unavailable');
    const original=observation();original.pairs[0].observedAt=iso(T+1001);
    assert.equal(f.cache.read(original,T+1001).status,'unavailable','failed binding clears previous lease');
  }
  for(const change of ['clock','stale','inactive','conflict']){
    const f=cached();f.cache.read(observation(),T);
    const next=quotes();next.data[0].data.updated_at=iso(T+1000);next.data[0].data.yes_ask_price='0.44';
    if(change==='inactive')next.data[0].data.state='inactive';
    f.setNow(T+1000);const record=records(QUOTE_URL,next,T+1000)[0];f.cache.ingest(record);
    if(change==='conflict'){const conflicting=clone(record);conflicting.value.book.NO.ask=61;f.cache.ingest(conflicting);}
    const at=change==='clock'?T-1:change==='stale'?T+6000:T+1000;
    const o=observation();o.pairs[0].observedAt=iso(at);
    assert.equal(f.cache.read(o,at).status,'unavailable',change);
  }
});

test('a newly mapped instrument requires its own exact DOM corroboration',()=>{
  const f=cached();f.cache.read(observation(),T);
  const other='33333333-3333-4333-8333-333333333333',m=metadata();m.event.eventContracts[0].id=other;
  const q=quotes();q.data[0].data.instrument_id=other;q.data[0].data.updated_at=iso(T+1000);q.data[0].data.yes_ask_price='0.44';
  f.setNow(T+1000);
  for(const record of [...records(EVENT_URL,m,T+1000),...records(QUOTE_URL.replace(CONTRACT,other),q,T+1000)])f.cache.ingest(record);
  const o=observation();o.pairs[0].observedAt=iso(T+1000);
  assert.equal(f.cache.read(o,T+1000).reason,'dom_quote_not_corroborated');
  o.pairs[0].ask=44;assert.equal(f.cache.read(o,T+1000).exchangeContractId,other);
});

test('old, future, duplicate, conflicting and expired book responses cannot renew evidence',()=>{
  const f=cached(),o=observation(),original=records(QUOTE_URL,quotes())[0];
  f.setNow(T+1000);assert.equal(f.cache.ingest({...original,receivedAt:iso(T+1000)}),false);
  assert.equal(f.cache.read(o,T+1000).evidence.receivedAt,iso(T));
  const conflicting=clone(original);conflicting.value.book.NO.ask=61;assert.equal(f.cache.ingest(conflicting),false);
  assert.equal(f.cache.read(o,T+1000).reason,'conflicting_quote');assert.equal(f.cache.records().some(r=>r.type==='quote'),false);
  const newer=quotes();newer.data[0].data.updated_at=iso(T+1000);f.cache.ingest(records(QUOTE_URL,newer,T+1000)[0]);
  assert.equal(f.cache.read(o,T+1000).status,'verified');assert.equal(f.cache.ingest(original),false);
  assert.equal(f.cache.read(o,T+6000).status,'unavailable');
  for(const mutate of [q=>q.data[0].data.updated_at=iso(T+1),q=>q.data[0].data.updated_at=iso(T-5000),q=>q.data[0].data.state='expired']){
    const q=quotes();mutate(q);assert.equal(cached(metadata(),q).cache.read(o,T).status,'unavailable');
  }
  assert.equal(cached().cache.read(o,Date.parse(o.window.end)).status,'unavailable');
});

test('passive fetch preserves promise and arguments and never reads private endpoint bodies or headers',async()=>{
  const b=browser(),guard=install(b.win,Feed,{now:()=>T});
  const forbidden=()=>{throw Error('private property read');};
  const privateResponse={status:200,url:'https://api.robinhood.com/accounts/'};
  Object.defineProperties(privateResponse,{body:{get:forbidden},headers:{get:forbidden},clone:{get:forbidden}});
  const init={method:'GET'};Object.defineProperties(init,{headers:{get:forbidden},body:{get:forbidden}});
  b.win.nextResponse=Promise.resolve(privateResponse);const promise=b.win.fetch(privateResponse.url,init);
  assert.equal(promise,b.win.nextResponse);assert.equal(b.calls[0][2],init);await flush();assert.equal(b.messages.length,0);
  b.win.nextResponse=Promise.resolve(response(QUOTE_URL,quotes()));const original=b.win.nextResponse;
  assert.equal(b.win.fetch(QUOTE_URL),original);await flush();assert.equal(b.messages.filter(m=>m.type==='record').length,1);
  const before=b.messages.length;b.win.nextResponse=Promise.resolve(response('https://api.robinhood.com/accounts/',quotes()));
  b.win.fetch(QUOTE_URL);await flush();assert.equal(b.messages.length,before);
  guard.stop();
});

test('MAIN forwards a blocked page analytics request once and still delivers the next public quotes',async()=>{
  const {win,calls,messages}=browser();
  Object.assign(win,{URL,Date:class extends Date{static now(){return T;}},location:{origin:'https://robinhood.com'}});
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/public-quote-main.js'),'utf8'),win);
  const receiver=Feed.createReceiver(win,{now:()=>T,market:Market});
  const url='https://metrics.example.invalid/g/collect?en=FCP',init={method:'POST',keepalive:true};
  const blocked=new TypeError('Failed to fetch');
  win.nextResponse=Promise.reject(blocked);
  const result=win.fetch(url,init);
  assert.equal(result,win.nextResponse);
  await assert.rejects(result,error=>error===blocked);
  await flush();
  assert.deepEqual(calls,[['fetch',url,init]]);
  assert.equal(calls[0][2],init);
  assert.deepEqual(messages.map(message=>message.type),['ready']);

  for(const [endpoint,body]of [[EVENT_URL,metadata()],[QUOTE_URL,quotes()]]){
    win.nextResponse=Promise.resolve(response(endpoint,body));
    await win.fetch(endpoint);await flush();
  }
  const value=receiver.read(observation(),T);
  assert.equal(value.status,'verified');
  assert.deepEqual(value.pairs.map(pair=>[pair.side,pair.bid,pair.ask]),[['YES',42,43],['NO',55,60]]);
  assert.deepEqual(calls.map(call=>call[1]),[url,EVENT_URL,QUOTE_URL]);
  receiver.stop();
});

test('passive XHR preserves native calls and ignores private, malformed and unsuccessful responses',()=>{
  const b=browser(),guard=install(b.win,Feed,{now:()=>T});
  const xhr=new b.win.XMLHttpRequest();assert.equal(xhr.open('GET',QUOTE_URL,true),'open-result');
  assert.equal(xhr.send(),'send-result');xhr.finish(quotes());assert.equal(b.messages.length,1);
  const privateXHR=new b.win.XMLHttpRequest();privateXHR.open('GET','https://api.robinhood.com/accounts/');privateXHR.send();
  Object.defineProperty(privateXHR,'responseText',{get(){throw Error('private response read');}});
  for(const fn of privateXHR.listeners)fn();assert.equal(b.messages.length,1);
  const invalid=new b.win.XMLHttpRequest();invalid.open('GET',QUOTE_URL);invalid.send();invalid.status=403;invalid.finish(quotes());assert.equal(b.messages.length,1);
  guard.stop();assert.equal(new b.win.XMLHttpRequest().open('GET',QUOTE_URL),'open-result');
});

test('oversized allowed fetch streams are canceled without publishing or affecting the original promise',async()=>{
  const b=browser();let canceled=0,released=0;
  const guard=install(b.win,Feed,{now:()=>T});
  b.win.nextResponse=Promise.resolve({status:200,url:QUOTE_URL,clone(){return {body:{getReader(){return {
    async read(){return {done:false,value:new Uint8Array(262145)};},async cancel(){canceled++;},releaseLock(){released++;},
  };}}};}});
  assert.equal(b.win.fetch(QUOTE_URL),b.win.nextResponse);await flush();
  assert.equal(canceled,1);assert.equal(released,1);assert.equal(b.messages.length,0);guard.stop();
});

test('bounded replay reaches a late isolated receiver without refreshing original times or trusting unrelated messages',async()=>{
  let now=T;const b=browser(),guard=install(b.win,Feed,{now:()=>now});
  for(const [url,body]of [[EVENT_URL,metadata()],[QUOTE_URL,quotes()]]){b.win.nextResponse=Promise.resolve(response(url,body));b.win.fetch(url);await flush();}
  now=T+1000;const receiver=Feed.createReceiver(b.win,{now:()=>now,market:Market});
  const value=receiver.read(observation(),now);assert.equal(value.status,'verified');assert.equal(value.evidence.receivedAt,iso(T));
  const forged=records(QUOTE_URL,quotes(),now)[0];forged.value.book.YES.ask=99;
  b.emit({source:{},origin:'https://robinhood.com',data:{channel:Feed.CHANNEL,type:'record',record:forged}});
  b.emit({source:b.win,origin:'https://example.invalid',data:{channel:Feed.CHANNEL,type:'record',record:forged}});
  assert.equal(receiver.read(observation(),now).status,'verified');
  b.emit({source:b.win,origin:'https://robinhood.com',data:{channel:Feed.CHANNEL,type:'record',record:forged}});
  assert.equal(receiver.read(observation(),now).status,'unavailable');
  now=T+6000;receiver.clear();b.win.postMessage({channel:Feed.CHANNEL,type:'ready'},'https://robinhood.com');
  assert.equal(receiver.read(observation(),now).status,'unavailable');receiver.stop();guard.stop();
});

test('cache capacity and manifest preserve the bounded observer and fixed native startup permission',()=>{
  const cache=Feed.createCache({now:()=>T,market:Market});
  for(let i=1;i<=12;i++){
    const id=String(i).padStart(8,'0')+'-1111-4111-8111-111111111111',m=metadata();
    m.event.id=id;m.event.eventContracts[0].eventId=id;
    for(const record of records(EVENT_URL.replace(EVENT,id),m))cache.ingest(record);
  }
  assert.equal(cache.records().length,8);
  const manifest=JSON.parse(fs.readFileSync(require.resolve('../extension/manifest.json'),'utf8'));
  assert.deepEqual(manifest.permissions,['storage','sidePanel','activeTab','alarms','nativeMessaging']);
  assert.deepEqual(manifest.host_permissions,['https://robinhood.com/*','http://127.0.0.1:8765/*']);
  const main=manifest.content_scripts.find(value=>value.world==='MAIN');
  assert.equal(main.run_at,'document_start');assert.deepEqual(main.js,['public-quote-main.js']);
  assert.equal(main.all_frames,undefined);
});

test('isolated document-start bootstrap exposes the read API before Market loads and requests bounded replay',()=>{
  const context=vm.createContext({URL,Date:class extends Date{static now(){return T;}},chrome:{runtime:{id:'synthetic-extension'}}});
  vm.runInContext('globalThis.handlers=[];globalThis.sent=[];globalThis.addEventListener=(name,fn)=>handlers.push(fn);globalThis.removeEventListener=()=>{};globalThis.postMessage=(data,origin)=>sent.push({data,origin});',context);
  vm.runInContext(fs.readFileSync(require.resolve('../extension/public-quote-feed.js'),'utf8'),context);
  assert.equal(typeof context.PublicQuoteBridge.read,'function');assert.equal(context.sent[0].data.type,'ready');
  assert.equal(context.PublicQuoteBridge.read(observation(),T).status,'unavailable');
  context.Market=Market;
  const page=vm.runInContext('globalThis',context);
  for(const record of [...records(EVENT_URL,metadata()),...records(QUOTE_URL,quotes())])context.handlers[0]({source:page,origin:'https://robinhood.com',data:{channel:Feed.CHANNEL,type:'record',record}});
  assert.equal(context.PublicQuoteBridge.read(observation(),T).status,'verified');
});

test('checked-in MAIN bundle matches canonical sources and stale output is detected without rewriting',()=>{
  const path=require('node:path'),os=require('node:os');
  const {renderBundle,checkBundle}=require('../scripts/build-public-quote-main.cjs');
  assert.match(fs.readFileSync(require.resolve('../.gitattributes'),'utf8'),/^extension\/public-quote-main\.js text eol=lf\r?$/m);
  const tempRoot=path.resolve(os.tmpdir()),dir=fs.mkdtempSync(path.join(tempRoot,'pmai-quote-build-'));
  try{
    fs.mkdirSync(path.join(dir,'extension'));
    for(const file of ['public-quote-feed.js','public-quote-bridge.js']){
      const source=fs.readFileSync(require.resolve('../extension/'+file),'utf8').replace(/\r\n?/g,'\n');
      fs.writeFileSync(path.join(dir,'extension',file),source.replace(/\n/g,'\r\n'));
    }
    const expected=renderBundle(),output=path.join(dir,'extension','public-quote-main.js');
    assert.deepEqual(renderBundle(dir),expected,'source checkout line endings do not change bundle bytes');
    assert.deepEqual(fs.readFileSync(require.resolve('../extension/public-quote-main.js')),expected);
    assert.equal(checkBundle(),true);assert.equal(checkBundle(dir),false);
    fs.writeFileSync(output,expected);assert.equal(checkBundle(dir),true);
    fs.appendFileSync(output,'// stale output\n');const stale=fs.readFileSync(output);
    assert.equal(checkBundle(dir),false);assert.deepEqual(fs.readFileSync(output),stale);
  }finally{
    if(path.dirname(path.resolve(dir))!==tempRoot)throw Error('Unexpected temporary bundle test path');
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('manifest boots both worlds with Chromium per-file duplicate suppression and delivers verified quotes',async()=>{
  const manifest=JSON.parse(fs.readFileSync(require.resolve('../extension/manifest.json'),'utf8'));
  function boot(entries){
    const worlds={},executed=new Set(),skipped=[],pending=[];
    for(const world of ['MAIN','ISOLATED']){
      const context=vm.createContext({URL,Date:class extends Date{static now(){return T;}},
        location:{origin:'https://robinhood.com'},...(world==='ISOLATED'?{chrome:{runtime:{id:'synthetic-extension'}}}:{})});
      context.postAcross=(data,origin)=>pending.push({data,origin});
      vm.runInContext('globalThis.handlers=[];globalThis.addEventListener=(name,fn)=>{if(name==="message")handlers.push(fn);};'
        +'globalThis.removeEventListener=()=>{};globalThis.postMessage=(data,origin)=>postAcross(data,origin);'
        +'globalThis.fetch=function nativeFetch(){return globalThis.nextResponse;};globalThis.originalFetch=fetch;',context);
      worlds[world]={context,page:vm.runInContext('globalThis',context)};
    }
    function deliver(){
      while(pending.length){const event=pending.shift();for(const {context,page}of Object.values(worlds)){
        for(const fn of [...context.handlers])fn({source:page,origin:event.origin,data:event.data});
      }}
    }
    for(const entry of entries.filter(value=>value.run_at==='document_start')){
      for(const file of entry.js){
        if(executed.has(file)){skipped.push(file);continue;}
        executed.add(file);vm.runInContext(fs.readFileSync(require.resolve('../extension/'+file),'utf8'),worlds[entry.world||'ISOLATED'].context,{filename:file});
      }
    }
    deliver();return {worlds,skipped,deliver};
  }
  const old=clone(manifest.content_scripts);old.find(entry=>entry.world==='MAIN').js=['public-quote-feed.js','public-quote-bridge.js'];
  const broken=boot(old);
  assert.deepEqual(broken.skipped,['public-quote-feed.js']);
  assert.equal(typeof broken.worlds.MAIN.context.PublicQuoteFeed,'object');
  assert.equal(broken.worlds.ISOLATED.context.PublicQuoteBridge,undefined,'regression reproduces the missing isolated receiver');
  const fixed=boot(manifest.content_scripts),main=fixed.worlds.MAIN.context,isolated=fixed.worlds.ISOLATED.context;
  assert.deepEqual(fixed.skipped,[]);assert.equal(typeof main.PublicQuoteFeed,'object');
  assert.notEqual(main.fetch,main.originalFetch);assert.equal(main.PublicQuoteBridge,undefined);
  assert.equal(typeof isolated.PublicQuoteFeed,'object');assert.equal(typeof isolated.PublicQuoteBridge.read,'function');
  assert.equal(isolated.fetch,isolated.originalFetch);assert.equal(isolated.Market,undefined);
  for(const [url,body]of [[HYDRATED_EVENT_URL,metadata()],[QUOTE_URL,quotes()]]){
    main.nextResponse=Promise.resolve(response(url,body));main.fetch(url);await flush();fixed.deliver();
  }
  assert.equal(isolated.PublicQuoteBridge.read(observation(),T).status,'unavailable','Market is loaded by the later isolated entry');
  isolated.Market=Market;
  const value=isolated.PublicQuoteBridge.read(observation(),T);
  assert.equal(value.status,'verified');
  assert.equal(JSON.stringify(value.pairs.map(pair=>[pair.side,pair.bid,pair.ask])),JSON.stringify([['YES',42,43],['NO',55,60]]));
  assert.equal(value.evidence.receivedAt,iso(T));assert.equal(value.sourceHealth.lastSourceUpdateAt,iso(T-100));
});
