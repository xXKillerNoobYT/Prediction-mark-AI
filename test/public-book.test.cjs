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
  f.setNow(T+1000);const duplicate=await f.reader.read(URL);assert.equal(duplicate.records[1].receivedAt,first.records[1].receivedAt);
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
  for(const mutate of [f=>f.quote.data[0].data.no_ask_price=null,f=>f.meta.event.urlSlugs=[],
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
