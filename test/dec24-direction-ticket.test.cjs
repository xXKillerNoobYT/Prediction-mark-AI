'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');

test('observed Up and Down controls provide no ticket side, even with a verified public title and matching target',async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.PMAI_TEST_EDGE==='1'?{channel:'msedge'}:{})});
  try{
    const page=await browser.newPage({offline:true});
    await page.route('**/*',r=>r.abort());
    await page.setContent(`<!doctype html><title>BTC 15 min · 6:00–6:15 PM EST</title>
      <header><div>6:00–6:15 PM EST</div><h1>BTC 15 min</h1></header>
      <div>Target price <span>$49,032.55</span></div><div>Source: BRTI</div>
      <button aria-pressed="true">$49,032.55 or above</button>
      <section><h2>About <i aria-label="Information"></i></h2>
        <p>Will BTC be at or above the $49,032.55 target price at the end of the 15-minute window (6:00 PM - 6:15 PM EST)?</p>
        <p>The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI).
        Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:15 PM EST on Thursday, December 24, 2026.</p>
      </section>
      <form><h2>Target price: $49,032.55</h2>
        <button type="button" aria-pressed="true">Up · 94¢</button><button type="button">Down · 7¢</button>
        <label>Buy In <select><option>Contracts</option></select></label>
        <label>Contracts <input value="0"></label>
        <label>Limit Price Bid 93¢ · Ask 94¢ <input value="94¢"></label>
        <label>Time in force <select><option>Good till date</option></select></label>
        <div>Est. Cost</div><span>$0.00 commission and fees</span><p>Payout if Up is correct</p>
        <button type="button">Review order</button>
      </form>`);
    for(const file of ['market','public-records','order-sizing','auto-policy','ticket'])
      await page.addScriptTag({path:require.resolve('../extension/'+file+'.js')});
    const result=await page.evaluate(async()=>{
      const title=document.title,terms=Market.parseAbout([...document.querySelectorAll('section p')].map(p=>p.innerText).join(' '),title,null);
      const location=new URL('https://robinhood.com/events/btc-15-min-6-00-pm-6-15-pm-est-dec-24-2026?source=prediction_hub_card');
      const sourceUrl=location.origin+location.pathname,observedAt='2026-12-24T23:01:00.000Z';
      const roundKey=Market.roundKey(terms.window,terms.threshold,sourceUrl);
      const observation={title,terms,window:terms.window,sourceUrl,roundKey,observedAt,selectedSide:null,conflicts:[],
        pairs:[{side:'YES',bid:93,ask:94},{side:'NO',bid:6,ask:7}].map(p=>({...p,threshold:terms.threshold,condition:'or above',observedAt}))};
      const adapter=Ticket.create({document,location,documentId:'fixture',now:()=>Date.parse(observedAt),
        readPublic:()=>({enabled:true,observation,collectorCommandId:1})});
      const events=[],checks=[];
      for(const type of ['click','input','change','submit'])document.addEventListener(type,e=>{events.push(type);e.preventDefault();},true);
      for(const layout of ['original','canonical','accessible','accessible canonical']){
        if(layout==='accessible'){
          document.querySelector('header').innerHTML='<div>6:00–6:15 PM EST</div><span>3:45</span><h1>BTC 15 min</h1><div role="group" aria-label="Live price"></div>';
          document.querySelector('section h2').innerHTML='About <button type="button">Event contracts FAQ</button>';
          const form=document.querySelector('form'),[up,down]=form.querySelectorAll('button');
          up.textContent='Up · 96¢';down.textContent='Down · 5¢';
          const [buy,,limit,tif]=form.querySelectorAll('label');
          buy.outerHTML='<button type="button" role="combobox" aria-label="Buy In" aria-valuetext="Contracts">Contracts</button>';
          tif.outerHTML='<button type="button" role="combobox" aria-label="Time in force" aria-valuetext="Good till date">Good till date</button>';
          limit.innerHTML='Limit Price Bid 95¢ · Ask 96¢ <button type="button" aria-label="bid and ask limit price detail"></button><input aria-label="Limit Price Bid 95¢ · Ask 96¢ bid and ask limit price detail" value="96¢">';
          form.querySelector('p').innerHTML='<span>Payout if</span> <span>Up</span> <span>is correct</span>';
          observation.pairs[0].bid=95;observation.pairs[0].ask=96;
          observation.pairs[1].bid=4;observation.pairs[1].ask=5;
        }
        if(layout.endsWith('canonical'))document.querySelector('header').innerHTML='<h1>'+title+'</h1>';
        const snapshot=adapter.read(1);
        const refused=[];
        for(const side of ['YES','NO'])for(const action of ['BUY','CLOSE']){
          const prep=await adapter.prepare({side,action,mode:action,roundKey,quantity:1,limits:{recommendedCents:37}},1);
          refused.push(prep.verified===false);
        }
        checks.push([snapshot.ticket.verified,snapshot.ticket.reason,snapshot.binding?.side??null,
          adapter.readReview(1,'BUY').verified,refused.every(Boolean)]);
      }
      return {checks,events,values:[...document.querySelectorAll('input')].map(i=>i.value)};
    });
    assert.deepEqual(result,{checks:[[false,'current_market_not_verified',null,false,true],
      [false,'ticket_contract_identity',null,false,true],[false,'current_market_not_verified',null,false,true],
      [false,'contracts_or_limit_price_label',null,false,true]],events:[],values:['0','96¢']});
  }finally{await browser.close();}
});
