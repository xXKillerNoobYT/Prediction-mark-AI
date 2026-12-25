'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const Feed=require('../extension/public-quote-feed.js');
test('split market ticket requires independent explicit identity on the current paired book',async()=>{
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
    const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'active',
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
      for(const type of ['click','input','change','submit'])document.addEventListener(type,()=>window.interactions++,true);
      globalThis.chrome??={};
      chrome.storage={local:{get:async()=>({enabled:false})},onChanged:{addListener(){}}};
      chrome.runtime={onMessage:{addListener(){}},sendMessage:async()=>true};
    });
    for(const file of ['market','public-records','public-quote-feed','order-sizing','auto-policy','ticket','content']){
      await page.addScriptTag({path:require.resolve('../extension/'+file+'.js')});
    }
    const result=await page.evaluate(async publicBook=>{
      const captured=await inspect(null,false,{publicBook});
      const o=captured.observation,at=o.observedAt;
      const spot={price:'$49,144.98',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
      const observation=PublicRecords.sanitizeObservation({...o,acquisition:{status:'paired',generation:'fixture',cycleId:1,
        capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0}});
      const original=document.body.innerHTML,originalTitle=document.title,base=Date.now();
      function read(label,change=()=>{}){
        document.body.innerHTML=original;
        document.title=originalTitle;
        const form=document.querySelector('form');
        if(label)form.innerHTML='<h2>'+label+' · $49,032.55 or above</h2>'+
          '<button type="button" role="tab" aria-selected="true">Buy '+label+'</button>'+
          '<label>Buy In <select><option>Contracts</option></select></label>'+
          '<label>Contracts <input value="1"></label><label>Limit Price <input value="37¢"></label>'+
          '<label>Time in force <select><option>Good till date</option></select></label>'+
          '<button type="button">Review order</button>';
        const env={enabled:true,observation:structuredClone(observation),collectorCommandId:1,spot,now:base,location:new URL(location.href)};
        change(env.observation,form,env);
        const adapter=Ticket.create({document,location:env.location,documentId:'fixture',now:()=>env.now,readPublic:()=>env});
        const account=adapter.readAccount(1),snapshot=adapter.read(1);
        return [snapshot.ticket.verified,snapshot.binding?.side??null,snapshot.ticket.quantity??null,snapshot.ticket.limitCents??null,
          !!account.binding,account.position.state,account.orders.state,adapter.readReview(1,'BUY').verified];
      }
      function route(o,env,key){
        env.location.pathname='/events/'+key;
        o.sourceUrl=env.location.origin+env.location.pathname;
        o.eventId=key;
        o.roundKey=Market.roundKey(o.window,o.terms.threshold,o.sourceUrl);
        for(const pair of o.pairs)Object.assign(pair.quoteEvidence,{sourceUrl:o.sourceUrl,roundKey:o.roundKey});
      }
      const failures={
        sideLabel:(_o,f)=>f.querySelector('button').setAttribute('aria-label','Buy No'),
        modeLabel:(_o,f)=>f.querySelector('button').setAttribute('aria-label','Close'),
        sideReference:(_o,f)=>reference(f,'Buy No'),
        modeReference:(_o,f)=>reference(f,'Close'),
        twoNames:(_o,f)=>{reference(f,'Close');f.querySelector('button').setAttribute('aria-label','Buy Yes');},
        duplicateId:(_o,f)=>{reference(f,'Buy Yes');f.insertAdjacentHTML('beforeend','<span id="action-label">Buy Yes</span>');},
        hiddenReference:(_o,f)=>{reference(f,'Buy Yes');f.querySelector('#action-label').style.opacity='0';},
        nestedReference:(_o,f)=>reference(f,'Buy <span aria-label="No">Yes</span>'),
        conflictingSelected:(_o,f)=>f.querySelector('button').setAttribute('aria-pressed','false'),
        missingReference:(_o,f)=>f.querySelector('button').setAttribute('aria-labelledby','missing'),
        hiddenTarget:(_o,f)=>f.querySelector('h2').style.opacity='0',
        hiddenTargetPart:(_o,f)=>f.querySelector('h2').innerHTML='Yes · <span style="opacity:0">$49,032.55</span> or above',
        hiddenActionPart:(_o,f)=>f.querySelector('button').innerHTML='Buy <span style="opacity:0">Yes</span>',
        conflictingTarget:(_o,f)=>f.querySelector('h2').setAttribute('aria-label','No · $49,032.55 or above'),
        hiddenBuyIn:(_o,f)=>f.querySelector('select').style.opacity='0',
        hiddenUnitLabel:(_o,f)=>f.querySelector('label').innerHTML='<span style="opacity:0">Buy In</span> <select><option>Contracts</option></select>',
        hiddenUnitValue:(_o,f)=>f.querySelector('label').outerHTML='<button role="combobox" aria-label="Buy In"><span style="opacity:0">Contracts</span></button>',
        hiddenDuration:(_o,f)=>f.querySelectorAll('select')[1].style.visibility='hidden',
        ariaHiddenDuration:(_o,f)=>f.querySelectorAll('select')[1].setAttribute('aria-hidden','true'),
        hiddenContracts:(_o,f)=>f.querySelector('label').style.opacity='0',
        conflictingValue:(_o,f)=>f.querySelector('select').setAttribute('aria-valuetext','Dollars'),
        conflictingOption:(_o,f)=>f.querySelector('option').setAttribute('aria-label','Dollars'),
        conflictingDuration:(_o,f)=>f.querySelectorAll('select')[1].setAttribute('aria-valuetext','Good for day'),
        conflictingUnitName:(_o,f)=>{f.querySelector('select').setAttribute('aria-label','Buy In');f.querySelector('label').firstChild.textContent='Sell In';},
        conflictingCountName:(_o,f)=>{const input=f.querySelector('input');input.setAttribute('aria-label','Contracts');input.setAttribute('aria-labelledby','money');f.insertAdjacentHTML('beforeend','<span id="money">Price</span>');},
        stopped:(_o,_f,e)=>e.enabled=false,
        stale:(_o,_f,e)=>e.now+=5000,
        expired:(_o,_f,e)=>e.now=Date.parse(o.window.end),
        spot:(_o,_f,e)=>e.spot=null,
        inactive:o=>o.pairs[0].quoteEvidence.quoteState='inactive',
        missingAsk:o=>o.pairs[1].ask=null,
        foreignVenue:o=>o.pairs[0].quoteEvidence.eventId='33333333-3333-4333-8333-333333333333',
        foreignSymbol:o=>o.pairs[0].quoteEvidence.symbol='BTC15M-26DEC241830-30',
        foreignInstrument:o=>o.exchangeContractId='33333333-3333-4333-8333-333333333333',
        wrongEvent:o=>o.eventId='other',
        wrongCardId:()=>document.querySelector('[role=tab]').dataset.instrumentId='other',
        wrongTicketId:(_o,f)=>f.dataset.eventId='other',
        wrongBookSource:o=>o.pairs[0].quoteEvidence.sourceUrl='https://robinhood.com/events/other',
        tradability:o=>delete o.pairs[1].quoteEvidence.contractTradability,
        metadata:o=>o.pairs[1].quoteEvidence.metadataReceivedAt='2026-12-24T23:04:59Z',
        quoteLabel:(_o,f)=>f.querySelectorAll('label')[2].firstChild.textContent='Limit Price Bid 92¢ · Ask 95¢ ',
        amount:(_o,f)=>f.querySelector('input').value='$1',
        inactiveSide:(_o,f)=>f.querySelector('button').disabled=true,
        wrongFAQ:()=>document.querySelector('main h2 button').setAttribute('aria-label','Other market'),
        obscuredRange:()=>document.querySelector('main header span').style.opacity='0',
        conflictingHeading:()=>document.querySelector('main').insertAdjacentHTML('afterbegin','<h2>BTC 15 min</h2>'),
        conflict:o=>o.conflicts.push('Conflicting quotes for one side'),
        route:(_o,_f,e)=>e.location.pathname='/events/other',
        uuid:(o,_f,e)=>route(o,e,'33333333-3333-4333-8333-333333333333'),
        alias:(o,_f,e)=>route(o,e,'btc-15-min-6-00-pm-6-15-pm-est-dec-23-2026'),
        missingProof:o=>delete o.pairs[0].quoteEvidence,
        replacedReview:(_o,f)=>f.innerHTML='<h2>Review order</h2><h3>Yes · $49,032.55 or above</h3><button>Submit order</button>',
        query:(_o,_f,e)=>e.location.search='?source=other',
        fragment:(_o,_f,e)=>e.location.hash='other',
        suffix:()=>document.title+=' stale',
        timezone:()=>document.title=document.title.replace('EST','EDT'),
        range:()=>document.querySelector('main header span').textContent='6:15–6:30 PM EST',
        duplicate:()=>document.querySelector('main').insertAdjacentHTML('afterbegin','<h1>BTC 15 min</h1>'),
        hiddenHeading:()=>document.querySelector('h1').hidden=true,
        target:()=>document.querySelector('main div span+span').textContent='$49,032.54',
        source:()=>document.querySelector('#source a').textContent='Other',
        card:()=>document.querySelector('[role=tab] span').textContent='$49,032.55 or below',
        about:()=>document.querySelector('main p').textContent='Will BTC be above the target?',
        missingAbout:()=>document.querySelector('main section:last-child').hidden=true,
        cutoff:()=>document.querySelector('main p+p').textContent='Contracts resolve before 6:30 PM EST.',
        wrongSide:(_o,f)=>f.querySelector('button').textContent='Buy No',
        wrongTarget:(_o,f)=>f.querySelector('h2').textContent='Yes · $49,032.54 or above',
        missingUnits:(_o,f)=>f.querySelector('select').remove(),
        dollars:(_o,f)=>f.querySelector('option').textContent='Dollars',
        price:(_o,f)=>f.querySelectorAll('input')[1].value='37',
        hidden:(_o,f)=>f.hidden=true,
        mixed:(_o,f)=>f.insertAdjacentHTML('beforeend','<button>Up · 94¢</button>'),
        duplicateForm:(_o,f)=>f.after(f.cloneNode(true))
      };
      function reference(form,name){
        form.insertAdjacentHTML('beforeend','<span id="action-label">'+name+'</span>');
        form.querySelector('button').setAttribute('aria-labelledby','action-label');
      }
      const names=read('No',(_o,f)=>{reference(f,'Buy No');f.querySelector('button').setAttribute('aria-label','Buy No');});
      const rejected=Object.entries(failures).map(([name,change])=>[name,read('Yes',change)]);
      rejected.push(['noSideMismatch',read('No',(_o,f)=>reference(f,'Buy Yes'))]);
      const combo=read('No',(_o,f)=>f.querySelector('label').outerHTML='<button role="combobox" aria-label="Buy In"><span>Contracts</span></button>');
      const quoteLabel=read('Yes',(_o,f)=>f.querySelectorAll('label')[2].firstChild.textContent='Limit Price Bid 93¢ · Ask 94¢ ');
      const uuid=read('No',(o,_f,e)=>route(o,e,o.pairs[0].quoteEvidence.eventId));
      return {titleCheck:captured.diagnostics.titleCheck,upDown:read(null),yes:read('Yes'),no:read('No'),uuid,names,combo,quoteLabel,rejected,interactions:window.interactions};
    },publicBook);
    assert.equal(result.titleCheck,'split_heading');
    assert.equal(result.interactions,0);
    const locked=[false,null,null,null,false,'unknown','unknown',false];
    assert.deepEqual(result.upDown,locked);
    assert.deepEqual(result.yes,[true,'YES',1,37,true,'unknown','unknown',false]);
    assert.deepEqual(result.no,[true,'NO',1,37,true,'unknown','unknown',false]);
    assert.deepEqual(result.quoteLabel,result.yes);
    assert.deepEqual(result.uuid,result.no);
    assert.deepEqual(result.names,result.no);
    assert.deepEqual(result.combo,result.no);
    assert.deepEqual(result.rejected.filter(([,value])=>JSON.stringify(value)!==JSON.stringify(locked)).map(([name])=>name),[]);
  }finally{await browser.close();}
});
