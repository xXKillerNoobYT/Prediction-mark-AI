'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const Feed=require('../extension/public-quote-feed.js');

test('emits only a chart checkpoint from the final second of a verified partial split book',async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.PMAI_TEST_EDGE==='1'?{channel:'msedge'}:{})});
  try{
    const page=await browser.newPage({offline:true});
    const now='2026-12-25T07:29:59Z',stamp='2026-12-25T07:29:58.500Z';
    const id='11111111-1111-4111-8111-111111111111',eventId='22222222-2222-4222-8222-222222222222';
    const slug='btc-15-min-2-15-am-2-30-am-est-dec-25-2026',symbol='BTC15M-26DEC250230-30';
    const name='BTC 15 min · 2:15–2:30 AM EST';
    const terms="Will BTC be at or above the $49,754.55 target price at the end of the 15-minute window (2:15 AM - 2:30 AM EST)? The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 2:30 AM EST on Friday, December 25, 2026.";
    const metadata={event:{id:eventId,name,urlSlugs:[slug],state:'ARSENAL_EVENT_STATE_ACTIVE',longDescription:terms,
      eventContracts:{0:{id,eventId,symbol,displayShortName:'$49,754.55 or above',floorStrikeValue:'49754.55',
        openDate:'2026-12-25T07:15:00Z',exchange:'EXCHANGE_SOURCE_ROTHERA',tradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'}}}};
    const quote={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'inactive',
      yes_bid_price:'0.98',yes_ask_price:'0.99',no_bid_price:'0.02',no_ask_price:null,updated_at:stamp}}]};
    const publicBook={status:'fresh',records:[]};
    for(const [path,body] of [['prediction-markets/v1/events/'+slug,metadata],['marketdata/event/contract/quotes/v1/?ids='+id,quote]]){
      publicBook.records.push(...Feed.sanitizeResponse(Feed.classifyRequest('https://api.robinhood.com/'+path),body,stamp));
    }
    const url='https://robinhood.com/events/'+slug;
    await page.clock.setFixedTime(new Date(now));
    await page.route('**/*',r=>r.request().url()===url?r.fulfill({contentType:'text/html',body:
      '<meta charset="utf-8"><title>'+name+' | Robinhood</title><main></main><form><button>Up · 42¢</button><button>Down · 59¢</button></form>'}):r.abort());
    await page.goto(url);
    await page.evaluate(()=>{
      globalThis.chrome??={};
      chrome.storage={local:{get:async()=>({enabled:window.fixtureEnabled===true,collectorCommandId:7}),set:async()=>{}},onChanged:{addListener(){}}};
      chrome.runtime={id:'fixture',onMessage:{addListener(fn){window.receive=fn;}},sendMessage:async message=>{window.sent.push(message.type);return true;}};
      window.sent=[];
    });
    for(const file of ['market','public-records','public-quote-feed','collector-policy','content']){
      await page.addScriptTag({path:require.resolve('../extension/'+file+'.js')});
    }
    const target='<div><span>Target price</span> <span>$49,754.55</span></div>';
    const source='<span>Source: <a href="https://www.cfbenchmarks.com/data/indices/BRTI">BRTI</a></span>';
    const summary='<div>'+target+source+'</div>';
    const digits=value=>[...value].map(d=>'<span>'+d+'</span>').join('');
    const price=(label,shown=label,copy=label,rolling='19$8.')=>
      '<span><span aria-atomic="true" aria-live="off" aria-label="'+label+'">'
      +'<div aria-hidden="true"><div><div><div>'+digits(shown)+'</div></div>'
      +'<div style="visibility:hidden"><div>'+digits(copy)+'</div></div></div>'
      +'<div aria-hidden="true"><div>'+rolling+'</div></div></div></span></span>';
    const run=(markup,change)=>page.evaluate(async({markup,publicBook,terms,change})=>{
      document.querySelector('main').innerHTML=
        '<div><span>2:15–2:30 AM EST</span><time>0:01</time><h2>BTC 15 min</h2>'+markup+'</div>'
        +'<section><h2>Select a contract</h2><div role="tab"><span>$49,754.55 or above</span></div></section>'
        +'<section><h2>About</h2><p>'+terms+'</p></section>';
      const bookQuote=publicBook.records.find(r=>r.type==='quote').value;
      const bookEvent=publicBook.records.find(r=>r.type==='event').value;
      if(change==='empty')for(const row of Object.values(bookQuote.book))row.bid=row.ask=null;
      if(change==='emptySide')bookQuote.book.NO.bid=null;
      if(change==='complete')bookQuote.book.NO.ask=2;
      if(change==='stale')bookQuote.updatedAt='2026-12-25T07:29:50Z';
      if(change==='wrong')bookQuote.instrumentId='33333333-3333-4333-8333-333333333333';
      if(change==='inactive')bookEvent.state='ARSENAL_EVENT_STATE_INACTIVE';
      if(change==='untradable')bookEvent.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE';
      if(change==='duplicate')document.querySelector('[role="tab"]').after(document.querySelector('[role="tab"]').cloneNode(true));
      window.fixtureEnabled=true;
      const message={type:'capturePair',generation:'fixture',cycleId:3,expiresAt:Date.now()+1500,publicBook};
      return new Promise(resolve=>window.receive(message,{id:'fixture'},resolve));
    },{markup,publicBook,terms,change});
    const chart=price('$49,743.09')+summary;
    for(const variant of [null,'emptySide']){
      const result=await run(chart,variant);
      assert.deepEqual([result.status,result.kind,result.generation,result.cycleId,result.sourceUrl,result.observation],
        ['incomplete','event','fixture',3,url,null]);
      assert.deepEqual(result.eventIndex,{status:'observed',usd:49743.09});
      assert.equal(result.readAt,new Date(now).toISOString());
      const o=result.chartObservation;
      assert.equal(o.sourceHealth.lastReadAt,result.readAt);
      assert.equal(o.observedAt,result.readAt);
      assert.equal(o.selectedSide,null);
      assert.deepEqual(o.pairs.map(p=>[p.side,p.bid,p.ask,p.quoteEvidence.eventId,p.quoteEvidence.instrumentId]),
        [['YES',98,99,eventId,id],['NO',variant===null?2:null,null,eventId,id]]);
    }
    for(const [markup,reason] of [[chart,'empty'],[chart,'stale'],[chart,'wrong'],[chart,'inactive'],[chart,'untradable'],
      [chart,'duplicate'],[summary,null],['<div>$49,743.09</div>'+summary,null],
      [chart.replace('aria-label="$49,743.09"','aria-label="$49,743.08"'),null]]){
      const result=await run(markup,reason);
      assert.equal(result.status,'incomplete',reason);
      assert.equal(result.observation,null,reason);
      assert.equal(result.chartObservation,undefined,reason);
      assert.equal(result.eventIndex,undefined,reason);
    }
    const full=await run(chart,'complete');
    assert.equal(full.status,'captured');
    assert.deepEqual(full.eventIndex,{status:'observed',usd:49743.09});
    assert.equal(full.chartObservation,undefined);
    assert.equal(full.observation.pairs.length,2);
    await page.clock.setFixedTime(new Date('2026-12-25T07:30:00Z'));
    const expired=await run(chart,null);
    assert.equal(expired.status,'incomplete');
    assert.equal(expired.chartObservation,undefined);
    assert.equal(await page.evaluate(()=>sent.includes('observation')),false);
  }finally{await browser.close();}
});
