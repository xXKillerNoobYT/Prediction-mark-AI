'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const Feed=require('../extension/public-quote-feed.js');
async function withSplitPage(run,{isolated=false}={}){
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
    function init(){
      window.interactions=0;
      for(const type of ['click','input','change','submit'])document.addEventListener(type,()=>window.interactions++,true);
      globalThis.chrome??={};
      chrome.storage={local:{get:async()=>({enabled:false})},onChanged:{addListener(){}}};
      chrome.runtime={id:'fixture',onMessage:{addListener(fn){window.receive=fn;}},sendMessage:async()=>true};
    }
    const scripts=require('../extension/manifest.json').content_scripts.find(s=>s.js.includes('content.js')).js;
    if(isolated){
      // Run the actual content scripts outside the page's JS realm. The
      // disposable offline page receives no run, book, or extension API.
      return await run(page,publicBook,now,init,scripts);
    }
    await page.evaluate(init);
    for(const file of ['public-quote-feed.js',...scripts]){
      await page.addScriptTag({path:require.resolve('../extension/'+file)});
    }
    await run(page,publicBook);
  }finally{await browser.close();}
}
test('split market ticket requires independent explicit identity on the current paired book',()=>withSplitPage(async(page,publicBook)=>{
    const result=await page.evaluate(async publicBook=>{
      const captured=await inspect(null,false,{publicBook});
      const o=captured.observation,at=o.observedAt;
      const spot={price:'$49,144.98',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
      const observation=PublicRecords.mergeObservations(null,{...o,spotContext:spot,acquisition:{status:'paired',generation:'fixture',cycleId:1,
        capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0}});
      const original=document.body.innerHTML,originalTitle=document.title,base=Date.now();
      function setup(label,change=()=>{}){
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
        return env;
      }
      const reasons={};
      function read(label,change,name){
        const env=setup(label,change);
        const adapter=Ticket.create({document,location:env.location,documentId:'fixture',now:()=>env.now,readPublic:()=>env});
        const account=adapter.readAccount(1),snapshot=adapter.read(1);
        if(name)reasons[name]=snapshot.ticket.identityReason;
        return [snapshot.ticket.verified,snapshot.binding?.side??null,snapshot.ticket.quantity??null,snapshot.ticket.limitCents??null,
          !!account.binding,account.position.state,account.orders.state,adapter.readReview(1,'BUY').verified];
      }
      async function privateRead(label,change){
        const env=setup(label,change);
        chrome.storage.local.get=async keys=>JSON.parse(JSON.stringify(Object.fromEntries(keys.map(k=>[k,env[k]]))));
        const message={type:'privateTicket',event:'READ',tabId:1,commandId:1,expiresAt:base+1500};
        const reply=await new Promise(resolve=>window.receive(message,{id:chrome.runtime.id},resolve));
        const {ticket,binding}=reply.snapshot;
        return [ticket.verified,ticket.reason,ticket.identityReason??null,binding?.side??null,ticket.quantity??null,ticket.limitCents??null];
      }
      function detail(side,mutate=()=>{}){
        return (_o,f)=>{
          const quote=side==='Yes'?'Limit Price Bid 93¢ · Ask 94¢':'Limit Price Bid 6¢ · Ask 7¢';
          const caption=f.querySelectorAll('label')[2];
          caption.htmlFor='limit';
          caption.innerHTML=quote+' <button type="button" aria-label="bid and ask limit price detail"></button>'+
            '<input id="limit" aria-label="'+quote+' bid and ask limit price detail" value="37¢">';
          mutate(caption,caption.querySelector('button'),caption.querySelector('input'));
        };
      }
      const privateReads=[await privateRead('Yes'),await privateRead('No'),await privateRead('Yes',detail('Yes')),
        await privateRead('No',detail('No')),await privateRead('No',detail('No',(_c,_b,i)=>i.removeAttribute('aria-label'))),
        await privateRead(null)];
      function route(o,env,key){
        env.location.pathname='/events/'+key;
        o.sourceUrl=env.location.origin+env.location.pathname;
        o.eventId=key;
        o.roundKey=Market.roundKey(o.window,o.terms.threshold,o.sourceUrl);
        for(const pair of o.pairs)Object.assign(pair.quoteEvidence,{sourceUrl:o.sourceUrl,roundKey:o.roundKey});
      }
      const failures={
        detailUnlinked:detail('Yes',c=>c.removeAttribute('for')),
        detailMissing:detail('Yes',(_c,b)=>b.remove()),
        detailHidden:detail('Yes',(_c,b)=>b.style.opacity='0'),
        detailDisabled:detail('Yes',(_c,b)=>b.disabled=true),
        detailSubmit:detail('Yes',(_c,b)=>b.type='submit'),
        detailConflict:detail('Yes',(_c,b)=>b.setAttribute('aria-label','Buy No')),
        detailAria:detail('Yes',(_c,_b,i)=>i.setAttribute('aria-label',i.getAttribute('aria-label').replace('94¢','95¢'))),
        detailStale:detail('No'),
        detailDuplicate:detail('Yes',(_c,b)=>b.after(b.cloneNode(true))),
        detailUnit:detail('Yes',(_c,_b,i)=>i.value='37'),
        terms:o=>o.terms=null,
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
        detachedBuyIn:(_o,f)=>f.querySelector('select').setAttribute('form','unrelated'),
        detachedTif:(_o,f)=>f.querySelectorAll('select')[1].setAttribute('form','unrelated'),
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
      const rejected=Object.entries(failures).map(([name,change])=>[name,read('Yes',change,name)]);
      rejected.push(['noSideMismatch',read('No',(_o,f)=>reference(f,'Buy Yes'))]);
      const combo=read('No',(_o,f)=>f.querySelector('label').outerHTML='<button role="combobox" aria-label="Buy In"><span>Contracts</span></button>');
      const custom=read('No',(_o,f)=>f.querySelector('label').outerHTML='<div role="combobox" aria-label="Buy In"><span>Contracts</span></div>');
      const quoteLabel=read('Yes',(_o,f)=>f.querySelectorAll('label')[2].firstChild.textContent='Limit Price Bid 93¢ · Ask 94¢ ');
      const uuid=read('No',(o,_f,e)=>route(o,e,o.pairs[0].quoteEvidence.eventId));
      return {titleCheck:captured.diagnostics.titleCheck,upDown:read(null),yes:read('Yes'),no:read('No'),uuid,names,combo,custom,quoteLabel,rejected,privateReads,reasons,interactions:window.interactions};
    },publicBook);
    assert.equal(result.titleCheck,'split_heading');
    assert.equal(result.interactions,0);
    const yes=[true,null,null,'YES',1,37],no=[true,null,null,'NO',1,37];
    assert.deepEqual(result.privateReads,[yes,no,yes,no,no,[false,'current_market_not_verified','split_direction_only',null,null,null]]);
    const expected={stopped:'market_disabled',terms:'market_terms',route:'market_route',expired:'market_window',duplicate:'market_heading',
      suffix:'split_heading',duplicateForm:'split_form',wrongTarget:'split_target',amount:'split_fields',dollars:'split_units',
      mixed:'split_action',detailStale:'split_quote',spot:'split_book',source:'split_summary',about:'split_about',wrongTicketId:'split_venue'};
    for(const [name,reason] of Object.entries(expected))assert.equal(result.reasons[name],reason,name);
    assert.deepEqual(new Set(Object.values(result.reasons)),new Set(Object.values(expected)));
    const locked=[false,null,null,null,false,'unknown','unknown',false];
    assert.deepEqual(result.upDown,locked);
    assert.deepEqual(result.yes,[true,'YES',1,37,true,'unknown','unknown',false]);
    assert.deepEqual(result.no,[true,'NO',1,37,true,'unknown','unknown',false]);
    assert.deepEqual(result.quoteLabel,result.yes);
    assert.deepEqual(result.uuid,result.no);
    assert.deepEqual(result.names,result.no);
    assert.deepEqual(result.combo,result.no);
    assert.deepEqual(result.custom,result.no);
    assert.deepEqual(result.rejected.filter(([,value])=>JSON.stringify(value)!==JSON.stringify(locked)).map(([name])=>name),[]);
}));

test('split secondary heading preserves public scan and verified private READ on the same market',()=>withSplitPage(async(page,feed)=>{
  await page.addScriptTag({path:require.resolve('../extension/proposals.js')});
  const result=await page.evaluate(splitChecks,{feed,headings:true});
  assert.deepEqual(result.rejected,[]);
  assert.equal(result.interactions,0);
}));

test('split adjacent labels, empty controls and explicit payout support only guarded Review',()=>withSplitPage(async(page,feed)=>{
  await page.addScriptTag({path:require.resolve('../extension/proposals.js')});
  const result=await page.evaluate(splitChecks,{feed,adjacent:true});
  assert.deepEqual(result.rejected,[]);
  assert.equal(result.final,0);
}));

test('split inactive book requires a current independent native quote throughout Review',()=>withSplitPage(async(page,feed)=>{
  await page.addScriptTag({path:require.resolve('../extension/proposals.js')});
  const result=await page.evaluate(splitChecks,{feed,adjacent:true,inactive:true});
  assert.deepEqual(result.rejected,[]);
  assert.equal(result.syntheticSubmits,8);
}));

for(const inactive of [false,true]){
  test('split submit-type Review is passive for either mode with '+(inactive?'inactive':'active')+' quotes',()=>withSplitPage(async(page,feed)=>{
    await page.addScriptTag({path:require.resolve('../extension/proposals.js')});
    const result=await page.evaluate(splitChecks,{feed,adjacent:true,inactive,passive:true});
    assert.deepEqual(result.rejected,[]);
  }));
}

async function splitChecks({feed,receipts,auto=false,headings=false,adjacent=false,inactive=false,passive=false}){
    const original=document.body.innerHTML,now=Date.now(),results=[],clicked=[];
    document.addEventListener('click',e=>clicked.push(e.target.innerText),true);
    const names={YES:'Up',NO:'Down'};
    async function setup(side,initial=side,explicit=false,armed=auto,{ask=39,minimum=5,fee=2,reserve=2,heading,lists=false,mutate}={}){
      document.body.innerHTML=original;
      if(heading||adjacent)document.querySelector('main h1').outerHTML=heading||'<h2>BTC 15 min</h2>';
      const prices=feed.records.find(r=>r.type==='quote').value.book;
      prices[side]={bid:ask-1,ask};prices[side==='YES'?'NO':'YES']={bid:100-ask,ask:101-ask};
      const form=document.querySelector('form'),label=side==='YES'?'Yes':'No';
      const buttons=['YES','NO'].map(key=>'<button type="button" id="'+key+'">'+names[key]+' · '+prices[key].ask+'¢</button>');
      form.innerHTML=(explicit?'<h2>'+label+' · $49,032.55 or above</h2><button type="button" role="tab" aria-selected="true">Buy '+label+'</button>':
        '<h2>Target price: $49,032.55</h2>'+buttons.join(''))+
        '<button role="combobox" type="button" aria-label="Buy In" aria-valuetext="Contracts">Contracts</button>'+
        '<label>Contracts <input value="0"></label><label for="limit"><span></span> '+
        '<button type="button" aria-label="bid and ask limit price detail"></button><input id="limit" value="'+ask+'¢"></label>'+
        '<button role="combobox" type="button" aria-label="Time in force">Good till date</button>'+
        '<p></p><button type="button" id="review">Review order</button>';
      function select(key){
        const quote='Limit Price Bid '+prices[key].bid+'¢ · Ask '+prices[key].ask+'¢';
        if(adjacent){
          // The visible label separates the words, raw textContent does not.
          form.querySelector('#pr span').innerHTML='Limit Price<span style="display:block">'+quote.slice('Limit Price '.length)+'</span>';
          form.querySelector('#payout').textContent='Payout if '+names[key]+' is correct';
          return;
        }
        form.querySelector('label span').textContent=quote;
        form.querySelector('#limit').setAttribute('aria-label',quote+' bid and ask limit price detail');
        if(explicit)return;
        for(const name of ['YES','NO'])form.querySelector('#'+name).setAttribute('aria-pressed',String(key===name));
        form.querySelector('p').innerHTML='<span>Payout if</span> <span>'+names[key]+'</span> <span>is correct</span>';
      }
      if(adjacent){
        const row=(id,caption,control)=>'<div><label id="'+id+'">'+caption+'</label><div>'+control+'</div></div>';
        const combo=(id,value)=>'<button type="button" role="combobox" aria-expanded="false" aria-labelledby="'+id+'">'+value+'</button>';
        const input=(id,value)=>'<input type="text" inputmode="numeric" aria-labelledby="'+id+'" aria-describedby="hint" placeholder="'+value+'">';
        form.innerHTML='<div><div><span>Target price:</span> $49,032.55</div>'+
          buttons.map(b=>b.replace('</button>','<svg></svg></button>')).join('')+'<div>'+
          row('unit','Buy In',combo('unit','Contracts'))+row('qty','Contracts',input('qty','1'))+
          row('pr','<span></span> <button type="button" aria-label="bid and ask limit price detail" aria-describedby="hint"></button>',input('pr','50¢'))+
          row('tif','Time in force',combo('tif','Good till date'))+'</div>'+
          '<span id="hint" hidden>Details</span><div><span id="payout"></span></div><button type="'+(passive?'submit':'button')+'" id="review">Review order</button></div>';
        if(lists)for(const key of ['unit','tif']){
          const control=form.querySelector('[aria-labelledby="'+key+'"]');
          control.id='button-'+key;
          control.setAttribute('aria-haspopup','listbox');
          control.setAttribute('aria-controls','list-'+key);
          document.body.insertAdjacentHTML('beforeend','<ul hidden id="list-'+key+'" role="listbox" tabindex="-1" aria-labelledby="'+key+'">'+
            '<li role="option" aria-selected="true">'+control.innerText+'</li><li role="option" aria-selected="false">Other</li></ul>');
          if(lists==='collapsed'){
            const list=document.getElementById('list-'+key);
            list.hidden=false;
            list.style.display='none';
            list.firstElementChild.setAttribute('aria-selected','false');
            if(key==='tif')list.firstElementChild.textContent='Different option label';
            if(list.hasAttribute('hidden')||list.getClientRects().length)throw Error('expected collapsed list');
          }
        }
      }
      select(initial);
      if(!explicit)for(const key of ['YES','NO'])form.querySelector('#'+key).onclick=()=>select(key);
      if(inactive){
        const quote=feed.records.find(r=>r.type==='quote').value;
        Object.assign(quote,{state:'inactive',bidVenueTimestamp:quote.updatedAt,askVenueTimestamp:quote.updatedAt});
      }
      mutate?.(form,feed);
      const {observation:o,diagnostics}=await inspect(null,false,{publicBook:feed});
      if(!o)return {form,diagnostics};
      const at=o.observedAt;
      const spot={price:'$49,144.98',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
      const observation=PublicRecords.sanitizeObservation({...o,spotContext:spot,acquisition:{
        status:'paired',generation:'fixture',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0}});
      const env={enabled:true,jevRunning:true,safetyState:'healthy',collectorCommandId:1,observation,spot,now};
      const adapter=Ticket.create({document,location,documentId:'fixture',now:()=>env.now,readPublic:()=>env,readExecutionBook:()=>book});
      const fp=PublicRecords.contractFingerprint(observation);
      const book={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',state:'ready',reason:null,
        validatedAt:now,ledgerId:'fixture',revision:1,budget:{availableDeclaredCents:500},activeRun:{runId:'manual-1',mode:'manual',closedAt:null,maxContractsPerCycle:1,
          maxPriceCents:99,quantitySettingsFingerprint:OrderSizing.fingerprint()},currentRound:{roundKey:o.roundKey,contractFingerprint:fp,
          ownPosition:{state:'none'},ownOrders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0}}};
      if(armed){
        Object.assign(book.activeRun,{mode:'auto',runId:'auto-1'});
        book.autoEntry={mode:'auto',runId:book.activeRun.runId,minRating:minimum};
      }
      const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:side,strength:8,
        probabilityYes:side==='YES'?.6:.4,roundKey:o.roundKey,contractFingerprint:fp,inputAsOf:at,
        inputObservation:observation,expiresAt:new Date(now+4000).toISOString()};
      const proposal=Proposals.build({observation,forecast,spot,running:true,jevRunning:true,entry:{state:'none',hold:false},
        privateContext:adapter.read(1),executionBook:book,tabId:1,collectorCommandId:1,settlementFeeCents:reserve,
        entryMode:armed?'auto':'manual',threshold:armed?1:9},now).sides[side][0];
      function review(){
        const name=explicit?label:names[side];
        const values={Contract:o.title,Side:name,Action:'Buy',Contracts:'1','Limit price':ask+'¢',Fees:fee+'¢','Time in force':'Good till date',Expiration:'December 24, 2026 6:15 PM EST'};
        form.innerHTML='<h2>Review order</h2><h3>'+name+' · $49,032.55 or above</h3><dl>'+
          Object.entries(values).map(([k,v])=>'<dt>'+k+'</dt><dd>'+v+'</dd>').join('')+'</dl><button type="button">Submit order</button>';
      }
      if(!adjacent)form.querySelector('#review').onclick=review;
      const controller=OrderController.create({adapter,now:()=>env.now,readExecutionBook:()=>book});
      return {form,env,adapter,controller,proposal,review,book,diagnostics};
    }
    const rejected=[];
    if(passive){
      for(const side of ['YES','NO'])for(const armed of [false,true]){
        const initial=side==='YES'?'NO':'YES';
        const {form,env,adapter,controller,proposal}=await setup(side,initial,false,armed,{lists:'collapsed'});
        const submit=form.querySelector('#review');
        let before=window.interactions;
        let handlerCalls=0;
        // A page click handler could dispatch without a browser submit event.
        submit.onclick=()=>handlerCalls++;
        form.onsubmit=e=>{e.preventDefault();handlerCalls++;};
        chrome.storage.local.get=async keys=>structuredClone(Object.fromEntries(keys.map(k=>[k,env[k]])));
        const request={type:'privateTicket',event:'READ',tabId:1,commandId:1,expiresAt:now+1500};
        const {snapshot:s}=await new Promise(resolve=>window.receive(request,{id:chrome.runtime.id},resolve));
        if(!s.ticket.verified||s.ticket.reviewOnlyUnverified!==true||s.binding?.side!==initial||!s.liveUsable
          ||inactive&&(!proposal.initialBuyQuoteProof||!env.observation.pairs.some(row=>row.quoteEvidence?.nativeTicketQuote)))
          rejected.push([inactive,side,armed,'passive evidence',s.ticket]);
        const local=adapter.read(1);
        delete local.ticket.reviewOnlyUnverified;
        if(adapter.write({quantity:1,limitCents:39},local,()=>true))rejected.push([inactive,side,armed,'direct write']);
        const direct=await adapter.prepare(proposal,1);
        const through=await controller.prepare(proposal,1);
        if(direct.verified||direct.reason!=='review_control_unavailable'||through.kind==='REVIEW_READY'||handlerCalls
          ||window.interactions!==before||submit.type!=='submit'||[...form.querySelectorAll('input')].some(input=>input.value))
          rejected.push([inactive,side,armed,'mutation',direct.reason,through.reason,handlerCalls,window.interactions-before]);
        before=window.interactions;
        submit.type='button';
        const beforeChange=adapter.read(1);
        if(!beforeChange.ticket.verified||beforeChange.ticket.reviewOnlyUnverified!==undefined)
          rejected.push([inactive,side,armed,'non-submit reclassification']);
        submit.type='submit';
        if(adapter.write({quantity:1,limitCents:39},beforeChange,()=>true)||window.interactions!==before)
          rejected.push([inactive,side,armed,'write with old non-submit snapshot']);
        env.jevRunning=false;
        await adapter.prepare(proposal,1);
        if(window.interactions!==before)rejected.push([inactive,side,armed,'Stop']);
      }
      return {rejected};
    }
    if(inactive){
      let syntheticSubmits=0;
      for(const side of ['YES','NO'])for(const armed of [false,true])for(const fault of [
        'ready','direct','stop','old','stale','wrong','missing','noProof','staleReview','changedReviewQuote','afterSwitch'
      ]){
        const initial=fault==='direct'?side:side==='YES'?'NO':'YES';
        const mutate=(f,b)=>{
          if(fault==='wrong')f.querySelector('#pr span').textContent='Limit Price Bid 3¢ · Ask 7¢';
          if(fault==='missing')f.querySelector('#pr span').textContent='Limit Price Bid — · Ask 7¢';
          if(fault==='old')b.records.find(r=>r.type==='quote').value.updatedAt=new Date(now-6000).toISOString();
        };
        const {form,env,book,adapter,controller,proposal,review}=await setup(side,initial,false,armed,{mutate,lists:'collapsed'});
        if(fault==='old'){
          feed.records.find(r=>r.type==='quote').value.updatedAt=new Date(now-750).toISOString();
          if(env)rejected.push([side,'old network evidence accepted']);
          continue;
        }
        if(!env){rejected.push([side,fault,'observation missing']);continue;}
        const o=env.observation;
        const witness=o.pairs.filter(r=>r.quoteEvidence.nativeTicketQuote);
        const untouched=window.interactions;
        chrome.storage.local.get=async keys=>structuredClone(Object.fromEntries(keys.map(k=>[k,env[k]])));
        const request={type:'privateTicket',event:'READ',tabId:1,commandId:1,expiresAt:now+1500};
        const {snapshot:s}=await new Promise(resolve=>window.receive(request,{id:chrome.runtime.id},resolve));
        const witnessed=!['wrong','missing'].includes(fault);
        if(witnessed?(witness.length!==1||witness[0].side!==initial||!s.ticket.verified||s.binding?.side!==initial||!proposal.initialBuyQuoteProof)
          :(witness.length||s.ticket.verified||proposal.eligible))rejected.push([side,armed,fault,'read',witness.length,s.ticket.identityReason]);
        if(window.interactions!==untouched)rejected.push([side,fault,'passive interaction']);
        const before=clicked.length;
        if(fault==='stale')env.now+=5000;
        if(fault==='afterSwitch'){
          const button=form.querySelector('#'+side),choose=button.onclick;
          button.onclick=()=>{
            choose();
            form.querySelector('#pr span').textContent='Limit Price Bid 37¢ · Ask 39¢';
          };
        }
        form.onsubmit=e=>{e.preventDefault();rejected.push('browser submit');};
        form.querySelector('#review').onclick=review;
        const p=fault==='noProof'?{...proposal,initialBuyQuoteProof:null}:proposal;
        const state=await controller.prepare(p,1);
        if(!['ready','direct','stop','staleReview','changedReviewQuote'].includes(fault)){
          if(state.kind==='REVIEW_READY'||clicked.length!==before+Number(fault==='afterSwitch')
            ||[...form.querySelectorAll('input')].some(i=>i.value))rejected.push([side,armed,fault,state.reason,clicked.slice(before)]);
          continue;
        }
        if(state.kind!=='REVIEW_READY'||state.review?.side!==side){
          rejected.push([side,armed,fault,state.reason,clicked.slice(before)]);continue;
        }
        delete witness[0].quoteEvidence.nativeTicketQuote;
        const guarded=adapter.read(1).preparedEntryQuote;
        if(guarded?.proof?.side!==side||!adapter.readReview(1,'BUY').verified)rejected.push([side,armed,fault,'lost prepared proof']);
        if(fault==='stop'){controller.pause('user_pause');env.jevRunning=false;}
        if(fault==='staleReview')env.now+=5000;
        if(fault==='changedReviewQuote')o.pairs.find(r=>r.side===side).ask+=1;
        book.state='blocked';book.reason='own_submission_unresolved';book.currentRound.ownOrders.submissionPendingQuantity=1;
        const r=state.review,permit={scope:'app-owned-entry',ledgerId:book.ledgerId,revision:++book.revision,attemptId:'attempt-1',submitRequestId:'request-1',
          reviewId:r.id,reviewFingerprint:r.fingerprint,binding:{...r.binding,generation:7},action:'BUY',side,quantity:1,
          limitCents:39,feesCents:2,issuedAt:now,expiresAt:now+1500};
        let calls=0;
        form.querySelector('button').onclick=()=>{
          calls++;syntheticSubmits++;
          const label=side==='YES'?'Yes':'No';
          const facts={'Order ID':'synthetic-1',Action:'Buy',Side:label,Contracts:'1','Limit price':'39¢',Status:'Filled',
            'Filled contracts':'1','Remaining contracts':'0','Total fees':'2¢','Updated at':new Date(now).toISOString()};
          form.innerHTML='<h2>Order submitted</h2><h3>'+label+' · $49,032.55 or above</h3><dl>'+
            Object.entries(facts).map(([k,v])=>'<dt>'+k+'</dt><dd>'+v+'</dd>').join('')+'</dl>';
        };
        const sent=await controller.submit(r.id,1,permit,7);
        await controller.submit(r.id,1,permit,7);
        if(['ready','direct'].includes(fault)?(calls!==1||sent.nativeOutcome?.receipt?.side!==side):calls!==0)
          rejected.push([side,armed,fault,'dispatch',calls,sent.reason,sent.nativeOutcome?.receipt?.side]);
      }
      return {rejected,syntheticSubmits};
    }
    if(adjacent){
      let final=0;
      for(const side of ['YES','NO'])for(const armed of [false,true])for(const initial of ['YES','NO']){
        const {form,env,controller,proposal,review,diagnostics}=await setup(side,initial,false,armed,{lists:'collapsed'});
        const label=form.querySelector('#pr');
        if(!label.textContent.startsWith('Limit PriceBid ')||!label.innerText.replace(/\s+/g,' ').startsWith('Limit Price Bid '))
          rejected.push('incorrect fixture spacing');
        chrome.storage.local.get=async keys=>structuredClone(Object.fromEntries(keys.map(k=>[k,env[k]])));
        const message={type:'privateTicket',event:'READ',tabId:1,commandId:1,expiresAt:now+1500};
        const before=window.interactions;
        const {snapshot:s}=await new Promise(resolve=>window.receive(message,{id:chrome.runtime.id},resolve));
        if(!s.ticket.verified||s.ticket.reviewOnlyUnverified!==undefined||s.binding?.side!==initial||s.ticket.quantity!==null||s.ticket.limitCents!==null
          ||window.interactions!==before||diagnostics.titleCheck!=='split_heading'){
          rejected.push([side,armed,initial,'read',s.ticket.identityReason]);continue;
        }
        let events=0;
        form.onsubmit=e=>{e.preventDefault();rejected.push('browser submit');};
        form.querySelector('#review').onclick=()=>{
          events++;
          if([...form.querySelectorAll('input')].map(i=>i.value).join()!=='1,39')rejected.push('field mismatch');
          review();form.querySelector('button').onclick=()=>final++;
        };
        const start=clicked.length,result=await controller.prepare(proposal,1);
        const expected=initial===side?['Review order']:[names[side]+' · 39¢','Review order'];
        if(events!==1||result.kind!=='REVIEW_READY'||result.review?.side!==side
          ||clicked.slice(start).join()!==expected.join())rejected.push([side,armed,initial,result.reason,events,clicked.slice(start)]);
      }
      for(const lists of [false,true,'collapsed']){
        const {adapter,form}=await setup('YES','YES',false,false,{lists});
        if(!adapter.read(1).ticket.verified)rejected.push(['unmodified',lists]);
        form.querySelector('[aria-labelledby="tif"]').textContent='Good for day';
        if(adapter.read(1).ticket.verified)rejected.push(['changed duration',lists]);
      }
      for(const [fault,change] of Object.entries({
        visibleList:(_b,list)=>list.hidden=false,
        visibleOptions:(_b,list)=>{list.hidden=false;list.style.display='contents';},
        duplicateList:(_b,list)=>list.after(list.cloneNode(true)),
        missingList:(_b,list)=>list.remove(),
        wrongLabel:(_b,list)=>list.setAttribute('aria-labelledby','pr'),
        multipleLabels:(_b,list)=>list.setAttribute('aria-labelledby','unit tif'),
        wrongControl:b=>b.setAttribute('aria-controls','list-tif'),
        otherControl:(_b,list)=>list.insertAdjacentHTML('afterend','<button aria-controls="list-unit"></button>'),
        duplicateButtonId:(_b,list)=>list.insertAdjacentHTML('afterend','<span id="button-unit"></span>'),
        multipleControls:b=>b.setAttribute('aria-controls','list-unit list-tif'),
        sharedOwner:b=>b.after(b.cloneNode(true)),
        popup:b=>b.setAttribute('aria-haspopup','dialog'),
        expanded:b=>b.setAttribute('aria-expanded','true'),
        wrongRole:(_b,list)=>list.setAttribute('role','menu'),
        wrongTab:(_b,list)=>list.tabIndex=0,
        inForm:(b,list)=>b.form.append(list),
        wrongCount:(_b,list)=>list.firstElementChild.remove(),
        duplicateSelected:(_b,list)=>list.lastElementChild.setAttribute('aria-selected','true'),
        conflictingSelected:(_b,list)=>list.firstElementChild.textContent='Dollars',
        nestedButton:(_b,list)=>list.firstElementChild.innerHTML='<button>Buy</button>',
        extraLabel:(_b,list)=>list.insertAdjacentHTML('afterend','<span hidden aria-labelledby="unit"></span>'),
        numeric:(_b,list)=>list.insertAdjacentHTML('afterend','<span hidden aria-labelledby="qty"></span>')
      })){
        const {adapter}=await setup('NO','NO',false,false,{lists:true});
        change(document.querySelector('#button-unit'),document.querySelector('#list-unit'));
        if(adapter.read(1).ticket.verified)rejected.push(fault);
      }
      for(const [fault,change] of Object.entries({
        wrongLabel:f=>f.querySelector('input').setAttribute('aria-labelledby','pr'),
        duplicateId:f=>f.insertAdjacentHTML('beforeend','<span id="qty">Contracts</span>'),
        shared:f=>f.querySelector('input').setAttribute('aria-labelledby','qty pr'),
        moved:f=>f.append(f.querySelector('#pr')),
        hidden:f=>f.querySelector('#qty').hidden=true,
        wrongTrigger:f=>f.querySelector('#pr button').type='submit',
        foreign:f=>f.querySelector('#review').setAttribute('form','unrelated'),
        overridden:f=>f.querySelector('#review').setAttribute('formaction','/submit'),
        aria:f=>f.querySelector('#review').setAttribute('aria-label','Submit order'),
        final:f=>f.querySelector('#review').textContent='Submit order',
        method:f=>f.setAttribute('method','post'),
        target:f=>f.setAttribute('target','_blank'),
        disabled:f=>f.querySelector('#review').disabled=true,
        action:f=>f.setAttribute('action','/submit'),
        omitted:f=>f.querySelector('#review').removeAttribute('type'),
        hiddenField:f=>f.insertAdjacentHTML('beforeend','<input type="hidden">'),
        secondFinal:f=>f.insertAdjacentHTML('beforeend','<button type="submit">Submit order</button>'),
        dollar:f=>f.querySelectorAll('input')[1].placeholder='$0.39',
        opened:f=>f.querySelector('[role=combobox]').setAttribute('aria-expanded','true'),
        conflict:f=>f.querySelector('#NO').setAttribute('aria-checked','true'),
        selected:f=>f.querySelector('#NO').setAttribute('aria-pressed','true'),
        state:f=>f.querySelector('#NO').setAttribute('data-state','active'),
        duplicate:f=>f.querySelector('#payout').after(f.querySelector('#payout').cloneNode(true)),
        payout:f=>f.querySelector('#payout').textContent='Payout if Down is correct',
        noPayout:f=>f.querySelector('#payout').remove(),
        hiddenPayout:f=>f.querySelector('#payout').style.opacity='0',
        missingBid:f=>f.querySelector('#pr span').textContent='Limit Price Bid — · Ask 39¢',
        missingAsk:f=>f.querySelector('#pr span').textContent='Limit Price Bid 38¢ · Ask —',
        missingDirection:f=>f.querySelector('#NO').textContent='Down · --¢',
        staleQuote:f=>f.querySelector('#pr span').textContent='Limit Price Bid 37¢ · Ask 39¢'
      })){
        const {form,adapter}=await setup('YES');
        change(form);
        if(adapter.read(1).ticket.verified)rejected.push(fault);
      }
      for(const fault of ['price','payout','owner','stop','list','reviewType']){
        const {controller,form,env,proposal}=await setup('NO','YES',false,false,{lists:fault==='list'});
        const button=form.querySelector('#NO'),choose=button.onclick;
        button.onclick=()=>{
          choose();
          if(fault==='price')form.querySelector('#pr span').textContent='Limit Price Bid 37¢ · Ask 39¢';
          if(fault==='payout')form.querySelector('#payout').textContent='Payout if Up is correct';
          if(fault==='owner')form.querySelector('#review').setAttribute('form','unrelated');
          if(fault==='list')document.querySelector('#list-tif').hidden=false;
          if(fault==='stop')env.enabled=false;
          if(fault==='reviewType')form.querySelector('#review').type='submit';
        };
        const before=clicked.length,result=await controller.prepare(proposal,1);
        if(result.kind==='REVIEW_READY'||clicked.length!==before+1||[...form.querySelectorAll('input')].some(i=>i.value))
          rejected.push(['after switch',fault,result.reason]);
      }
      for(const fault of ['no transition','foreign','changed before Review','other form']){
        const {controller,form,proposal,review}=await setup('YES');
        const button=form.querySelector('#review'),before=clicked.length;
        let events=0;
        if(fault==='foreign')form.querySelector('input').oninput=()=>button.setAttribute('form','unrelated');
        if(fault==='changed before Review')form.querySelector('input').oninput=()=>button.type='submit';
        form.onsubmit=e=>{e.preventDefault();rejected.push('browser submit');};
        button.onclick=()=>{
          events++;
          if(fault==='other form'){review();form.replaceWith(form.cloneNode(true));}
        };
        const state=await controller.prepare(proposal,1);
        if(state.kind==='REVIEW_READY'||events!==Number(['no transition','other form'].includes(fault))
          ||clicked.length!==before+Number(['no transition','other form'].includes(fault))
          ||fault==='changed before Review'&&form.querySelector('input[placeholder$="¢"]').value!=='')
          rejected.push([fault,state.kind,events,clicked.slice(before)]);
      }
      return {rejected,final};
    }
    let submits=0;
    document.addEventListener('submit',event=>{event.preventDefault();submits++;},true);
    const secondary='<h2>BTC 15 min</h2>',aria='<div role="heading" aria-level="1">BTC 15 min</div>';
    if(headings){
      for(const heading of [secondary,'<h3>BTC 15 min</h3>',aria,'<div role="heading">BTC 15 min</div>']){
        for(const side of ['YES','NO']){
          const {env,diagnostics}=await setup(side,side,false,false,{heading});
          chrome.storage.local.get=async keys=>structuredClone(Object.fromEntries(keys.map(k=>[k,env[k]])));
          const message={type:'privateTicket',event:'READ',tabId:1,commandId:1,expiresAt:now+1500};
          const reply=await new Promise(resolve=>window.receive(message,{id:chrome.runtime.id},resolve));
          const {ticket,binding,liveUsable}=reply.snapshot;
          if(diagnostics.titleCheck!=='split_heading'||!liveUsable||!ticket.verified||binding?.side!==side
            ||binding.roundKey!==env.observation.roundKey||ticket.limitCents!==39)
            rejected.push([heading,side,diagnostics.titleCheck,ticket.identityReason]);
        }
      }
      for(const [fault,change] of Object.entries({
        duplicate:h=>h.after(h.cloneNode(true)),
        conflicting:h=>h.insertAdjacentHTML('afterend','<h1>Other market</h1>'),
        hidden:h=>h.style.opacity='0',
        hiddenParent:h=>h.parentElement.setAttribute('aria-hidden','true'),
        wrongRole:h=>h.setAttribute('role','button'),
        wrongName:h=>h.setAttribute('aria-label','Other market'),
        plain:h=>h.outerHTML='<div>BTC 15 min</div>',
        inForm:h=>document.querySelector('form').prepend(h),
        wrongRange:h=>h.parentElement.querySelector('span').textContent='6:15–6:30 PM EST',
        stale:(_h,e)=>e.now+=5000,
        differentTarget:(_h,_e,f)=>f.querySelector('h2').textContent='Target price: $49,032.54',
        price:(_h,_e,f)=>f.querySelector('#NO').textContent='Down · 40¢',
        noSide:(_h,_e,f)=>f.querySelector('#NO').removeAttribute('aria-pressed')
      })){
        const {adapter,form,env}=await setup('NO','NO',false,false,{heading:secondary});
        change(document.querySelector('main header h2'),env,form);
        const s=adapter.read(1);
        if(s.ticket.verified||s.binding?.roundKey)rejected.push([fault,s.ticket.identityReason]);
      }
      return {rejected,interactions:window.interactions};
    }
    if(auto&&!receipts){
      for(const side of ['YES','NO']){
        const other=side==='YES'?'NO':'YES';
        for(const fault of ['disarmed','differentRun','unknownMode','below','invalid','stale','wrongQuote','noSelection','stop','currentOrder']){
          const {form,controller,book,env,proposal}=await setup(side,other);
          if(fault==='disarmed')delete book.autoEntry;
          if(fault==='differentRun')book.autoEntry.runId='old';
          if(fault==='unknownMode')book.autoEntry.mode='unknown';
          if(fault==='below')book.autoEntry.minRating=6;
          if(fault==='invalid')book.autoEntry.minRating=0;
          if(fault==='stale')env.now+=5000;
          if(fault==='wrongQuote')form.querySelector('#'+side).textContent=names[side]+' · 38¢';
          if(fault==='noSelection')form.querySelector('#'+other).removeAttribute('aria-pressed');
          if(fault==='stop')env.enabled=false;
          if(fault==='currentOrder')book.currentRound.ownOrders.submissionPendingQuantity=1;
          const before=window.interactions;
          const state=await controller.prepare(proposal,1);
          if(state.kind==='REVIEW_READY'||window.interactions!==before)rejected.push([side,fault]);
        }
        for(const fault of ['disarm','mode','run','rating','stop','window','price','document']){
          const {form,controller,adapter,book,proposal,env}=await setup(side,other);
          if((await controller.prepare(proposal,1)).kind!=='REVIEW_READY'){rejected.push([side,'prepare',fault]);continue;}
          if(fault==='disarm')delete book.autoEntry;
          if(fault==='mode'){book.activeRun.mode='manual';delete book.autoEntry;}
          if(fault==='run')book.autoEntry.runId=book.activeRun.runId='new';
          if(fault==='rating')book.autoEntry.minRating=4;
          if(fault==='stop')env.jevRunning=false;
          if(fault==='window')env.now=Date.parse(env.observation.window.end);
          if(fault==='price')form.querySelectorAll('dd')[4].textContent='40¢';
          if(fault==='document')env.collectorCommandId++;
          if(adapter.readReview(1,'BUY').verified)rejected.push([side,'review',fault]);
        }
        // Both modeled sides are capped at 50¢. Manual's warning is 9.
        // Auto requires its own minimum, even for a positive net edge.
        for(const armed of [false,true])for(const [ask,reserve,fee,net,score,minimum] of [
          [36,2,2,10,6,6],[45,2,2,1,5,5],[45,2.99,2,.01,5,5],[45,2,2,1,5,6],
          [45,2,3,1,5,5],[46,2,2,0,5,5],[16,2,2,30,9,9],[11,2,2,35,10,10],[6,2,2,40,10,10]
        ]){
          const {controller,proposal:p}=await setup(side,other,false,armed,{ask,minimum,fee,reserve});
          const before=window.interactions,state=await controller.prepare(p,1);
          const expected=net>0&&(!armed||score>=minimum),feeVeto=fee===3;
          if(p.probability!==.5||p.entryTradingNetCents!==net||p.strength!==score||p.eligible!==(net>0)
            ||(state.kind==='REVIEW_READY')!==(expected&&!feeVeto)
            ||!expected&&window.interactions!==before
            ||feeVeto&&state.reason!=='reviewed_edge_not_positive'
            ||state.review&&(state.review.limitCents!==ask||state.review.side!==side||state.review.feesCents!==fee))
            rejected.push([side,armed,ask,reserve,fee,minimum,p.strength,p.entryTradingNetCents,state.kind,state.reason]);
        }
        const {controller,form,book,proposal}=await setup(side,other);
        const select=form.querySelector('#'+side),choose=select.onclick;
        select.onclick=()=>{choose();delete book.autoEntry;};
        if((await controller.prepare(proposal,1)).kind==='REVIEW_READY'||form.querySelector('input')?.value!=='0')rejected.push([side,'disarm on switch']);
      }
      return {rejected,submits,submitted:clicked.includes('Submit order')};
    }
    if(receipts){
      const outcomes=[];
      const faults=auto?['filled','pending','delayed','missing','stop','conflict','stale','lostArm','changedRun','expiredWindow','prior']:
        ['filled','pending','replace','conflict','stop','stale','wrongId','missing','otherTarget',
        'generation','finalOwner','wrongContract','staleUpdate','unrelated','swappedAction','duplicateForm','oldId','finalDefault','finalSubmit'];
      for(const side of ['YES','NO'])for(const fault of faults){
        const other=side==='YES'?'NO':'YES',explicit=auto&&fault==='prior';
        const heading=fault==='pending'?secondary:fault==='missing'?aria:null;
        const {form,env,adapter,book,controller,proposal}=await setup(side,auto&&!explicit?other:side,explicit,auto,{heading});
        if(fault==='prior'){
          book.historicalAccounting=true;
          book.priorOwnedRounds=[{state:'UNKNOWN',roundKey:'previous',historical:true,reviewId:'old',sourceUrl:'https://robinhood.com/events/previous',
            contractFingerprint:'previous-contract',reviewFingerprint:'previous-review'}];
          book.budget.reservedCents=41;
        }
        const prepared=await controller.prepare(proposal,1),review=prepared.review;
        if(prepared.kind!=='REVIEW_READY'){rejected.push([side,fault,prepared.reason]);continue;}
        const permit={scope:'app-owned-entry',ledgerId:book.ledgerId,revision:++book.revision,attemptId:'attempt-1',submitRequestId:'request-1',
          reviewId:review.id,reviewFingerprint:review.fingerprint,binding:{...review.binding,generation:7},action:'BUY',side,quantity:1,
          limitCents:39,feesCents:2,issuedAt:now,expiresAt:now+1500};
        book.state='blocked';book.reason='own_submission_unresolved';
        book.currentRound.ownOrders.submissionPendingQuantity=1;
        if(fault==='prior'){
          const check=b=>OrderController.appEntryProblem(b,{binding:review.binding,contractFingerprint:proposal.contractFingerprint},
            proposal,now,permit);
          const manual={...book,activeRun:{...book.activeRun,mode:'manual'},autoEntry:null};
          if(check(manual)!==null||check(book)!==null)rejected.push([side,'historical blocked']);
          for(const b of [manual,book]){
            for(const patch of [{roundKey:proposal.roundKey},{roundKey:null},{roundKey:''},{historical:false}]){
              if(!check({...b,priorOwnedRounds:[{...b.priorOwnedRounds[0],...patch}]}))rejected.push([side,'unsafe prior',patch]);
            }
          }
          for(const patch of [{historicalAccounting:false},{autoEntry:null},{autoEntry:{...book.autoEntry,runId:'old'}},
            {autoEntry:{...book.autoEntry,minRating:0}}]){
            if(!check({...book,...patch}))rejected.push([side,'unverified historical',patch]);
          }
        }
        const button=form.querySelector('button'),label=side==='YES'?'Yes':'No';
        if(fault==='finalOwner')button.setAttribute('form','unrelated');
        if(fault==='finalDefault')button.removeAttribute('type');
        if(fault==='finalSubmit')button.type='submit';
        if(fault==='oldId')document.body.insertAdjacentHTML('beforeend','<dl hidden><dt>Order ID</dt><dd>synthetic-1</dd></dl>');
        if(fault==='lostArm')delete book.autoEntry;
        if(fault==='changedRun')book.autoEntry.runId=book.activeRun.runId='other-run';
        if(fault==='expiredWindow')env.now=Date.parse(env.observation.window.end);
        let calls=0;
        button.onclick=()=>{
          calls++;
          if(fault==='stop')controller.pause('user_pause');
          if(fault==='generation')permit.binding.generation++;
          if(fault==='stale')env.now+=1500;
          const pending=fault==='pending';
          const values={'Order ID':'synthetic-1',Action:'Buy',Side:label,Contracts:'1','Limit price':'39¢',Status:pending?'Pending':'Filled',
            'Filled contracts':pending?'0':'1','Remaining contracts':pending?'1':'0','Total fees':'2¢','Updated at':new Date(now).toISOString()};
          if(fault==='missing')delete values['Order ID'];
          if(fault==='conflict')values.Side=side==='YES'?'No':'Yes';
          if(fault==='wrongId')values['Order number']='different';
          if(fault==='wrongContract')values.Contract='Other market';
          if(fault==='staleUpdate')values['Updated at']=new Date(now-1).toISOString();
          if(fault==='swappedAction')values.Action='Sell';
          const target=fault==='otherTarget'?'$49,032.56':'$49,032.55';
          const receipt='<h2>Order submitted</h2><h3>'+label+' · '+target+' or above</h3><dl>'+
            Object.entries(values).map(([k,v])=>'<dt>'+k+'</dt><dd>'+v+'</dd>').join('')+'</dl>';
          if(fault==='delayed'){setTimeout(()=>{form.innerHTML=receipt;},55);return;}
          form.innerHTML=receipt;
          if(fault==='replace')form.replaceWith(form.cloneNode(true));
          if(fault==='duplicateForm')form.after(form.cloneNode(true));
          if(fault==='unrelated')form.querySelector('h2').textContent='Your orders';
        };
        const result=await controller.submit(review.id,1,permit,7),out=result.nativeOutcome;
        const received=out?.receipt;
        if(['filled','pending','delayed','prior'].includes(fault))outcomes.push([side,fault,received?.status,received?.side,received?.brokerOrderId,received?.filledQuantity]);
        else if(received||out?.completion)rejected.push([side,fault,'false receipt']);
        const prevented=fault.startsWith('final')||['lostArm','changedRun','expiredWindow'].includes(fault);
        if(fault==='prior'&&(book.budget.reservedCents!==41||book.priorOwnedRounds[0].state!=='UNKNOWN'))rejected.push([side,'prior changed']);
        if(!prevented&&(result.kind!=='UNKNOWN'||out?.clicked!==true))rejected.push([side,fault,'lost dispatch']);
        await controller.submit(review.id,1,permit,7);
        const fresh=adapter.read(1);
        if(fault==='filled'&&(fresh.binding?.roundKey||fresh.ticket.reason!=='current_market_not_verified'
          ||fresh.ticket.identityReason!=='split_action'))rejected.push([side,'post receipt',fresh.ticket.identityReason]);
        if(calls!==(prevented?0:1)||adapter.readReview(1,'BUY').verified||fresh.ticket.verified)
          rejected.push([side,fault,'replay or authority']);
      }
      return {outcomes,rejected,submits};
    }
    for(const [name,change] of Object.entries({
      noSelection:f=>f.querySelector('#YES').removeAttribute('aria-pressed'),
      both:f=>f.querySelector('#NO').setAttribute('aria-pressed','true'),
      wrongPayout:f=>f.querySelector('p').textContent='Payout if Down is correct',
      wrongAsk:f=>f.querySelector('#NO').textContent='Down · 63¢',
      wrongTarget:f=>f.querySelector('h2').textContent='Target price: $49,000.00',
      wrongSide:f=>f.querySelector('#YES').setAttribute('aria-label','Down · 39¢'),
      disabled:f=>f.querySelector('#NO').disabled=true,
      directionOwner:f=>f.querySelector('#NO').setAttribute('form','unrelated'),
      quantityOwner:f=>f.querySelector('input').setAttribute('form','unrelated'),
      priceOwner:f=>f.querySelector('#limit').setAttribute('form','unrelated'),
      buyInOwner:f=>f.querySelector('[aria-label="Buy In"]').setAttribute('form','unrelated'),
      tifOwner:f=>f.querySelector('[aria-label="Time in force"]').setAttribute('form','unrelated'),
      reviewDefault:f=>f.querySelector('#review').removeAttribute('type'),
      reviewSubmit:f=>f.querySelector('#review').type='submit',
      reviewOwner:f=>f.querySelector('#review').setAttribute('form','unrelated'),
      duplicate:f=>f.querySelector('#YES').after(f.querySelector('#YES').cloneNode(true)),
      staleQuote:f=>f.querySelector('label span').textContent='Limit Price Bid 37¢ · Ask 39¢',
      noQuote:f=>{f.querySelector('label span').textContent='Limit Price';f.querySelector('#limit').removeAttribute('aria-label');},
      dollar:f=>f.querySelector('[role=combobox]').textContent='Dollars',
      wrongUnit:f=>f.querySelector('#limit').value='$0.39',
      action:f=>f.insertAdjacentHTML('beforeend','<button type="button">Close</button>'),
      stale:(_f,e)=>e.now+=5000,
      conflictingPublic:(_f,e)=>e.observation.selectedSide='NO'
    })){
      const {form,env,adapter}=await setup('YES');
      change(form,env);
      if(adapter.read(1).ticket.verified)rejected.push(name);
    }
    for(const side of ['YES','NO']){
      const {adapter,review}=await setup(side);
      const selected=adapter.read(1).binding?.side;
      review();
      if(selected!==side)rejected.push('preselection-'+side);
      if(adapter.readReview(1,'BUY').verified)rejected.push('unbound-'+side);
    }
    const reads=window.interactions;
    for(const side of ['YES','NO'])for(const selector of ['input','#limit','[aria-label="Buy In"]','[aria-label="Time in force"]']){
      const {controller,proposal,form}=await setup(side);
      const price=form.querySelector('#limit');
      price.value='30¢';
      const before=clicked.length;
      form.querySelector('input').oninput=()=>form.querySelector(selector).setAttribute('form','unrelated');
      if((await controller.prepare(proposal,1)).kind==='REVIEW_READY'||price.value!=='30¢'||clicked.length!==before)
        rejected.push([side,selector,'reassigned before limit write']);
    }
    for(const side of ['YES','NO'])for(const expiry of ['—','Expired','tomorrow at 6:45 PM','December 24, 2026 6:09 PM EST',
      'December 24, 2026 6:30 PM EST','December 24, 2026 6:15 PM EDT','December 25, 2026 6:15 PM EST']){
      const {form,controller,proposal,review}=await setup(side);
      form.querySelector('#review').onclick=()=>{review();form.querySelectorAll('dd')[7].textContent=expiry;};
      if((await controller.prepare(proposal,1)).kind==='REVIEW_READY')rejected.push('expiry-'+side+'-'+expiry);
    }
    if(clicked.length!==14||clicked.some(label=>label!=='Review order'))rejected.push('expiry-interaction');
    clicked.length=0;
    for(const explicit of [false,true])for(const fault of ['default','submit','owner','onWrite']){
      const {form,controller,proposal}=await setup('YES','YES',explicit);
      const button=form.querySelector('#review'),before=clicked.length;
      if(fault==='default')button.removeAttribute('type');
      if(fault==='submit')button.type='submit';
      if(fault==='owner')button.setAttribute('form','unrelated');
      if(fault==='onWrite')form.querySelector('input').oninput=()=>button.type='submit';
      if((await controller.prepare(proposal,1)).kind==='REVIEW_READY'||clicked.length!==before||submits)rejected.push('review-'+fault);
    }
    const preflightEvents=window.interactions;
    for(const fault of ['auto','paused','expired','unmapped','ineligible']){
      const {proposal,controller,book,env}=await setup('NO','YES');
      const p=structuredClone(proposal);
      if(fault==='auto')book.activeRun.mode='auto';
      if(fault==='paused')env.safetyState='paused';
      if(fault==='expired')env.now+=4000;
      if(fault==='unmapped')p.side='Down';
      if(fault==='ineligible')p.eligible=false;
      const state=await controller.prepare(p,1);
      if(state.kind==='REVIEW_READY'||window.interactions!==preflightEvents)rejected.push(fault);
    }
    for(const fault of ['price','target','stopped','selection']){
      const {proposal,controller,form,env}=await setup('NO','YES');
      const choose=form.querySelector('#NO'),select=choose.onclick;
      choose.onclick=()=>{
        select();
        if(fault==='price')form.querySelector('label span').textContent='Limit Price Bid 38¢ · Ask 40¢';
        if(fault==='target')form.querySelector('h2').textContent='Target price: $49,032.54';
        if(fault==='stopped')env.enabled=false;
        if(fault==='selection')choose.removeAttribute('aria-pressed');
      };
      const events=window.interactions;
      const state=await controller.prepare(proposal,1);
      if(state.kind==='REVIEW_READY'||window.interactions!==events+1||form.querySelector('input')?.value!=='0')rejected.push(fault);
    }
    for(const [side,initial,explicit] of [['YES','YES',false],['NO','YES',false],['YES','NO',false],['NO','NO',false],['YES','YES',true],['NO','NO',true]]){
      const {controller,proposal,adapter,form,env,review}=await setup(side,initial,explicit);
      if(!explicit&&side==='NO'&&initial==='YES')form.querySelector('#review').onclick=()=>setTimeout(review,55);
      const state=await controller.prepare(proposal,1);
      results.push([state.kind,state.review?.side??state.reason,adapter.readReview(1,'BUY').verified]);
      if(state.kind!=='REVIEW_READY')continue;
      const pos=results.length;
      if(pos===1)form.querySelectorAll('dd')[4].textContent='40¢';
      if(pos===2)form.querySelector('button').replaceWith(form.querySelector('button').cloneNode(true));
      if(pos===3)env.collectorCommandId++;
      if(pos===4)env.now+=4000;
      if(pos===5)form.querySelectorAll('dd')[1].textContent='No';
      if(pos===6)form.querySelectorAll('dd')[3].textContent='2';
      if(adapter.readReview(1,'BUY').verified)rejected.push('changed-'+pos);
      if(pos===1){
        form.querySelectorAll('dd')[4].textContent='39¢';
        if(adapter.readReview(1,'BUY').verified)rejected.push('reused-price');
      }
    }
    for(const fault of ['form','fee','expired','target','action','document','run','stop','venue','title','about']){
      const {controller,proposal,adapter,form,env,book}=await setup('NO');
      const state=await controller.prepare(proposal,1);
      if(state.kind!=='REVIEW_READY')rejected.push('setup-'+fault);
      if(fault==='form')form.replaceWith(form.cloneNode(true));
      if(fault==='fee')form.querySelectorAll('dd')[5].textContent='3¢';
      if(fault==='expired')env.now=Date.parse(env.observation.window.end);
      if(fault==='target')form.querySelector('h3').textContent='Down · $49,035.55 or above';
      if(fault==='action')form.querySelectorAll('dd')[2].textContent='Close';
      if(fault==='run')book.activeRun.runId='manual-2';
      if(fault==='stop')env.jevRunning=false;
      if(fault==='venue')form.dataset.instrumentId='other';
      if(fault==='title')document.querySelector('h1').textContent=env.observation.title;
      if(fault==='about')document.querySelector('main p').textContent='Will BTC be above the target?';
      const reader=fault==='document'?Ticket.create({document,location,documentId:'other',readPublic:()=>env,readExecutionBook:()=>book}):adapter;
      if(reader.readReview(1,'BUY').verified)rejected.push('review-'+fault);
    }
    return {results,clicked,rejected,reads,submits};
}

test('split Buy directions require current selected controls and a bound same-form Review',()=>withSplitPage(async(page,feed)=>{
  await page.addScriptTag({path:require.resolve('../extension/proposals.js')});
  const result=await page.evaluate(splitChecks,{feed});
  assert.equal(result.submits,0);
  assert.deepEqual(result.rejected,[]);
  assert.equal(result.reads,0);
  assert.deepEqual(result.results,['YES','NO','YES','NO','YES','NO'].map(side=>['REVIEW_READY',side,true]));
  assert.deepEqual(result.clicked,[...Array(4).fill('Down · 39¢'),'Review order','Down · 39¢','Review order','Up · 39¢',...Array(15).fill('Review order')]);
}));

test('split Manual reads only the identified receipt of this dispatch and never replays',()=>withSplitPage(async(page,feed)=>{
  await page.addScriptTag({path:require.resolve('../extension/proposals.js')});
  const result=await page.evaluate(splitChecks,{feed,receipts:true});
  assert.equal(result.submits,0);
  assert.deepEqual(result.outcomes,['YES','NO'].flatMap(side=>[
    [side,'filled','FILLED',side,'synthetic-1',1],[side,'pending','PENDING',side,'synthetic-1',0]
  ]));
  assert.deepEqual(result.rejected,[]);
}));

async function isolatedAutoChecks(page,feed,now,init,scripts){
  const session=await page.context().newCDPSession(page);
  const {frameTree}=await session.send('Page.getFrameTree');
  const {executionContextId:contextId}=await session.send('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName:'ticket-test'});
  async function evaluate(expression){
    const {result,exceptionDetails}=await session.send('Runtime.evaluate',{contextId,expression,returnByValue:true,awaitPromise:true});
    if(exceptionDetails)throw Error(exceptionDetails.exception?.description||exceptionDetails.text);
    return result.value;
  }
  await evaluate(`window.Date=class extends Date {
    constructor(...args){super(...(args.length?args:[${now}]));}
    static now(){return ${now};}
  };(${init})();`);
  for(const file of ['public-quote-feed.js',...scripts,'proposals.js']){
    await evaluate(require('node:fs').readFileSync(require.resolve('../extension/'+file),'utf8')+'\n;void 0;');
  }
  const initial=await evaluate('document.body.innerHTML');
  const check=receipts=>evaluate(`(${splitChecks})(${JSON.stringify({feed,auto:true,receipts})})`);
  assert.deepEqual(await check(false),{rejected:[],submits:0,submitted:false});
  await evaluate(`document.body.innerHTML=${JSON.stringify(initial)}`);
  const result=await check(true);
  assert.equal(await page.evaluate(()=>typeof window.Ticket==='undefined'&&typeof window.OrderController==='undefined'),true);
  assert.deepEqual(result.rejected,[]);
  assert.equal(result.submits,0);
  assert.deepEqual(result.outcomes,['YES','NO'].flatMap(side=>['filled','pending','delayed','prior'].map(fault=>
    [side,fault,fault==='pending'?'PENDING':'FILLED',side,'synthetic-1',fault==='pending'?0:1])));
}

test('split armed Auto binds both sides to one run, EV minimum, dispatch and current receipt in isolation',
  ()=>withSplitPage(isolatedAutoChecks,{isolated:true}));
