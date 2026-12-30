'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const Feed=require('../extension/public-quote-feed.js');

test('only the visible public chart supplies an index under a nested split heading',async()=>{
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
    const header='<header><span>2:15–2:30 AM EST</span><time>6:35</time><h1>BTC 15 min</h1></header>';
    const amount='<div>$49,743.09</div>';
    const group='<div role="group" aria-label="$49,743.09"><span>$</span><span>49,743.09</span></div>';
    const target='<div><span>Target price</span> <span>$49,754.55</span></div>';
    const source='<div>Source: <a>BRTI</a></div>';
    const footer='<div>-0.023%</div><section><h2>Select a contract</h2><div role="tab"><span>$49,754.55 or above</span></div></section><section><h2>About</h2><p>'+terms+'</p></section>';
    const read=markup=>page.evaluate(({markup,publicBook})=>{
      document.querySelector('main').innerHTML=markup;
      return inspect(null,false,{publicBook});
    },{markup:header+markup+footer,publicBook});
    for(const markup of [amount+target+source,group+target+source,
      '<div><div><span><strong>'+amount+'</strong></span></div></div>'+target+source,
      '<div>'+amount+target+source+'</div>',amount+'<div>'+target+source+'</div>',
      '<div>'+group+target+'</div>'+source,
      group+target+source.replace('</a>','<svg aria-hidden="true" width="8" height="8"></svg></a>'),
      '<div><div>'+group+'</div><div>'+target+source+'</div></div>']){
      const result=await read(markup);
      assert.equal(result.diagnostics.titleCheck,'split_heading',markup);
      assert.deepEqual(result.eventIndex,{status:'observed',usd:49743.09},markup);
      assert.equal(result.observation.selectedSide,null);
      assert.deepEqual(result.observation.pairs.map(p=>[p.side,p.ask]),[['YES',42],['NO',59]]);
      assert.equal(result.observation.pairs.some(p=>p.quoteEvidence.nativeTicketQuote),false);
    }
    for(const markup of [
      '<div role="tooltip">'+amount+'</div>',amount.replace('<div>','<div data-testid="PortfolioValue">'),
      '<div>Spot price '+amount+'</div>','<div>42¢</div>','<div>Up · $49,743.09</div>',amount+amount,
      group.replace('49,743.09','49,754.55'),group.replace('<span>$','<span hidden>$'),
      group.replace('<span>$','<span aria-label="$49,743.09">$'),
      '<div role="tab">'+amount+'</div>',amount+'Ask',amount+'<div>42¢</div>',
      '<div aria-label="Ask">'+amount+'</div>','<div><button>'+amount+'</button></div>',
      '<div><span>$49</span><span>743.09</span></div>','<div>'+amount+'<span hidden>$42.00</span></div>'
    ]){
      const result=await read(markup+target+source);
      assert.equal(result.eventIndex?.usd,undefined,markup);
      assert.equal(result.observation.pairs.length,2,markup);
    }
    for(const markup of [amount+target+source.replace('<a>','<a role="tooltip">'),
      amount+target.replace('<span>$','<span style="opacity:0">$')+source]){
      const result=await read(markup);
      assert.equal(result.eventIndex?.usd,undefined,markup);
    }
    for(const markup of [amount+target,amount+target+source.replace('BRTI','Other'),
      amount+target.replace('49,754','49,753')+source,amount+target+source+source]){
      const result=await read(markup);
      assert.equal(result.observation,undefined);
      assert.equal(result.eventIndex,undefined);
    }
  }finally{await browser.close();}
});
