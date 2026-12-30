'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const Feed=require('../extension/public-quote-feed.js');

test('corroborates only a verified current split-form quote on an inactive public book',async()=>{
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
    for(const file of ['market','public-records','public-quote-feed','order-sizing','ticket','content']){
      await page.addScriptTag({path:require.resolve('../extension/'+file+'.js')});
    }
    const market='<header><span>2:15–2:30 AM EST</span><time>6:35</time><h2>BTC 15 min</h2></header>'
      +'<div><span>Target price</span> <span>$49,754.55</span></div><span>Source: <a>BRTI</a></span>'
      +'<section><h2>Select a contract</h2><div role="tab"><span>$49,754.55 or above</span></div></section>'
      +'<section><h2>About</h2><p>'+terms+'</p></section>';
    const row=(id,label,control)=>'<div><label id="'+id+'">'+label+'</label><div>'+control+'</div></div>';
    const combo=(id,value)=>'<button type="button" role="combobox" aria-expanded="false" aria-labelledby="'+id+'">'+value+'</button>';
    const input=(id,placeholder)=>'<input type="text" inputmode="numeric" aria-labelledby="'+id+'" placeholder="'+placeholder+'">';
    const entry=(side,bid,ask)=>'<div><div><span>Target price:</span> $49,754.55</div>'
      +'<button type="button">Up · 42¢</button><button type="button">Down · 59¢</button><div>'
      +row('unit','Buy In',combo('unit','Contracts'))+row('qty','Contracts',input('qty','1'))
      +row('price','<span>Limit Price<span style="display:block">Bid '+bid+'¢ · Ask '+ask+'¢</span></span> '
        +'<button type="button" aria-label="bid and ask limit price detail"></button>',input('price','50¢'))
      +row('tif','Time in force',combo('tif','Good till date'))+'</div>'
      +'<div><span id="payout">Payout if '+side+' is correct</span></div><button type="submit">Review order</button></div>';
    await page.evaluate(market=>{
      document.querySelector('main').innerHTML=market;
      globalThis.interactions=0;
      for(const type of ['click','submit','input','change'])document.addEventListener(type,()=>++interactions,true);
    },market);
    const read=(html,bridge=null,changeBook=null)=>page.evaluate(({html,bridge,book,changeBook})=>{
      const form=document.querySelector('form');
      form.innerHTML=html;
      for(const field of form.querySelectorAll('input')){
        Object.defineProperty(field,'value',{get(){throw new Error('capture read a private value');}});
      }
      globalThis.PublicQuoteBridge=bridge?{read(o,at,feed){
        const evidence={...feed.evidence,kind:'public-marketdata',quoteState:'active',domCorroboratedSide:o.pairs[0].side};
        const pairs=feed.pairs.map(pair=>({...pair}));
        if(bridge==='conflict')pairs[1].ask-=1;
        if(bridge==='older')evidence.sourceUpdatedAt=new Date(Date.parse(evidence.sourceUpdatedAt)-1).toISOString();
        if(bridge==='unavailable')return {status:'unavailable',reason:'conflicting_quote'};
        return {status:'verified',evidence,pairs};
      }}:undefined;
      const bookQuote=book.records.find(record=>record.type==='quote').value;
      const bookEvent=book.records.find(record=>record.type==='event').value;
      if(changeBook==='stale')bookQuote.updatedAt='2026-12-25T07:23:10Z';
      if(changeBook==='wrongInstrument')bookQuote.instrumentId='33333333-3333-4333-8333-333333333333';
      if(changeBook==='inactiveEvent')bookEvent.state='ARSENAL_EVENT_STATE_INACTIVE';
      if(changeBook==='untradable')bookEvent.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE';
      return inspect(null,false,{publicBook:book});
    },{html,bridge,book:publicBook,changeBook});
    const up=entry('Up',41,42),down=entry('Down',58,59);
    const assertPaired=result=>{
      assert.equal(result.diagnostics.titleCheck,'split_heading');
      assert.equal(result.observation.selectedSide,null);
      assert.deepEqual(result.observation.pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',41,42],['NO',58,59]]);
      assert.equal(result.observation.pairs.every(p=>p.provenance==='companion-public-book'
        &&p.quoteEvidence.quoteState==='inactive'),true);
    };
    for(const [html,side,bid,ask,bridge] of [[up,'YES',41,42,null],[down,'NO',58,59,null],[up,'YES',41,42,'agree']]){
      const result=await read(html,bridge);
      assertPaired(result);
      assert.deepEqual(result.observation.pairs.map(p=>p.quoteEvidence.nativeTicketQuote).filter(Boolean),
        [{side,bid,ask,observedAt:new Date(now).toISOString(),roundKey:result.observation.roundKey,instrumentId:id}]);
    }
    for(const [html,bridge] of [
      ['',null],['<button type="button">Up · 42¢</button><button type="button">Down · 59¢</button>',null],
      [up.replace('Bid 41','Bid 40'),null],[up.replace('Down · 59','Down · 58'),null],
      [up.replace('if Up','if Down'),null],[up.replace('49,754','49,753'),null],
      [up.replace('id="payout"','id="payout" hidden'),null],
      [up.replace('aria-labelledby="price"','aria-labelledby="qty"'),null],
      [up.replace('>Contracts</button>','>Dollars</button>'),null],
      [up.replace('>Good till date</button>','>Good for day</button>'),null],
      [up,'conflict'],[up,'older'],[up,'unavailable']
    ]){
      const result=await read(html,bridge);
      assertPaired(result);
      assert.equal(result.observation.pairs.some(p=>p.quoteEvidence.nativeTicketQuote),false,html+' '+bridge);
    }
    for(const reason of ['stale','wrongInstrument','inactiveEvent','untradable']){
      const result=await read(up,null,reason);
      assert.equal(result.observation,undefined,reason);
      assert.equal(result.diagnostics.titleCheck,'book_unverified',reason);
    }
    assert.equal(await page.evaluate(()=>interactions),0);
  }finally{await browser.close();}
});
