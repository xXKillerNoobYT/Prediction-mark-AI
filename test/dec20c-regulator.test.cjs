'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const source=fs.readFileSync(require.resolve('../extension/predict-history.js'),'utf8');

test('inactive account History with real link roles closes the retained row and can reread it',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();
    await page.route('**/*',route=>route.abort());
    await page.setContent('<main><article><button type="button" aria-expanded="false">'+
      '$12,345.10 or above Payout<br>No · Dec 8<br>+$0.00</button></article></main>');
    await page.evaluate(()=>{
      Object.defineProperty(document,'visibilityState',{value:'hidden'});
      document.hasFocus=()=>false;
      const button=document.querySelector('button');
      window.clicks=[];
      document.addEventListener('click',event=>{clicks.push(event.target.tagName);});
      button.addEventListener('click',()=>{
        let details=button.nextElementSibling;
        if(!details){
          details=document.createElement('div');
          details.innerHTML='Event<br>Will the price of bitcoin be above $12,345.10 at the end of time period '+
            'Dec 8 - 8:00PM EST to 8:15PM EST?<br>Settlement time<br>Dec 8, 2026 at 6:20 PM MST<br>'+
            'Settlement price<br>$0.00<br>Quantity<br>1<br>Realized loss<br>$0.39<br>'+
            'Futures, options on futures, and cleared swaps trading is offered through Robinhood Derivatives, LLC, '+
            'a registered futures commission merchant with the <br><a role="link" href="https://www.cftc.gov/">CFTC</a>'+
            '<br> and <br><a role="link" href="https://www.nfa.futures.org/">NFA</a><br> Member.<br>'+
            '<a role="link" href="/events/test?source=event_contract_payout&amp;contract=12345678-1234-1234-1234-123456789abc">View Event</a>';
          button.after(details);
        }
        const open=button.getAttribute('aria-expanded')==='false';
        button.setAttribute('aria-expanded',String(open));
        details.style.cssText=open?'':'height:0;overflow:hidden;visibility:hidden';
      });
      window.mockRuntime={id:'fixture',getURL:name=>'chrome-extension://fixture/'+name,
        onMessage:{addListener:fn=>window.receive=fn},sendMessage:result=>window.complete(result)};
    });
    await page.addScriptTag({content:'((location,chrome,navigator,Date)=>{\n'+source+
      '\n})({href:"https://robinhood.com/account/history?type=eventContracts"},{runtime:mockRuntime},'+
      '{userActivation:{hasBeenActive:false}},class extends Date{static now(){return Date.parse("2026-12-20T02:00Z")}});'});
    const read=()=>page.evaluate(()=>new Promise(resolve=>{
      window.complete=resolve;
      window.receive({type:'predictHistoryRead',requestId:'test',orderIds:[],readHistoricalFills:true,
        expandHistorical:true,historyCursor:0},{id:mockRuntime.id,url:mockRuntime.getURL('background.js')},()=>{});
    }));
    for(let i=0;i<2;i++){
      const {historicalPayouts,historyPage}=await read();
      assert.equal(historyPage.unverified,0);
      assert.equal(historicalPayouts.length,1);
      assert.equal(historicalPayouts[0].reportedGrossCents,-39);
      assert.equal(await page.locator('button').getAttribute('aria-expanded'),'false');
    }
    await page.evaluate(()=>document.querySelector('a').href='https://example.invalid/');
    assert.equal((await read()).historyPage.unverified,1);
    assert.deepEqual(await page.evaluate(()=>window.clicks),Array(4).fill('BUTTON'));
  }finally{await browser.close();}
});
