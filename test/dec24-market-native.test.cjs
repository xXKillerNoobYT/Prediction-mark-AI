'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const Feed=require('../extension/public-quote-feed.js');
const Records=require('../extension/public-records.js');
const Proof=require('../extension/public-settlement-proof.js');
const Proposals=require('../extension/proposals.js');

// No live navigation, orders or user data. Exercise innerText and element visibility
// in a real browser, including a countdown between the range and the market name.
test('split market pairs four independent public prices in Edge without granting a ticket',async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.PMAI_TEST_EDGE==='1'?{channel:'msedge'}:{})});
  try{
    const page=await browser.newPage({offline:true});
    const now=Date.parse('2026-12-24T23:10:00Z');
    await page.clock.setFixedTime(now);
    const eventId='11111111-1111-4111-8111-111111111111',id='22222222-2222-4222-8222-222222222222';
    const name='BTC 15 min · 6:00–6:15 PM EST',symbol='BTC15M-26DEC241815-15';
    const slug='btc-15-min-6-00-pm-6-15-pm-est-dec-24-2026';
    const url='https://robinhood.com/events/'+slug+'?source=prediction_hub_card';
    const question='Will BTC be at or above the $49,032.55 target price at the end of the 15-minute window (6:00 PM - 6:15 PM EST)?';
    const index="The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI).";
    const rule="Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:15 PM EST on Thursday, December 24, 2026.";
    const metadata={event:{id:eventId,name,state:'ARSENAL_EVENT_STATE_ACTIVE',urlSlugs:[slug],
      longDescription:[question,index,rule].join(' '),eventContracts:{'0':{id,eventId,symbol,displayShortName:'$49,032.55 or above',
        floorStrikeValue:'49032.55',openDate:'2026-12-24T23:00:00Z',exchange:'EXCHANGE_SOURCE_ROTHERA',tradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'}}}};
    const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'inactive',
      yes_bid_price:'0.93',yes_ask_price:'0.94',no_bid_price:'0.06',no_ask_price:'0.07',updated_at:new Date(now-750).toISOString()}}]};
    const publicBook={status:'fresh',records:[]};
    for(const [path,body] of [['prediction-markets/v1/events/'+slug,metadata],['marketdata/event/contract/quotes/v1/?ids='+id,book]]){
      publicBook.records.push(...Feed.sanitizeResponse(Feed.classifyRequest('https://api.robinhood.com/'+path),body,new Date(now-500).toISOString()));
    }
    const html=`<meta charset="utf-8"><title>${name} | Robinhood</title>
      <main><header><span>6:00–6:15 PM EST</span><time>5:00</time><h1>BTC 15 min</h1></header>
      <div><span>Target price</span> <span>$49,032.55</span></div>
      <div id="source"><span>Source:</span> <a>BRTI</a></div>
      <section><h2>Select a contract</h2><div role="tab"><span>$49,032.55 or above</span> <span>94¢</span></div></section>
      <section><header><h2>About<button aria-label="Event contracts FAQ">ⓘ</button></h2></header>
      <p>${question} ${index.replace('Real Time Index (RTI).','<a>Real Time Index (RTI)</a> .')}</p><p>${rule}</p></section></main>
      <form><p>Target price: $49,032.55</p><button>Up · 94¢</button><button>Down · 7¢</button>
      <label>Buy In<select><option>Contracts</option></select></label><label>Contracts<input value="0"></label>
      <label>Limit Price Bid 93¢ · Ask 94¢<input value="94¢"></label><button>Review order</button></form>`;
    await page.route('**/*',route=>route.request().url()===url?route.fulfill({contentType:'text/html',body:html}):route.abort());
    await page.goto(url);
    await page.evaluate(()=>{
      window.interactions=0;
      for(const type of ['click','input','submit'])document.addEventListener(type,()=>window.interactions++,true);
      globalThis.chrome??={};
      chrome.storage={local:{get:async()=>({enabled:false})},onChanged:{addListener(){}}};
      chrome.runtime={onMessage:{addListener(){}},sendMessage:async()=>true};
    });
    for(const file of ['market','public-records','public-quote-feed','order-sizing','auto-policy','ticket','content']){
      await page.addScriptTag({path:require.resolve('../extension/'+file+'.js')});
    }
    const read=()=>page.evaluate(book=>inspect(null,false,{publicBook:book}),publicBook);
    const check=async()=>{
      const result=await read();
      assert.equal(result.diagnostics.titleCheck,'split_heading');
      assert.deepEqual(result.observation.pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',93,94],['NO',6,7]]);
      assert.equal(result.observation.selectedSide,null);
      assert.equal(result.observation.pairs.some(p=>p.quoteEvidence.nativeTicketQuote),false);
      const verified=await page.evaluate(observation=>Ticket.create({document,location,documentId:'fixture',
        readPublic:()=>({enabled:true,observation})}).read(1).ticket.verified,result.observation);
      assert.equal(verified,false);
      return result.observation;
    };
    const inactive=await check();
    publicBook.records.find(row=>row.type==='quote').value.state='active';
    const o=await check(),at=o.observedAt;
    const binding={roundKey:o.roundKey,sourceUrl:o.sourceUrl,contractFingerprint:Records.contractFingerprint(o)};
    assert.equal(Proof.captureIdentity(o,binding,now)?.eventId,eventId);
    const spot={price:'$49,144.98',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
    const observation=Records.sanitizeObservation({...o,acquisition:{status:'paired',generation:'fixture',cycleId:1,
      capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0}});
    assert.equal(Records.snapshot(observation,spot,false,'recording',now).liveUsable,true);
    const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'WAIT',
      strength:7,probabilityYes:.64,roundKey:o.roundKey,contractFingerprint:binding.contractFingerprint,
      inputAsOf:at,inputObservation:{...observation,spotContext:spot},expiresAt:new Date(now+30000).toISOString()};
    const args={forecast,observation,spot,running:true,threshold:7};
    const publicOnly=Records.sanitizeObservation({...inactive,acquisition:observation.acquisition});
    const review={...args,observation:publicOnly,forecast:{...forecast,inputObservation:{...publicOnly,spotContext:spot}}};
    for(const side of ['YES','NO']){
      const [card]=Proposals.ratings(review,now).sides[side];
      assert.ok(Number.isInteger(card.strength),side+' inactive advisory');
      assert.equal(card.quoteStateVerified,false);assert.equal(card.eligible,false);
      assert.equal(card.syncEligible,false);assert.equal(card.limits,null);
      assert.deepEqual(card.advisoryPrices,side==='YES'
        ?{minimumCents:57,recommendedCents:58,maximumCents:59}
        :{minimumCents:6,recommendedCents:7,maximumCents:31});
      const gate=Proposals.entryDecision(card,1,now);
      assert.equal(gate.eligible,false);assert.equal(gate.limitCents,null);
      assert.equal(Proposals.ratings(review,now+5000).sides[side][0].advisoryPrices,null);
      assert.equal(Proposals.ratings({...review,running:false},now).sides[side][0].advisoryPrices,null);
      const costlier=Proposals.ratings({...review,settlementFeeCents:5},now).sides[side][0];
      assert.equal(costlier.advisoryPrices.maximumCents,side==='YES'?56:28);
      const noMargin=Proposals.ratings({...review,settlementFeeCents:61},now).sides[side][0];
      assert.equal(noMargin.advisoryPrices,null);assert.equal(noMargin.advisoryPriceReason,'no_positive_limit');
      const invalid=Proposals.ratings({...review,settlementFeeCents:-1},now).sides[side][0];
      assert.equal(invalid.advisoryPrices,null);assert.equal(invalid.advisoryPriceReason,'fees');
      assert.equal(Proposals.ratings(review,now+5000).sides[side][0].strength,null);
      assert.equal(Proposals.ratings({...review,running:false},now).sides[side][0].strength,null);
    }
    const ratings=Proposals.ratings(args,now),expired=Proposals.ratings(args,now+5000);
    for(const side of ['YES','NO']){
      const [card]=ratings.sides[side];
      assert.ok(Number.isInteger(card.strength),side+' advisory EV');
      assert.equal(card.eligible,false);
      assert.equal(card.syncEligible,false);
      assert.equal(expired.sides[side][0].strength,null);
    }
    await page.evaluate(()=>{
      document.getElementById('source').innerHTML='Source: <a>BRTI</a>';
      document.querySelector('time').textContent='4:59';
    });
    await check();
    assert.deepEqual((await read()).eventIndex,{status:'missing'});
    const chart=async markup=>{
      await page.evaluate(html=>{
        document.querySelectorAll('main .sample').forEach(node=>node.remove());
        document.querySelector('main header').insertAdjacentHTML('afterend',html);
      },markup);
      return read();
    };
    const bare='<div class="sample"><span>$49,743.09</span></div>';
    const wrapped='<div class="sample"><span><strong>$49,743.09</strong></span></div>';
    const currency='<div class="sample"><span>$</span><span>49,743.09</span></div>';
    for(const markup of [bare,'<div class="sample">$49,743.09</div>',wrapped,currency]){
      const result=await chart(markup);
      assert.deepEqual(result.eventIndex,{status:'observed',usd:49743.09});
      assert.equal(result.observation.selectedSide,null);
      assert.equal('eventIndex' in result.observation,false);
      await check();
    }
    for(const markup of [bare+bare,bare.replace('49,743','49,74'),bare.replace('49,743.09','49,743'),
      wrapped.replace('<strong>','<strong hidden>'),wrapped.replace('<strong>','<strong role="button">'),
      wrapped.replace('<strong>','<strong aria-label="Other amount">'),currency.replace('$</span><span>49,','$49</span><span>'),
      currency.replace('<span>49','<span style="opacity:0">49'),currency.replace('49,743.09','$49,743.09'),
      bare.replace('<span>','<span aria-label="Account value">'),bare.replace('<span>','<span style="opacity:0">'),
      bare.replace('<div','<div role="tooltip"'),bare.replace('<span>','<span tabindex="0">'),
      bare.replace('<span>','<span>Bid '),bare.replace('$49,743.09','Up · 94¢'),bare+'<div class="sample">Other</div>']){
      const result=await chart(markup);
      assert.equal(result.eventIndex.usd,undefined,markup);
      assert.equal(result.observation.pairs.length,2);
    }
    const current='<div class="sample"><span>Current price</span> <span>$49,100.23</span></div>';
    for(const label of ['Current price','Current BTC price','Current BRTI price']){
      const result=await chart(current.replace('Current price',label));
      assert.deepEqual(result.eventIndex,{status:'observed',usd:49100.23});
      assert.equal(result.observation.selectedSide,null);
      assert.equal('eventIndex' in result.observation,false);
    }
    for(const [markup,status] of [
      [current+current,'ambiguous'],[current.replace('49,100','49,10'),'ambiguous'],
      [current.replace('Current price','Up · 94¢'),'missing'],[current.replace('Current price','Dotted line'),'missing'],
      [current.replace('<div','<div hidden'),'missing'],[current.replace('<div','<div style="opacity:0"'),'missing'],
      [current.replace(' <span>$',' <span style="visibility:hidden">$'),'ambiguous'],
      [current.replace('$49,100.23','94¢'),'ambiguous'],[current+'<div class="sample">Unrelated</div>','ambiguous'],
      [current.replace('<div','<div role="button"'),'missing']
    ]){
      const result=await chart(markup);
      assert.deepEqual(result.eventIndex,{status},markup);
      assert.equal(result.observation.pairs.length,2);
    }
    await chart(current);
    // Simulate a re-render in the same document, with no URL or feed change.
    await page.evaluate(()=>{
      const card=document.querySelector('main [role="tab"]');
      card.after(card.cloneNode(true));
    });
    const cold=await page.evaluate(()=>inspect(null,false,null,true));
    assert.equal(cold.diagnostics.headingReason,'card_multiple');
    assert.equal(cold.identityObservation,undefined);
    const duplicate=await check();
    assert.equal(duplicate.exchangeContractId,id);
    for(const change of ['extra','missing','inactive','stale','wrong']){
      const payload=structuredClone(publicBook);
      const event=payload.records.find(r=>r.type==='event').value;
      const quote=payload.records.find(r=>r.type==='quote').value;
      if(change==='extra')event.eventContracts.push({...event.eventContracts[0],id:eventId,displayShortName:'$50,000.00 or above',floorStrikeValue:'50000.00'});
      if(change==='missing')quote.book.NO.ask=null;
      if(change==='inactive')event.state='ARSENAL_EVENT_STATE_INACTIVE';
      if(change==='stale')quote.updatedAt=new Date(now-5000).toISOString();
      if(change==='wrong')quote.instrumentId=eventId;
      const failed=await page.evaluate(book=>inspect(null,false,{publicBook:book}),payload);
      assert.equal(failed.observation,undefined,change);
      assert.equal(failed.diagnostics.phase,'title_guard',change);
    }
    for(const change of ['target','direction','instrument','label','region','third']){
      await page.evaluate(({change,eventId})=>{
        const [first,second]=document.querySelectorAll('main [role="tab"]');
        const row=first.cloneNode(true);
        second.replaceWith(row);
        if(change==='target')row.firstElementChild.textContent='$49,032.56 or above';
        if(change==='direction')row.firstElementChild.textContent='$49,032.55 or below';
        if(change==='instrument')row.dataset.instrumentId=eventId;
        if(change==='label')row.setAttribute('aria-label','$49,032.55 or below');
        if(change==='region')document.querySelector('main').append(row);
        if(change==='third')row.after(row.cloneNode(true));
      },{change,eventId});
      const failed=await read();
      assert.equal(failed.diagnostics.headingReason,'card_multiple',change);
      assert.equal(failed.observation,undefined);
      await page.evaluate(()=>{
        const [first,...rest]=document.querySelectorAll('main [role="tab"]');
        rest.forEach(row=>row.remove());first.after(first.cloneNode(true));
      });
    }
    await page.evaluate(()=>document.querySelector('main [role="tab"]').remove());
    await check();
    assert.equal((await read()).diagnostics.headingReason,undefined);
    // Simulate document signals without focusing a user window or a ticket.
    await page.evaluate(()=>{
      Object.defineProperties(document,{hidden:{value:true},visibilityState:{value:'hidden'},hasFocus:{value:()=>false}});
      window.focus=()=>{window.interactions++;};
    });
    await chart(wrapped);
    const end=Date.parse('2026-12-24T23:15:00Z');
    await page.clock.setFixedTime(end-500);
    const absent=await page.evaluate(()=>inspect(null,false,{}));
    assert.equal(absent.diagnostics.publicFeedReason,'reader_unavailable');
    assert.equal(absent.observation,undefined);
    const late=structuredClone(publicBook);
    for(const row of late.records)row.receivedAt=new Date(end-700).toISOString();
    const lateQuote=late.records.find(r=>r.type==='quote').value;
    lateQuote.updatedAt=new Date(end-900).toISOString();
    const nearCutoff=()=>page.evaluate(book=>inspect(null,false,{publicBook:book}),late);
    for(const side of ['YES','NO'])for(const field of ['bid','ask']){
      const price=lateQuote.book[side][field];
      lateQuote.book[side][field]=null;
      const partial=await nearCutoff();
      assert.equal(partial.diagnostics.publicFeedReason,'quote_missing');
      assert.equal(partial.observation,undefined);
      assert.equal(partial.eventIndex,undefined);
      lateQuote.book[side][field]=price;
    }
    const final=await nearCutoff();
    assert.deepEqual(final.eventIndex,{status:'observed',usd:49743.09});
    assert.equal(final.observation.selectedSide,null);
    assert.deepEqual(final.observation.pairs.map(p=>[p.side,p.bid,p.ask,p.observedAt]),[
      ['YES',93,94,lateQuote.updatedAt],['NO',6,7,lateQuote.updatedAt]]);
    assert.equal(final.observation.pairs.some(p=>p.quoteEvidence.nativeTicketQuote),false);
    await page.clock.setFixedTime(end);
    assert.equal((await nearCutoff()).observation,undefined);
    await page.clock.setFixedTime(now);
    await page.evaluate(()=>document.querySelector('main h2 button').setAttribute('aria-label','Wrong contract'));
    assert.equal((await read()).eventIndex,undefined);
    assert.equal((await read()).observation,undefined);
    assert.equal(await page.evaluate(()=>window.interactions),0);
  }finally{await browser.close();}
});
