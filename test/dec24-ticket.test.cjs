'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
let browser,page;
const fixture=fs.readFileSync(require.resolve('./ticket-fixture.html'),'utf8');
before(async()=>{
  browser=await chromium.launch({headless:true,...(process.env.PMAI_TEST_EDGE==='1'?{channel:'msedge'}:{})});
  page=await browser.newPage({offline:true});
  await page.route('**/*',r=>r.abort());
  await page.setContent(fixture);
  for(const file of ['market','public-records','order-sizing','auto-policy','ticket'])
    await page.addScriptTag({path:require.resolve('../extension/'+file+'.js')});
});
after(async()=>{await browser?.close();});
async function run(side,action,quantity,fault=''){
  return page.evaluate(async({fixture,side,action,quantity,fault})=>{
    document.body.innerHTML=fixture.slice(fixture.indexOf('<h1>'));
    const form=document.querySelector('form'),price=form.querySelector('#limit'),qty=form.querySelector('#quantity');
    const tab=form.querySelector('[role=tab]'),mode=form.querySelector('select'),review=form.querySelector('#review');
    const label=side==='YES'?'Yes':'No',target=label+' · $100.00 or above';
    tab.textContent=action==='BUY'?'Buy '+label:'Close';
    form.querySelector('h2').textContent=target;
    qty.max='8';
    if(action==='CLOSE'){
      mode.closest('label').remove();
      qty.closest('label').firstChild.textContent='Contracts 8 available ';
    }
    price.closest('label').firstChild.textContent='Limit Price Bid 31¢ · Ask 32¢ ';
    const heading=document.querySelector('h1').textContent;
    const now=Date.parse('2026-11-14T23:34:00Z'),url='https://robinhood.com/events/synthetic-ticket';
    const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",heading,null);
    const observation={title:heading,terms,conflicts:[],window:terms.window,roundKey:'synthetic-ticket',sourceUrl:url,observedAt:new Date(now).toISOString(),
      pairs:['YES','NO'].map(side=>({side,threshold:'100.00',condition:'or above',bid:31,ask:32}))};
    const ticket=Ticket.create({document,location:new URL(url),documentId:'test',now:()=>now,
      readPublic:()=>({enabled:true,observation,collectorCommandId:1})});
    if(fault==='disabled')qty.setAttribute('aria-disabled','true');
    if(fault==='inert')price.closest('label').inert=true;
    if(fault==='disabled mode')mode.disabled=true;
    if(fault==='conflicting label'){qty.setAttribute('aria-label','Contracts');qty.closest('label').firstChild.textContent='Dollars ';}
    if(fault==='conflicting unit')price.placeholder='$0.01';
    if(fault==='dollar price')price.value='$0.32';
    if(fault==='dollar amount')mode.selectedOptions[0].textContent='Dollars';
    if(fault==='dollar placeholder')qty.placeholder='$0.00';
    if(fault==='close dollar selector')qty.closest('label').insertAdjacentHTML('beforebegin','<label>Sell in <select><option selected>Dollars</option></select></label>');
    if(fault==='mode changed')qty.addEventListener('input',()=>mode.selectedOptions[0].textContent='Dollars');
    if(fault==='layout changed'){
      const box=document.createElement('div');
      form.prepend(box);
      box.append(qty.closest('label'),price.closest('label'));
      qty.addEventListener('input',()=>price.closest('label').firstChild.textContent='Limit Price Bid 32¢ · Ask 33¢ ');
    }
    if(fault==='conflicting selector')mode.parentElement.insertAdjacentHTML('afterend','<button type="button" role="combobox" aria-label="Buy in">Dollars</button>');
    if(fault==='side change')qty.addEventListener('input',()=>form.querySelector('h2').textContent='Yes · $100.00 or above');
    if(fault==='disabled Review')review.setAttribute('aria-disabled','true');
    if(fault==='unknown direction')form.querySelector('h2').textContent='Up · $100.00 or above';
    if(fault==='duplicate title')document.querySelector('h1').insertAdjacentHTML('afterend','<h1>Different market</h1>');
    if(fault==='disabled action')tab.disabled=true;
    if(fault==='stop')qty.addEventListener('input',()=>active=false);
    let active=true,reviews=0,submits=0;
    review.onclick=()=>{
      reviews++;
      const data={Contract:heading,Side:label,Action:action==='BUY'?'Buy':'Sell',Contracts:qty.value,
        'Limit price':price.value,Fees:'2¢','Time in force':'Good till date',Expiration:'tomorrow at 6:45 PM'};
      form.innerHTML='<h2>Review order</h2><h3>'+target+'</h3><dl>'+Object.entries(data).map(([k,v])=>'<dt>'+k+'</dt><dd>'+v+'</dd>').join('')+'</dl><button type="button">Submit order</button>';
      form.querySelector('button').onclick=()=>submits++;
    };
    const proposal={action,mode:action,side,quantity,roundKey:observation.roundKey,limits:{recommendedCents:37}};
    const result=await ticket.prepare(proposal,1,()=>active);
    return {verified:result.verified,reason:result.reason,side:result.side,quantity:result.quantity,limit:result.limitCents,
      price:price.value,count:qty.value,reviews,submits};
  },{fixture,side,action,quantity,fault});
}
for(const side of ['YES','NO'])for(const action of ['BUY','CLOSE'])for(const quantity of [1,8]){
  test(action+' '+side+' '+quantity+' at 37 cents reaches only matching Review',async()=>{
    const result=await run(side,action,quantity,quantity===8?'dollar price':'');
    assert.deepEqual(result,{verified:true,reason:null,side,quantity,limit:37,price:quantity===8?'$0.37':'37¢',count:String(quantity),reviews:1,submits:0});
  });
}
for(const side of ['YES','NO'])test('reordered fields and a dynamic quote caption preserve the explicit '+side+' limit',async()=>{
  const result=await run(side,'BUY',8,'layout changed');
  assert.deepEqual(result,{verified:true,reason:null,side,quantity:8,limit:37,price:'37¢',count:'8',reviews:1,submits:0});
});
for(const fault of ['disabled','inert','disabled mode','disabled action','conflicting label','conflicting unit','conflicting selector','dollar amount',
  'mode changed','dollar placeholder','close dollar selector',
  'unknown direction','duplicate title','disabled Review','side change','stop']){
  test('no Review on '+fault,async()=>{
    const result=await run('NO',['side change','close dollar selector'].includes(fault)?'CLOSE':'BUY',8,fault);
    assert.equal(result.reviews,0,fault);
    assert.equal(result.submits,0);
    assert.equal(result.verified,false);
    if(!['side change','mode changed','stop','disabled Review'].includes(fault))assert.equal(result.count,'0');
    if(['side change','mode changed','stop'].includes(fault))assert.equal(result.price,'32¢');
  });
}
