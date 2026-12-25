'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const Feed=require('../extension/public-quote-feed.js');

test('reads the displayed BRTI index as the split market price animates',async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.PMAI_TEST_EDGE==='1'?{channel:'msedge'}:{})});
  try{
    const page=await browser.newPage({offline:true});
    const now='2026-12-25T07:23:25Z',stamp='2026-12-25T07:23:24.500Z';
    const id='11111111-1111-4111-8111-111111111111',eventId='22222222-2222-4222-8222-222222222222';
    const slug='btc-15-min-2-15-am-2-30-am-est-dec-25-2026',symbol='BTC15M-26DEC250230-30';
    const name='BTC 15 min · 2:15–2:30 AM EST';
    const terms="Will BTC be at or above the $49,754.55 target price at the end of the 15-minute window (2:15 AM - 2:30 AM EST)? The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 2:30 AM EST on Friday, December 25, 2026.";
    const metadata={event:{id:eventId,name,urlSlugs:[slug],state:'ARSENAL_EVENT_STATE_ACTIVE',longDescription:terms,
      eventContracts:{0:{id,eventId,symbol,displayShortName:'$49,754.55 or above',floorStrikeValue:'49754.55',
        openDate:'2026-12-25T07:15:00Z',exchange:'EXCHANGE_SOURCE_ROTHERA',tradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'}}}};
    const quote={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'inactive',
      yes_bid_price:'0.41',yes_ask_price:'0.42',no_bid_price:'0.58',no_ask_price:'0.59',updated_at:stamp}}]};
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
      chrome.storage={local:{get:async()=>({enabled:false})},onChanged:{addListener(){}}};
      chrome.runtime={onMessage:{addListener(){}},sendMessage:async()=>true};
    });
    for(const file of ['market','public-records','public-quote-feed','content']){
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
    const first=price('$49,743.09');
    const read=markup=>page.evaluate(({markup,publicBook,terms})=>{
      document.querySelector('main').innerHTML=
        '<div><span>2:15–2:30 AM EST</span><time>6:35</time><h2>BTC 15 min</h2>'+markup+'</div>'
        +'<section><h2>Select a contract</h2><div role="tab"><span>$49,754.55 or above</span></div></section>'
        +'<section><h2>About</h2><p>'+terms+'</p></section>';
      return inspect(null,false,{publicBook});
    },{markup,publicBook,terms});

    for(const [label,usd,rolling] of [['$49,743.09',49743.09,'19$8.'],['$49,745.12',49745.12,'09.45'],
      ['$49,742.98',49742.98,'8$012']]){
      const result=await read(price(label,label,label,rolling)+summary);
      assert.equal(result.diagnostics.titleCheck,'split_heading');
      assert.deepEqual(result.eventIndex,{status:'observed',usd});
      assert.equal(result.observation.selectedSide,null);
      assert.deepEqual(result.observation.pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',41,42],['NO',58,59]]);
    }
    for(const markup of [
      price('$49,743.09','$49,744.09')+summary,
      price('$49,743.09','$49,743.09','$49,744.09')+summary,
      price('$49,743.0')+summary,
      price('$49,743.09','$49,743.09','$49,743.09','<span aria-label="Ask">8</span>')+summary,
      first.replace('style="visibility:hidden"','style="opacity:0"')+summary,
      first.replace('<span>4</span>','<span style="opacity:0">4</span>')+summary,
      first.replace('<span>4</span>','<span role="tooltip">4</span>')+summary,
      first.replace('<span>4</span>','<span data-testid="PortfolioValue">4</span>')+summary,
      first.replace('<span><span','<span role="tooltip"><span')+summary,
      first.replace('aria-live="off"','aria-live="polite"')+summary,
      first+first+summary,
      first+summary+'<div>$49,700.00</div>',
      first+summary.replace('www.cfbenchmarks.com','example.com')
    ]){
      const result=await read(markup);
      assert.equal(result.eventIndex?.usd,undefined,markup);
      assert.equal(result.observation.pairs.length,2,markup);
    }
    for(const markup of [first+summary.replace('49,754','49,753'),first+summary.replace('>BRTI','>Other')]){
      const result=await read(markup);
      assert.equal(result.eventIndex,undefined,markup);
      assert.equal(result.observation,undefined,markup);
    }
  }finally{await browser.close();}
});
