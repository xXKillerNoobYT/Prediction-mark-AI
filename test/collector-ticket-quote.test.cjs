'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');

const about="Will the price of Bitcoin be at or above the $100.00 target price at the end of the 15-minute window? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
const title='BTC 15 min · 6:30–6:45 PM EST';
const now=Date.parse('2026-11-14T23:34:00Z');
const source=file=>fs.readFileSync(path.join(__dirname,'../extension',file),'utf8');
const ticket=`<form><header><span id="target">Yes · $100.00 or above</span>
  <div role="button" aria-disabled="false">Buy Yes</div><div role="button" aria-disabled="false">Buy No</div></header>
  <label>Contracts <input></label>
  <span id="limit-name"><span>Limit Price</span><span id="quote">Bid 32.5¢ · Ask 33¢</span></span>
  <input aria-labelledby="limit-name"><button type="button" disabled>Review order</button></form>`;

test('inactive companion book requires fresh independent evidence from the current native entry form',async t=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();await page.route('**/*',route=>route.abort());
    await page.setContent('<!doctype html><body></body>');await page.clock.setFixedTime(new Date(now));
    for(const name of ['market.js','public-records.js','public-quote-feed.js'])await page.addScriptTag({content:source(name)});
    await page.evaluate(content=>{
      const url=new URL('https://robinhood.com/events/fixture');
      const chrome={storage:{local:{get:async()=>({enabled:false})},onChanged:{addListener(){}}},runtime:{onMessage:{addListener(){}}}};
      globalThis.readTicketBook=new Function('location','chrome',content+'\nreturn inspect;')(url,chrome);
    },source('content.js'));
    async function read(scenario){
      return page.evaluate(async({about,title,ticket,now,scenario})=>{
        document.body.innerHTML='<h1>'+title+'</h1><section><h2>About</h2><p>'+about+'</p></section>'+ticket;
        const form=document.querySelector('form'),heading=document.querySelector('#target'),label=document.querySelector('#limit-name');
        const quote=document.querySelector('#quote'),allButtons=form.querySelectorAll('[role=button]');
        const quantity=form.querySelector('input'),price=form.querySelector('input[aria-labelledby]');
        if(scenario==='CONTRACTS_ARIA'){
          quantity.closest('label').replaceWith(quantity);quantity.setAttribute('aria-label','Contracts');
        }
        if(scenario==='CONTRACTS_CONFLICT')quantity.setAttribute('aria-label','Amount');
        if(scenario==='PRICE_ARIA_NAME')price.setAttribute('aria-label','Limit Price');
        if(scenario==='PRICE_ARIA_ONLY'){
          price.removeAttribute('aria-labelledby');price.setAttribute('aria-label','Limit Price Bid 32.5¢ · Ask 33¢');
        }
        if(scenario==='PRICE_ARIA_CONFLICT')price.setAttribute('aria-label','Limit Price Bid 32.5¢ · Ask 34¢');
        if(scenario==='PRICE_FOREIGN_LABEL'||scenario==='PRICE_LABEL_CONFLICT'){
          const extra=document.createElement('label');price.id='price';extra.htmlFor=price.id;
          extra.textContent=scenario==='PRICE_FOREIGN_LABEL'?'Limit Price':'Limit Price Bid 32.5¢ · Ask 34¢';
          (scenario==='PRICE_FOREIGN_LABEL'?document.body:form).append(extra);
        }
        if(scenario==='PRICE_AMBIGUOUS_ID')label.after(label.cloneNode(true));
        if(scenario==='PRICE_OTHER_FORM'){
          const other=document.createElement('form');other.id='other';form.after(other);price.setAttribute('form',other.id);
        }
        if(scenario==='NO'){heading.textContent='No · $100 or above';quote.textContent='Bid 65¢ · Ask 66.5¢';}
        if(scenario==='HIDDEN')label.style.visibility='hidden';
        if(scenario==='WRONG_STRIKE')heading.textContent='Yes · $100.01 or above';
        if(scenario==='WRONG_SIDE')allButtons[1].setAttribute('aria-pressed','true');
        if(scenario==='AMBIGUOUS')form.after(form.cloneNode(true));
        if(scenario==='DUPLICATE_TARGET')heading.after(heading.cloneNode(true));
        if(scenario==='REVIEW')form.querySelector('button').textContent='Buy';
        if(scenario==='CHART_PRICE')document.body.append(label);
        if(scenario==='HISTORY'){const section=document.createElement('section');section.innerHTML='<h2>History</h2>';form.before(section);section.append(form);}
        if(scenario==='DISAGREES')quote.textContent='Bid 32.5¢ · Ask 33.5¢';
        const id='22222222-2222-2222-2222-222222222222',eventId='11111111-1111-1111-1111-111111111111',symbol='KXBTC15M-FIXTURE';
        const meta={event:{id:eventId,name:title,urlSlugs:['fixture'],longDescription:about,state:'ARSENAL_EVENT_STATE_ACTIVE',
          eventContracts:{'0':{id,eventId,symbol,displayShortName:'$100.00 or above',floorStrikeValue:'100.00',
            openDate:'2026-11-14T23:30:00Z',tradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'}}}};
        const stamp=ms=>new Date(now+ms).toISOString();
        const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'inactive',
          yes_bid_price:'0.325',yes_ask_price:'0.33',no_bid_price:'0.65',no_ask_price:'0.665',updated_at:stamp(-1000)}}]};
        const F=globalThis.PublicQuoteFeed,metaUrl='https://api.robinhood.com/prediction-markets/v1/events/'+eventId;
        const pricesUrl='https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+id;
        const ev=F.sanitizeResponse(F.classifyRequest(metaUrl),meta,stamp(-500))[0];
        const prices=F.sanitizeResponse(F.classifyRequest(pricesUrl),book,stamp(-500))[0];
        const publicBook={status:'fresh',records:[ev,prices]};
        delete globalThis.PublicQuoteBridge;
        if(scenario.startsWith('PAGE_')){
          const cache=F.createCache({now:()=>now,market:Market});
          const pageEvent=structuredClone(ev);
          if(scenario==='PAGE_UNTRADABLE')pageEvent.value.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE';
          cache.ingest(pageEvent);
          const pageBook=structuredClone(prices);pageBook.value.state='active';
          if(scenario.startsWith('PAGE_INACTIVE'))pageBook.value.state='inactive';
          pageBook.value.updatedAt=stamp(scenario==='PAGE_OLDER'?-1200:-500);
          if(['PAGE_OPPOSITE_DISAGREES','PAGE_INACTIVE_DISAGREES'].includes(scenario))pageBook.value.book.NO.ask=67;
          if(scenario==='PAGE_SELECTED_DISAGREES')pageBook.value.book.YES.ask=34;
          if(scenario==='PAGE_LEASE_CONFLICT'){
            const first=structuredClone(pageBook);first.value.updatedAt=stamp(-1500);
            cache.ingest(first);
            const {observation:o}=await globalThis.readTicketBook(null,false,{publicBook});
            const dom={...o.pairs[0],provenance:'visible-dom',observedAt:stamp(-1000)};
            if(cache.read({...o,pairs:[dom]},now).status!=='verified')throw Error('fixture did not establish earlier corroboration');
            pageBook.value.book.YES.ask=34;
          }
          cache.ingest(pageBook);
          globalThis.PublicQuoteBridge=cache;
        }
        if(scenario==='PAGE_ERROR')globalThis.PublicQuoteBridge={read(){throw Error('fixture cache offline');}};
        let networkReads=0;
        if(scenario==='SLOW_CAPTURE')globalThis.PublicQuoteFeed={...F,readNetwork:(...args)=>++networkReads===1?null:F.readNetwork(...args)};
        let capture;
        try{capture=await globalThis.readTicketBook(null,false,{publicBook});}finally{globalThis.PublicQuoteFeed=F;}
        if(scenario==='SLOW_CAPTURE'&&networkReads!==2)throw Error('fixture did not reach the detailed acquisition path');
        const record=PublicRecords.sanitizeObservation(capture.observation);
        const row=record.pairs.find(p=>p.side==='YES');
        if(scenario==='SANITIZER'){
          const proof=row.quoteEvidence,original=proof.nativeTicketQuote;
          const bad=[{side:'NO'},{bid:32},{ask:34},{observedAt:stamp(-5000)},{observedAt:stamp(1)},{instrumentId:eventId},{roundKey:'prior'}];
          return bad.map(change=>{
            const copy=structuredClone(record);copy.pairs[0].quoteEvidence.nativeTicketQuote={...original,...change};
            const clean=PublicRecords.sanitizeObservation(copy);
            return [clean.pairs.length,!!clean.pairs[0].quoteEvidence.nativeTicketQuote,clean.pairs[0].quoteEvidence.quoteState];
          });
        }
        return {selected:record.selectedSide,pairs:record.pairs.map(p=>({side:p.side,bid:p.bid,ask:p.ask,
          kind:p.quoteEvidence?.kind,state:p.quoteEvidence?.quoteState,witness:p.quoteEvidence?.nativeTicketQuote?.side||null,
          bound:!p.quoteEvidence?.nativeTicketQuote||(p.quoteEvidence.nativeTicketQuote.instrumentId===record.exchangeContractId
            &&p.quoteEvidence.nativeTicketQuote.roundKey===record.roundKey&&p.quoteEvidence.nativeTicketQuote.observedAt===stamp(0)),
          at:p.observedAt}))};
      },{about,title,ticket,now,scenario});
    }
    for(const scenario of ['YES','NO','SLOW_CAPTURE','PAGE_NEWER','PAGE_OLDER','PAGE_OPPOSITE_DISAGREES','PAGE_SELECTED_DISAGREES','PAGE_LEASE_CONFLICT','PAGE_ERROR',
      'PAGE_INACTIVE_AGREES','PAGE_INACTIVE_DISAGREES','PAGE_UNTRADABLE',
      'CONTRACTS_ARIA','CONTRACTS_CONFLICT','PRICE_ARIA_NAME','PRICE_ARIA_ONLY','PRICE_ARIA_CONFLICT','PRICE_FOREIGN_LABEL',
      'PRICE_LABEL_CONFLICT','PRICE_AMBIGUOUS_ID','PRICE_OTHER_FORM',
      'DISAGREES','HIDDEN','WRONG_STRIKE','WRONG_SIDE','AMBIGUOUS','DUPLICATE_TARGET','REVIEW','CHART_PRICE','HISTORY']){
      await t.test(scenario,async()=>{
        const {pairs,selected}=await read(scenario);
        assert.deepEqual(pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',32.5,33],['NO',65,66.5]]);
        const pageActive=scenario==='PAGE_NEWER';
        assert.ok(pairs.every(p=>p.state===(pageActive?'active':'inactive')&&p.kind===(pageActive?'public-marketdata':'companion-public-book')&&p.bound));
        const expected=['YES','SLOW_CAPTURE','PAGE_OLDER','PAGE_INACTIVE_AGREES','CONTRACTS_ARIA','PRICE_ARIA_NAME'].includes(scenario)?'YES':scenario==='NO'?'NO':null;
        assert.deepEqual(pairs.map(p=>p.witness),[expected==='YES'?'YES':null,expected==='NO'?'NO':null]);
        assert.equal(selected,pageActive?'YES':expected);
        assert.ok(pairs.every(p=>p.at===new Date(now-(pageActive?500:1000)).toISOString()));
      });
    }
    await t.test('reject cross-side, unbound, stale, future and mismatching witness copies without losing the two advisory rows',async()=>{
      assert.deepEqual(await read('SANITIZER'),Array.from({length:7},()=>[2,false,'inactive']));
    });
  }finally{await browser.close();}
});
