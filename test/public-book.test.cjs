'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createPublicBookReader,requestFor}=require('../companion/public-book.cjs');
const {createServer}=require('../companion/server.cjs');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=t=>new Date(t).toISOString();
const EVENT='11111111-1111-4111-8111-111111111111',ID='22222222-2222-4222-8222-222222222222',SLUG='btc-background-'+EVENT;
const URL='https://robinhood.com/events/'+SLUG,SYMBOL='KXBTC15M-26NOV141845-45';
function metadata(){return {event:{id:EVENT,name:'BTC 15 min · 6:30–6:45 PM EST',urlSlugs:[SLUG],
  longDescription:"Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",
  eventContracts:{'0':{id:ID,eventId:EVENT,symbol:SYMBOL,displayShortName:'$100.00 or above',floorStrikeValue:'100.00',openDate:'2026-11-14T23:30:00Z'}},
  privateCanary:'must-not-return'}};}
function book(at=T-100){return {status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:ID,symbol:SYMBOL,state:'active',
  yes_bid_price:'0.42',yes_ask_price:'0.43',no_bid_price:'0.55',no_ask_price:'0.60',updated_at:iso(at),privateCanary:'must-not-return'}}]};}
const json=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
function fixture(options={}){
  let now=T,calls=[],meta=metadata(),quote=book();
  const reader=createPublicBookReader({now:()=>now,...options,fetchImpl:options.fetchImpl||(async(url,init)=>{
    calls.push({url,init});return json(url.includes('/prediction-markets/')?meta:quote);
  })});
  return {reader,calls,meta,quote,setNow:value=>now=value};
}
test('public book resolves actual contract from fixed public metadata and returns four untouched prices',async()=>{
  const f=fixture(),first=await f.reader.read(URL);assert.equal(first.status,'fresh');assert.equal(f.calls.length,2);
  assert.equal(f.calls[0].url,requestFor(URL).url);assert.equal(f.calls[1].url,'https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+ID);
  for(const call of f.calls){assert.equal(call.init.credentials,'omit');assert.equal(call.init.redirect,'error');assert.deepEqual(call.init.headers,{Accept:'application/json'});}
  assert.deepEqual(first.records[1].value.book,{YES:{bid:42,ask:43},NO:{bid:55,ask:60}});
  assert.equal(first.records[1].value.updatedAt,iso(T-100));assert.doesNotMatch(JSON.stringify(first),/privateCanary|must-not-return/);
  f.setNow(T+500);const cached=await f.reader.read(URL);assert.equal(f.calls.length,2);assert.deepEqual(cached,first);
});
test('unchanged public book prices stay healthy for one and two seconds without renewing the original source or receipt',async()=>{
  const f=fixture(),first=await f.reader.read(URL);assert.equal(first.status,'fresh');
  for(const offset of [1000,2000]){
    f.setNow(T+offset);const unchanged=await f.reader.read(URL);assert.equal(unchanged.status,'fresh');
    assert.deepEqual(unchanged.records[1],first.records[1]);
  }
  assert.equal(f.calls.length,6,'fresh metadata and book responses at zero, one and two seconds');
  f.setNow(T+4899);assert.equal((await f.reader.read(URL)).status,'fresh');
  f.setNow(T+4900);const stale=await f.reader.read(URL);assert.equal(stale.status,'unavailable');assert.equal(stale.reason,'quote_stale');
  f.setNow(T+6000);f.quote.data[0].data.updated_at=iso(T+5900);
  const heartbeat=await f.reader.read(URL);assert.equal(heartbeat.status,'fresh');
  assert.deepEqual(heartbeat.records[1].value.book,first.records[1].value.book);
  assert.equal(heartbeat.records[1].value.updatedAt,iso(T+5900));assert.equal(heartbeat.records[1].receivedAt,iso(T+6000));
  assert.equal(first.records[1].value.updatedAt,iso(T-100));assert.equal(first.records[1].receivedAt,iso(T));
});

test('public reader preserves an inactive quote only with exact active tradable metadata and original source time',async()=>{
  const f=fixture();f.meta.event.state='ARSENAL_EVENT_STATE_ACTIVE';
  f.meta.event.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_TRADABLE';f.quote.data[0].data.state='inactive';
  const result=await f.reader.read(URL);assert.equal(result.status,'fresh');
  assert.equal(result.records[0].value.state,'ARSENAL_EVENT_STATE_ACTIVE');
  assert.equal(result.records[0].value.eventContracts[0].tradability,'EVENT_CONTRACT_TRADABILITY_TRADABLE');
  assert.equal(result.records[1].value.state,'inactive');assert.equal(result.records[1].value.updatedAt,iso(T-100));
  assert.deepEqual(result.records[1].value.book,{YES:{bid:42,ask:43},NO:{bid:55,ask:60}});
  assert.doesNotMatch(JSON.stringify(result),/privateCanary|must-not-return/);
  f.setNow(T+1000);f.quote.data[0].data.updated_at=iso(T+900);
  assert.equal((await f.reader.read(URL)).status,'fresh','warm parallel read retains the same proof');
  f.setNow(T+2000);f.meta.event.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE';
  assert.equal((await f.reader.read(URL)).reason,'quote_identity_or_state');
  for(const mutate of [g=>delete g.meta.event.state,g=>g.meta.event.state='ARSENAL_EVENT_STATE_INACTIVE',
    g=>delete g.meta.event.eventContracts[0].tradability,g=>g.meta.event.eventContracts[0].tradability='unrecognized']){
    const g=fixture();g.meta.event.state='ARSENAL_EVENT_STATE_ACTIVE';g.meta.event.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_TRADABLE';
    g.quote.data[0].data.state='inactive';mutate(g);const value=await g.reader.read(URL);
    assert.equal(value.status,'unavailable');assert.deepEqual(value.records,[]);
  }
});

for(const closing of [false,true])test((closing?'Rothera':'Kalshi')+' stale heartbeat recovers both original sides on the next normal poll',async()=>{
  const f=fixture(),q=f.quote.data[0].data,c=f.meta.event.eventContracts[0];
  if(closing){
    f.meta.event.state='ARSENAL_EVENT_STATE_ACTIVE';
    f.meta.event.longDescription="Will BTC be at or above the $100.00 target price at the end of the 15-minute window (6:30 PM - 6:45 PM EST)? The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:45 PM EST on Saturday, November 14, 2026.";
    c.exchange='EXCHANGE_SOURCE_ROTHERA';c.tradability='EVENT_CONTRACT_TRADABILITY_TRADABLE';
    q.symbol=c.symbol='BTC15M-26NOV141845-45';q.state='inactive';
  }
  const initial=await f.reader.read(URL);assert.equal(initial.status,'fresh');
  for(let i=0;i<7;i++){
    const at=T+4900+i*1000;f.setNow(at);
    assert.deepEqual(await f.reader.read(URL),{status:'unavailable',reason:'quote_stale',records:[]});
    f.setNow(at+999);await f.reader.read(URL);
    assert.equal(f.calls.length,4+i*2);
  }
  f.setNow(T+11900);q.updated_at=iso(T+11800);q.no_bid_price='0.47';q.yes_ask_price=null;
  const [first,peer]=await Promise.all([f.reader.read(URL),f.reader.read(URL)]);
  assert.equal(first.status,'fresh');assert.deepEqual(peer,first);assert.equal(f.calls.length,18);
  assert.deepEqual(first.records[1].value.book,{YES:{bid:42,ask:null},NO:{bid:47,ask:60}});
  assert.equal(first.records[1].value.state,q.state);assert.equal(first.records[1].value.updatedAt,q.updated_at);
  assert.equal(initial.records[1].value.updatedAt,iso(T-100));
  f.setNow(T+12900);q.updated_at=iso(T+12800);q.yes_ask_price='0.44';q.no_bid_price=null;
  assert.deepEqual((await f.reader.read(URL)).records[1].value.book,{YES:{bid:42,ask:44},NO:{bid:null,ask:60}});
});

test('Eastern midnight binds the published cutoff alias to its preceding quarter, never the prior day',async()=>{
  const slug=day=>'btc-15-min-11-45-pm-12-00-am-est-dec-'+day+'-2026';
  const start=Date.parse('2026-12-22T04:45:00Z'),at=start+60000;
  for(const change of ['none','priorAlias','priorWindow','priorSymbol','wrongOpen','expired']){
    const day=change==='priorWindow'?21:22,alias=slug(day),f=fixture(),event=f.meta.event,c=event.eventContracts[0];
    f.setNow(change==='expired'?start+900000:at);
    event.name='BTC 15 min · 11:45–12:00 AM EST';event.urlSlugs=[alias];event.state='ARSENAL_EVENT_STATE_ACTIVE';
    event.longDescription="Will BTC be at or above the $100.00 target price at the end of the 15-minute window (11:45 PM - 12:00 AM EST)? The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 12:00 AM EST on "
      +(day===22?'Tuesday, December 22':'Monday, December 21')+', 2026.';
    c.openDate=iso(start-(day===21||change==='wrongOpen'?86400000:0));
    c.exchange='EXCHANGE_SOURCE_ROTHERA';c.tradability='EVENT_CONTRACT_TRADABILITY_TRADABLE';
    c.symbol='BTC15M-26DEC'+(change==='priorSymbol'?21:day)+'0000-00';
    Object.assign(f.quote.data[0].data,{symbol:c.symbol,state:'inactive',updated_at:iso(at-100)});
    const result=await f.reader.read('https://robinhood.com/events/'+(change==='priorAlias'?slug(21):alias));
    assert.equal(result.status,change==='none'?'fresh':'unavailable',change);
    if(change==='none'){
      assert.equal(result.records[1].value.symbol,'BTC15M-26DEC220000-00');
      assert.equal(result.records[1].value.updatedAt,iso(at-100));
    }else assert.deepEqual(result.records,[]);
  }
});

test('cold expired book polls penalize only same-instrument contradictions and regressions',async()=>{
  for(const change of ['equal','YES','NO','regression','newer','other instrument']){
    const f=fixture(),q=f.quote.data[0].data;
    q.updated_at=iso(T-10000);assert.deepEqual((await f.reader.read(URL)).records,[]);
    if(change==='YES')q.yes_ask_price=null;
    if(change==='NO')q.no_bid_price='0.41';
    if(change==='regression')q.updated_at=iso(T-20000);
    if(change==='newer')q.updated_at=iso(T-9000);
    if(change==='other instrument'){
      q.instrument_id=f.meta.event.eventContracts[0].id='33333333-3333-4333-8333-333333333333';
      q.no_bid_price='0.50';
    }
    f.setNow(T+1000);const second=await f.reader.read(URL);
    assert.deepEqual(second.records,[]);assert.equal(f.calls.length,4);
    const penalized=['YES','NO','regression'].includes(change);
    f.setNow(T+2000);q.updated_at=iso(T+1900);q.no_bid_price='0.48';
    const third=await f.reader.read(URL);assert.equal(f.calls.length,penalized?4:6,change);
    if(penalized){assert.deepEqual(third,second);f.setNow(T+3000);}
    const fresh=penalized?await f.reader.read(URL):third;
    assert.equal(fresh.status,'fresh');assert.equal(fresh.records[1].value.book.NO.bid,48);
    assert.equal(fresh.records[1].value.updatedAt,iso(T+1900));
  }
});

test('expired instruments have a separate bounded retry history and cannot fill the verified cache',async()=>{
  const f=fixture(),q=f.quote.data[0].data;
  q.updated_at=iso(T-10000);
  for(let i=0;i<9;i++){
    f.setNow(T+i*1000);
    q.instrument_id=f.meta.event.eventContracts[0].id=String(i+1).padStart(8,'0')+'-1111-4111-8111-111111111111';
    assert.deepEqual((await f.reader.read(URL)).records,[]);
  }
  f.setNow(T+9000);assert.deepEqual((await f.reader.read(URL)).records,[]);assert.equal(f.calls.length,18);
  q.updated_at=iso(T+9900);f.setNow(T+10000);
  assert.equal((await f.reader.read(URL)).status,'fresh');assert.equal(f.calls.length,20);
});

test('invalid stale peers keep failure backoff and never supply prices',async()=>{
  for(const change of [f=>{f.quote.data[0].data.updated_at=iso(T+6000);},
    f=>{f.quote.data[0].data.updated_at=iso(T-101);},f=>{f.quote.data[0].data.no_bid_price='0.54';},
    f=>{f.quote.data[0].data.state='inactive';},f=>{f.meta.event.state='ARSENAL_EVENT_STATE_INACTIVE';}]){
    const f=fixture();await f.reader.read(URL);change(f);f.setNow(T+4900);
    assert.equal((await f.reader.read(URL)).status,'unavailable');
    f.setNow(T+5900);assert.equal((await f.reader.read(URL)).status,'unavailable');assert.equal(f.calls.length,4);
  }
});

test('a newer quote state cannot fall back to the prior state when retry metadata hangs',async()=>{
  for(const [before,after] of [['active','inactive'],['inactive','active']]){
    let at=T,warm=false,metadataCalls=0,bookCalls=0,lateMetadata;
    const meta=metadata();meta.event.state='ARSENAL_EVENT_STATE_ACTIVE';
    meta.event.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_TRADABLE';
    const reader=createPublicBookReader({now:()=>at,timeoutMs:80,fetchImpl:async url=>{
      if(url.includes('/prediction-markets/')){
        if(warm&&++metadataCalls===2)return new Promise(resolve=>{lateMetadata=resolve;});
        return json(meta);
      }
      const quote=book(warm?T+900:T-100);quote.data[0].data.state=warm?after:before;
      if(warm&&++bookCalls===1){await new Promise(resolve=>setTimeout(resolve,5));return new Response('',{status:503});}
      return json(quote);
    }});
    const initial=await reader.read(URL);assert.equal(initial.status,'fresh');
    warm=true;at=T+1000;const value=await reader.read(URL);
    assert.equal(value.status,'unavailable',before+' must not hide the newly observed '+after);
    assert.deepEqual(value.records,[]);assert.equal(metadataCalls,2);assert.equal(bookCalls,2);
    assert.equal(initial.records[1].value.state,before);assert.equal(initial.records[1].value.updatedAt,iso(T-100));
    lateMetadata(json(meta));await new Promise(resolve=>setImmediate(resolve));
    assert.equal((await reader.read(URL)).status,'unavailable','late first-generation data cannot restore the old book');
  }
});
test('public book coalesces one owned request and rejects arbitrary URLs without fetches',async()=>{
  let resolve,calls=0;const gate=new Promise(r=>resolve=r),f=fixture({fetchImpl:async url=>{calls++;await gate;return json(url.includes('/prediction-markets/')?metadata():book());}});
  for(const url of ['https://example.invalid/events/'+SLUG,URL+'?account=x',URL+'#x','https://robinhood.com/events/not-btc',URL.replace('https:','http:')]){
    assert.equal((await f.reader.read(url)).reason,'source_url_invalid');assert.equal(calls,0);
  }
  const a=f.reader.read(URL),b=f.reader.read(URL);assert.equal(calls,1);
  assert.equal((await f.reader.read(URL+'-other')).reason,'reader_busy');resolve();
  assert.deepEqual(await a,await b);assert.equal(calls,2);
});
test('missing actual book fields, mismatched metadata, stale sources and identity changes fail closed',async()=>{
  for(const mutate of [f=>delete f.quote.data[0].data.no_ask_price,f=>f.meta.event.urlSlugs=[],
    f=>f.meta.event.eventContracts[0].eventId=ID,f=>f.meta.event.eventContracts[0].openDate=iso(T),
    f=>f.quote.data[0].data.instrument_id=EVENT,f=>f.quote.data[0].data.updated_at=iso(T-5000),
    f=>f.quote.data[0].data.updated_at=iso(T+1),f=>f.quote.data[0].data.state='settled']){
    const f=fixture();mutate(f);const value=await f.reader.read(URL);assert.equal(value.status,'unavailable');assert.deepEqual(value.records,[]);
  }
});
test('regressions and conflicting equal-time books cannot become fresh after retry',async()=>{
  const f=fixture();await f.reader.read(URL);f.setNow(T+1000);f.quote.data[0].data.no_ask_price='0.61';
  assert.equal((await f.reader.read(URL)).reason,'conflicting_quote');
  f.setNow(T+3000);f.quote.data[0].data.no_ask_price='0.60';assert.equal((await f.reader.read(URL)).reason,'conflicting_quote');
  f.setNow(T+7000);f.quote.data[0].data.updated_at=iso(T+6900);assert.equal((await f.reader.read(URL)).status,'fresh');
  f.setNow(T+8000);f.quote.data[0].data.updated_at=iso(T+6800);assert.equal((await f.reader.read(URL)).reason,'source_regressed');
  f.setNow(T+10000);assert.equal((await f.reader.read(URL)).reason,'source_regressed');
});
test('one transient transport or HTTP failure retries once and returns newly verified originals',async()=>{
  for(const failure of ['network',408,503]){
    let failed=false,recovering=false,calls=0;
    const f=fixture({fetchImpl:async url=>{
      calls++;if(recovering&&!failed){failed=true;if(failure==='network')throw Error('private transport detail');return new Response('',{status:failure});}
      return json(url.includes('/prediction-markets/')?metadata():book(recovering?T+900:T-100));
    }});
    const first=await f.reader.read(URL);recovering=true;f.setNow(T+1000);
    const recovered=await f.reader.read(URL);assert.equal(recovered.status,'fresh');assert.equal(recovered.reason,null);
    assert.equal(calls,6,'two initial reads and two bounded parallel attempts');
    assert.equal(recovered.records[1].value.updatedAt,iso(T+900));assert.equal(recovered.records[1].receivedAt,iso(T+1000));
    assert.equal(first.records[1].value.updatedAt,iso(T-100));assert.doesNotMatch(JSON.stringify(recovered),/private transport/);
  }
});

test('repeated transient failures retain only the still-verified complete book and never renew its timestamps',async()=>{
  for(const failure of ['network',408,503]){
    let fail=false,calls=0;
    const f=fixture({fetchImpl:async url=>{calls++;if(fail){if(failure==='network')throw Error('private failure');return new Response('',{status:failure});}
      return json(url.includes('/prediction-markets/')?metadata():book());}});
    const first=await f.reader.read(URL);fail=true;f.setNow(T+1000);const retained=await f.reader.read(URL);
    assert.equal(retained.status,'fresh');assert.equal(retained.reason,failure==='network'?'network_unavailable':'http_unavailable');
    assert.deepEqual(retained.records,first.records);assert.equal(calls,6);
    f.setNow(T+1999);await f.reader.read(URL);assert.equal(calls,6,'retention preserves the normal one-second cadence');
    f.setNow(T+2000);await f.reader.read(URL);assert.equal(calls,10);
    f.setNow(T+4899);assert.equal((await f.reader.read(URL)).status,'fresh');
    f.setNow(T+4900);const expired=await f.reader.read(URL);assert.equal(expired.status,'unavailable');assert.equal(expired.reason,'quote_stale');
  }
});

test('both timed-out attempts retain fresh originals and ignored late responses cannot overwrite the next success',async()=>{
  let mode='healthy',calls=0;const late=[];
  const f=fixture({timeoutMs:40,fetchImpl:async url=>{calls++;
    if(mode==='hanging')return new Promise(resolve=>late.push(()=>resolve(json(url.includes('/prediction-markets/')?metadata():book(T+1500)))));
    return json(url.includes('/prediction-markets/')?metadata():book(mode==='new'?T+1900:T-100));
  }});
  const first=await f.reader.read(URL);mode='hanging';f.setNow(T+1000);const retained=await f.reader.read(URL);
  assert.equal(retained.status,'fresh');assert.equal(retained.reason,'request_timeout');assert.deepEqual(retained.records,first.records);
  assert.equal(calls,6);mode='new';f.setNow(T+2000);const current=await f.reader.read(URL);
  assert.equal(current.status,'fresh');assert.equal(current.records[1].value.updatedAt,iso(T+1900));
  const before=calls;for(const finish of late)finish();await new Promise(resolve=>setImmediate(resolve));
  f.setNow(T+2100);assert.deepEqual(await f.reader.read(URL),current);assert.equal(calls,before);
});

test('new metadata binding forbids retaining the prior book even when its quote request times out',async()=>{
  let change=false;const nextId='33333333-3333-4333-8333-333333333333';
  const f=fixture({timeoutMs:40,fetchImpl:async url=>{
    if(!url.includes('/prediction-markets/'))return change?new Promise(()=>{}):json(book());
    const value=metadata();if(change)value.event.eventContracts[0].id=nextId;return json(value);
  }});
  assert.equal((await f.reader.read(URL)).status,'fresh');change=true;f.setNow(T+1000);
  const rejected=await f.reader.read(URL);assert.equal(rejected.status,'unavailable');assert.deepEqual(rejected.records,[]);
});

test('hard quote failures received before a hanging metadata peer invalidate the prior cache without retry',async()=>{
  const cases=[
    ['response_invalid',()=>new Response('',{status:401})],
    ['response_invalid',()=>({status:200,redirected:true,headers:new Headers({'content-type':'application/json'})})],
    ['response_invalid',()=>({status:200,url:'https://example.invalid',headers:new Headers({'content-type':'application/json'})})],
    ['response_invalid',()=>new Response('{}',{headers:{'content-type':'text/html'}})],
    ['body_invalid',()=>new Response('{',{headers:{'content-type':'application/json'}})],
    ['body_too_large',()=>new Response('x'.repeat(262145),{headers:{'content-type':'application/json'}})],
    ['identity_invalid',()=>{const value=book();value.data[0].data.instrument_id=EVENT;return json(value);}],
    ['conflicting_quote',()=>{const value=book();value.data[0].data.no_ask_price=null;return json(value);}],
    ['quote_identity_or_state',()=>{const value=book(T+900);value.data[0].data.state='inactive';return json(value);}],
    ['conflicting_quote',()=>{const value=book();value.data[0].data.state='inactive';return json(value);}],
    ['quote_stale',()=>json(book(T-5000))],
    ['source_regressed',()=>json(book(T-101))],
    ['conflicting_quote',()=>{const value=book();value.data[0].data.no_ask_price='0.61';return json(value);}],
  ];
  for(const [reason,response]of cases){
    let fail=false,calls=0;const f=fixture({timeoutMs:100,fetchImpl:async url=>{calls++;
      if(fail)return url.includes('/prediction-markets/')?new Promise(()=>{}):response();
      return json(url.includes('/prediction-markets/')?metadata():book());
    }});
    assert.equal((await f.reader.read(URL)).status,'fresh');fail=true;f.setNow(T+1000);
    const rejected=await f.reader.read(URL);assert.equal(rejected.status,'unavailable',reason);assert.equal(rejected.reason,reason);
    assert.deepEqual(rejected.records,[]);assert.equal(calls,4,'hard evidence cannot trigger a second attempt');
  }
});

test('rate limits retain only fresh originals, never retry immediately and honor both Retry-After forms',async()=>{
  for(const retryAfter of ['10',new Date(T+11000).toUTCString()]){
    let limited=false,calls=0;const f=fixture({timeoutMs:40,fetchImpl:async url=>{calls++;
      if(limited)return url.includes('/prediction-markets/')?new Promise(()=>{}):new Response('',{status:429,headers:{'Retry-After':retryAfter}});
      return json(url.includes('/prediction-markets/')?metadata():book(calls>4?T+10900:T-100));
    }});
    const first=await f.reader.read(URL);limited=true;f.setNow(T+1000);const retained=await f.reader.read(URL);
    assert.equal(retained.status,'fresh');assert.equal(retained.reason,'rate_limited');assert.deepEqual(retained.records,first.records);assert.equal(calls,4);
    f.setNow(T+3000);assert.equal((await f.reader.read(URL)).status,'fresh');assert.equal(calls,4);
    f.setNow(T+10999);assert.equal((await f.reader.read(URL)).status,'unavailable');assert.equal(calls,4);
    limited=false;f.setNow(T+11000);assert.equal((await f.reader.read(URL)).status,'fresh');assert.equal(calls,6);
  }
});

test('late metadata fetch or body completion cannot read further or start a quote request after the deadline',async()=>{
  for(const stage of ['fetch','body']){
    let finish,calls=0,reads=0,released=0;
    const response={status:200,headers:new Headers({'content-type':'application/json'}),body:{getReader(){return {
      read(){reads++;return reads===1?new Promise(resolve=>finish=resolve):Promise.resolve({done:true});},
      releaseLock(){released++;},
    };}}};
    const f=fixture({timeoutMs:20,fetchImpl:()=>{calls++;return stage==='fetch'?new Promise(resolve=>finish=resolve):Promise.resolve(response);}});
    assert.equal((await f.reader.read(URL)).reason,'request_timeout');assert.equal(calls,1);
    finish(stage==='fetch'?response:{done:false,value:Buffer.from(JSON.stringify(metadata()))});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,1,'expired work must never issue a follow-up quote request');
    assert.equal(reads,stage==='fetch'?0:1,'expired work must not consume another response chunk');
    assert.equal(released,stage==='fetch'?0:1);assert.equal((await f.reader.read(URL)).reason,'request_timeout');
  }
});
test('an elapsed or reversed logical deadline blocks follow-up fetches even before the timer fires',async()=>{
  for(const elapsed of [2000,-1]){
    let calls=0,f;f=fixture({fetchImpl:async()=>{calls++;f.setNow(T+elapsed);return json(metadata());}});
    assert.equal((await f.reader.read(URL)).reason,'request_timeout');assert.equal(calls,1);
  }
});
test('public book rejects redirects, non-JSON and oversized bodies without arbitrary error details',async()=>{
  for(const response of [new Response('',{status:429}),new Response('{}',{headers:{'content-type':'text/html'}}),
    new Response('x'.repeat(262145),{headers:{'content-type':'application/json'}}),
    {status:200,redirected:true,url:'https://example.invalid',headers:new Headers({'content-type':'application/json'})}]){
    const f=fixture({fetchImpl:async()=>response});assert.equal((await f.reader.read(URL)).status,'unavailable');
  }
});
test('reader outcomes expose only completed status, time and bounded reason without triggering refresh',async t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-reader-summary-')),origin='chrome-extension://'+'a'.repeat(32);
  let calls=0,now=T;
  const server=createServer({extensionId:'a'.repeat(32),logFile:path.join(folder,'records.jsonl'),now:()=>now,
    fetchImpl:async()=>{throw Error('Model calls are forbidden');},publicFetchImpl:async url=>{
      calls++;
      if(url.includes('/prediction-markets/'))return json(metadata());
      if(url.includes('/marketdata/event/'))return json(book(T-5000));
      if(now===T+2000)return json({results:[{id:require('../companion/public-btc.cjs').PAIR_ID,symbol:'BTCUSD',
        mark_price:'90000',updated_at:iso(now)}]});
      if(now>T+2000)return new Response('synthetic-private-canary',{status:502});
      throw Error('synthetic-private-canary');
    }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));assert.equal(path.dirname(fs.realpathSync(folder)),fs.realpathSync(os.tmpdir()));fs.rmSync(folder,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port,headers={Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'};
  const summary=async()=>(await (await fetch(base+'/snapshot',{headers})).json()).publicReaderDiagnostics;
  assert.deepEqual(await summary(),{event:null,spot:null});assert.equal(calls,0);
  await fetch(base+'/public-book',{method:'POST',headers,body:JSON.stringify({sourceUrl:URL})});
  await fetch(base+'/public-btc',{headers});
  assert.deepEqual(await summary(),{event:{at:iso(T),status:'unavailable',reason:'quote_stale'},
    spot:{at:iso(T),status:'unavailable',reason:'request_failed'}});
  assert.equal(calls,3);
  now=T+2000;await fetch(base+'/public-btc',{headers});
  assert.deepEqual((await summary()).spot,{at:iso(now),status:'fresh',reason:null});
  now+=10000;await fetch(base+'/public-btc',{headers});
  assert.deepEqual((await summary()).spot,{at:iso(now),status:'unavailable',reason:'response_invalid'});
  now+=1000;await fetch(base+'/public-btc',{headers});assert.equal(calls,5);
});

test('public book HTTP route enforces origin/header/body scope and never calls a model',async t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-public-book-')),origin='chrome-extension://'+'a'.repeat(32);let calls=0;
  const server=createServer({extensionId:'a'.repeat(32),logFile:path.join(folder,'records.jsonl'),now:()=>T,
    fetchImpl:async()=>{throw Error('Model calls are forbidden');},publicFetchImpl:async url=>{calls++;return json(url.includes('/prediction-markets/')?metadata():book());}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));assert.equal(path.dirname(fs.realpathSync(folder)),fs.realpathSync(os.tmpdir()));fs.rmSync(folder,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port+'/public-book',headers={Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'};
  for(const options of [{headers:{...headers,Origin:'https://unrelated.invalid'}},{headers:{...headers,'X-Market-Observer':'0'}}]){
    assert.ok((await fetch(url,{method:'POST',body:JSON.stringify({sourceUrl:URL}),...options})).status>=400);
  }
  assert.equal(calls,0);
  const invalid=await fetch(url,{method:'POST',headers,body:JSON.stringify({sourceUrl:URL,extra:'unwanted'})});assert.equal(invalid.status,400);assert.equal(calls,0);
  const response=await fetch(url,{method:'POST',headers,body:JSON.stringify({sourceUrl:URL})});assert.equal(response.status,200);assert.equal((await response.json()).status,'fresh');assert.equal(calls,2);
});

for(const change of ['withdrawal','adverse_price','unchanged_heartbeat'])test('newer '+change+' cannot be lost behind hanging metadata and retry',async t=>{
 let warm=false,bookCalls=0,metadataCalls=0;
 const f=fixture({timeoutMs:80,fetchImpl:async url=>{
  if(!warm)return json(url.includes('/prediction-markets/')?metadata():book());
  if(url.includes('/prediction-markets/')){metadataCalls++;return new Promise(()=>{});}
  if(++bookCalls>1)return new Promise(()=>{});
  const value=book(T+900);
  if(change==='withdrawal')value.data[0].data.yes_bid_price=null;
  if(change==='adverse_price')value.data[0].data.yes_bid_price='0.41';
  return json(value);
 }});
 const before=await f.reader.read(URL);assert.equal(before.status,'fresh');
 t.mock.timers.enable({apis:['setTimeout']});warm=true;f.setNow(T+1000);
 const pending=f.reader.read(URL);await new Promise(setImmediate);
 assert.equal(bookCalls,1);assert.equal(metadataCalls,1);
 t.mock.timers.tick(40);await new Promise(setImmediate);
 assert.equal(bookCalls,2);assert.equal(metadataCalls,2);
 t.mock.timers.tick(40);const after=await pending;assert.equal(after.reason,'request_timeout');
 if(change==='unchanged_heartbeat'){
  assert.equal(after.status,'fresh');assert.deepEqual(after.records,before.records);
  assert.equal(after.records[1].value.updatedAt,iso(T-100));
 }else {assert.equal(after.status,'unavailable');assert.deepEqual(after.records,[]);}
 assert.equal(bookCalls,2,'the contradicted first attempt cannot be forgotten by a hanging retry');
});

for(const side of ['yes','no'])for(const change of ['withdrawal','adverse_price'])for(const replay of ['older','equal_conflict'])
test(side+' '+change+' survives a successful '+replay+' retry and later refresh',async()=>{
 let mode='initial',metadataCalls=0,bookCalls=0;
 const changed=()=>{const value=book(T+900);value.data[0].data[side+'_bid_price']=change==='withdrawal'?null:side==='yes'?'0.41':'0.54';return value;};
 const f=fixture({timeoutMs:80,fetchImpl:async url=>{
  if(url.includes('/prediction-markets/')){
   if(mode==='retry'&&++metadataCalls===1)return new Promise(()=>{});
   return json(metadata());
  }
  if(mode==='retry')return json(++bookCalls===1?changed():book(replay==='older'?T-100:T+900));
  if(mode==='later')return json(replay==='older'?book():changed());
  return json(book(mode==='recovered'?T+6900:T-100));
 }});
 const original=await f.reader.read(URL);assert.equal(original.status,'fresh');
 mode='retry';f.setNow(T+1000);const rejected=await f.reader.read(URL);
 assert.equal(rejected.status,'unavailable');assert.equal(rejected.reason,replay==='older'?'source_regressed':'conflicting_quote');
 assert.equal(metadataCalls,2);assert.equal(bookCalls,2);assert.deepEqual(rejected.records,[]);
 mode='later';f.setNow(T+3000);const later=await f.reader.read(URL);
 assert.equal(later.status,'unavailable');assert.equal(later.reason,replay==='older'?'source_regressed':'conflicting_quote');
 mode='recovered';f.setNow(T+7000);const recovered=await f.reader.read(URL);
 assert.equal(recovered.status,'fresh');assert.equal(recovered.records[1].value.book[side.toUpperCase()].bid,side==='yes'?42:55);
 assert.equal(recovered.records[1].value.updatedAt,iso(T+6900));assert.equal(original.records[1].value.updatedAt,iso(T-100));
});

for(const side of ['yes','no'])for(const change of ['withdrawal','adverse_price'])
test(side+' '+change+' remains newer than the cache after both metadata attempts time out',async()=>{
 let mode='initial',bookCalls=0;
 const f=fixture({timeoutMs:80,fetchImpl:async url=>{
  if(url.includes('/prediction-markets/'))return mode==='timeout'?new Promise(()=>{}):json(metadata());
  if(mode==='timeout'){
   if(++bookCalls>1)return new Promise(()=>{});
   const value=book(T+900);value.data[0].data[side+'_bid_price']=change==='withdrawal'?null:side==='yes'?'0.41':'0.54';return json(value);
  }
  return json(book(mode==='recovered'?T+6900:T-100));
 }});
 assert.equal((await f.reader.read(URL)).status,'fresh');
 mode='timeout';f.setNow(T+1000);const timedOut=await f.reader.read(URL);
 assert.equal(timedOut.status,'unavailable');assert.equal(timedOut.reason,'request_timeout');
 mode='replay';f.setNow(T+3000);const replayed=await f.reader.read(URL);
 assert.equal(replayed.status,'unavailable');assert.equal(replayed.reason,'source_regressed');
 mode='recovered';f.setNow(T+7000);assert.equal((await f.reader.read(URL)).status,'fresh');
});

test('late aborted quotes cannot advance evidence beyond a newer completed refresh',async()=>{
 let mode='initial';const late=[];
 const f=fixture({timeoutMs:80,fetchImpl:async url=>{
  if(url.includes('/prediction-markets/'))return json(metadata());
  if(mode==='timeout')return new Promise(resolve=>late.push(()=>resolve(json(book(T+2900)))));
  return json(book(mode==='recovered'?T+1900:T-100));
 }});
 const initial=await f.reader.read(URL);assert.equal(initial.status,'fresh');
 mode='timeout';f.setNow(T+1000);const retained=await f.reader.read(URL);
 assert.equal(retained.status,'fresh');assert.equal(retained.reason,'request_timeout');
 mode='recovered';f.setNow(T+2000);const recovered=await f.reader.read(URL);
 assert.equal(recovered.status,'fresh');assert.equal(recovered.records[1].value.updatedAt,iso(T+1900));
 f.setNow(T+3000);for(const finish of late)finish();await new Promise(resolve=>setImmediate(resolve));
 const repeated=await f.reader.read(URL);assert.equal(repeated.status,'fresh');assert.deepEqual(repeated.records[1],recovered.records[1]);
});

test('instrument evidence has a finite bound without evicting previously observed instruments',async()=>{
 const ids=Array.from({length:9},(_,index)=>String(index+1).padStart(8,'0')+'-1111-4111-8111-111111111111');
 let selected=0,at=T;
 const reader=createPublicBookReader({now:()=>at,fetchImpl:async url=>{
  if(url.includes('/prediction-markets/')){const value=metadata();value.event.eventContracts[0].id=ids[selected];return json(value);}
  const value=book(at-100);value.data[0].data.instrument_id=new globalThis.URL(url).searchParams.get('ids');return json(value);
 }});
 for(selected=0;selected<8;selected++){at=T+selected*1000;assert.equal((await reader.read(URL)).status,'fresh');}
 at=T+8000;const rejected=await reader.read(URL);assert.equal(rejected.status,'unavailable');assert.equal(rejected.reason,'network_identity_unverified');
 selected=0;at=T+10000;const recovered=await reader.read(URL);
 assert.equal(recovered.status,'fresh');assert.equal(recovered.records[1].value.instrumentId,ids[0]);
});

test('clock reversal cannot make rejected quote evidence older than a replay',async()=>{
 let mode='initial';
 const f=fixture({timeoutMs:80,fetchImpl:async url=>{
  if(url.includes('/prediction-markets/'))return mode==='timeout'?new Promise(()=>{}):json(metadata());
  const value=book(mode==='timeout'?T+900:mode==='recovered'?T+6900:T-100);
  if(mode==='timeout')value.data[0].data.yes_bid_price=null;
  return json(value);
 }});
 assert.equal((await f.reader.read(URL)).status,'fresh');
 mode='timeout';f.setNow(T+1000);assert.equal((await f.reader.read(URL)).status,'unavailable');
 mode='replay';f.setNow(T);assert.equal((await f.reader.read(URL)).status,'unavailable');
 f.setNow(T+3000);const rejected=await f.reader.read(URL);assert.equal(rejected.status,'unavailable');assert.equal(rejected.reason,'source_regressed');
 mode='recovered';f.setNow(T+7000);assert.equal((await f.reader.read(URL)).status,'fresh');
});
