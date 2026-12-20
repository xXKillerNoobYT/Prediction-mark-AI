'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const source=fs.readFileSync(require.resolve('../extension/predict-history.js'),'utf8');

for(const known of [false,true])test('hidden History preserves neighbor and focus, known reference '+known,async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();
    await page.route('**/*',route=>route.abort());
    await page.setContent('<input id="search"><main><article><button type="button" aria-expanded="false" id="newest">'+
      '$123.10 or above Limit Buy<br>Yes · 15m<br>-$0.83<br>2 contracts @39¢</button></article>'+
      '<article><button type="button" id="old" aria-expanded="true">Earlier disclosure</button></article></main>');
    await page.evaluate(known=>{
      const newest=document.getElementById('newest'),old=document.getElementById('old');
      document.getElementById('search').focus();
      Object.defineProperty(document,'visibilityState',{value:'hidden'});
      document.hasFocus=()=>false;
      window.clicks=[];
      newest.addEventListener('click',()=>{
        const expand=newest.getAttribute('aria-expanded')==='false';
        clicks.push(expand?'expand':'collapse');
        newest.setAttribute('aria-expanded',String(expand));
        if(!expand){newest.nextElementSibling?.remove();return;}
        if(known){
          const fields={'Order ID':'ref','Action':'Buy',Side:'Yes','Order status':'Filled',Contracts:'2','Filled quantity':'2 of 2',
            'Limit price':'45¢','Commission and fees':'5¢','Updated at':'2026-12-09T01:01:00Z'};
          newest.insertAdjacentHTML('afterend','<div><dl>'+Object.entries(fields).map(([k,v])=>'<dt>'+k+'</dt><dd>'+v+'</dd>').join('')+
            '</dl><a href="/events/synthetic">View Event</a></div>');
          return;
        }
        newest.insertAdjacentHTML('afterend','<div>Event<br>Will the price of bitcoin be above $123.1 at the end of time period '+
          'Dec 8 - 8:00PM EST to 8:15PM EST?<br>Order status<br>Filled<br>Submitted<br>Dec 8, 2026<br>'+
          'Limit price<br>$0.45<br>Avg filled price<br>$0.39<br>Filled quantity<br>2 of 2<br>'+
          'Commission and fees<br>$0.05<br>Total cost<br>$0.83<br><a href="/events/different-slug">View Event</a></div>');
      });
      old.addEventListener('click',()=>clicks.push('older'));
      window.mockRuntime={id:'fixture',getURL:name=>'chrome-extension://fixture/'+name,
        onMessage:{addListener:fn=>window.receive=fn},sendMessage:result=>window.complete(result)};
    },known);
    await page.addScriptTag({content:'((location,chrome,navigator)=>{\n'+source+
      '\n})({href:"https://robinhood.com/account/history?type=eventContracts"},{runtime:mockRuntime},{userActivation:{hasBeenActive:false}});'});
    const result=await page.evaluate(async known=>{
      const confirmations=PredictHistory.confirmationHints([{marketWindow:{start:'2026-12-09T01:00Z',end:'2026-12-09T01:15Z'},
        roundKey:'synthetic|123.10',side:'YES',quantity:2,priceCents:45,limitCents:45}]);
      const reply=await new Promise(resolve=>{
        window.complete=resolve;
        receive({type:'predictHistoryRead',requestId:'fixture',...(known?{orderIds:['ref'],knownHints:confirmations}:{orderIds:[],confirmations}),expandMatching:true,checkRefresh:true},
          {id:'fixture',url:mockRuntime.getURL('background.js')},()=>{});
      });
      return {matches:reply.matches??[],ids:reply.rows.map(r=>r.brokerOrderId),read:reply.readSafe,safe:reply.refreshSafe===true,focus:document.activeElement.id,clicks,
        expanded:Array.from(document.querySelectorAll('button[aria-expanded="true"]'),b=>b.id)};
    },known);
    assert.deepEqual(result,{ids:known?['ref']:[],read:true,matches:known?[]:[{index:0,priceCents:39,feeCents:5}],safe:false,
      focus:'search',clicks:['expand','collapse'],expanded:['old']});
  }finally{await browser.close();}
});
