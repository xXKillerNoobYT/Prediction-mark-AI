'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
async function scenario(browser,mode,side='YES'){
  const page=await browser.newPage();
  try{
    await page.route('**/*',route=>route.abort());
    await page.setContent('<h1>BTC 15 min · 6:30–6:45 PM EST</h1><form></form>');
    for(const file of ['market','public-records','estimate','order-sizing','auto-policy','ticket'])
      await page.addScriptTag({path:require.resolve('../extension/'+file+'.js')});
    return await page.evaluate(async ({mode,side})=>{
      const label=side==='YES'?'Yes':'No';
      const base=Date.parse('2026-11-14T23:34:00Z'),title=document.querySelector('h1').textContent;
      const form=document.querySelector('form'),at=new Date(base).toISOString(),sourceUrl='https://robinhood.com/events/synthetic';
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const observation=PublicRecords.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:at,
        sourceHealth:{sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at},
        pairs:['YES','NO'].map(side=>({side,threshold:'100.00',condition:'or above',bid:29,ask:30}))});
      const env={enabled:true,observation,collectorCommandId:1};
      let tick=base,clicks=0,polls=0,done=0,result;
      const adapter=Ticket.create({document,location:{origin:'https://robinhood.com',pathname:'/events/synthetic'},
        documentId:'doc',readPublic:()=>env,now:()=>tick});
      const binding=adapter.readAccount(1).binding;
      const id='<dt>Order ID</dt><dd>synthetic-id</dd>',updated='<dt>Updated at</dt><dd>'+new Date(base+1).toISOString()+'</dd>';
      if(mode.startsWith('partial')){
        form.innerHTML='<h2>'+label+' · $100.00 or above</h2><dl>'+id+updated+
          '<dt>Action</dt><dd>Buy</dd><dt>Side</dt><dd>Yes</dd><dt>Contracts</dt><dd>3</dd><dt>Order status</dt><dd>Partially filled</dd>'+
          '<dt>Filled quantity</dt><dd>1 of 3</dd><dt>Limit price</dt><dd>29¢</dd><dt>Commission and fees</dt><dd>$0.02</dd>'+
          (mode==='partial-conflict'?'<dt>Remaining contracts</dt><dd>3</dd>':'')+'</dl>';
        tick++;
        return adapter.readOwned({...binding,brokerOrderId:'synthetic-id',side:'YES',quantity:3,limitCents:29,lastReceipt:{sourceUpdatedAt:base}});
      }
      form.innerHTML='<header><span>'+label+' · $100.00 or above</span><button type="button">Buy Yes</button><button type="button">Buy No</button></header>'+
        '<label>Buy in <select><option>Contracts</option></select></label><label>Contracts <input value="0"></label>'+
        '<label>Limit Price <input placeholder="0.1¢"></label><label>Time in force <select><option>Good till date</option></select></label>'+
        '<button type="button" id="review">Review order</button>';
      form.querySelector('#review').onclick=()=>{
        form.innerHTML='<div><header><span>'+label+' · $100.00 or above</span></header><div id="body">'+
          '<div><span>Contracts</span><span>1</span></div><div><span>Limit Price</span><span>29¢</span></div><span>Bid 29¢ · Ask 30¢</span>'+
          '<div><span>Time in Force</span><span>Good till date</span></div><div><span>Est. Cost</span><span>$0.31</span></div>'+
          '<span>$0.02 commissions and fees</span><div><div><span>Order Summary</span></div><p> You’re placing a limit order to buy 1 contract of '+label+' · $100.00 or above that expires tomorrow at 6:45 PM. You agree to synthetic terms.</p></div>'+
          '<button type="button">Buy</button><button type="button">Edit</button></div></div>';
        const body=form.querySelector('#body');
        body.querySelector('button').onclick=()=>{
          clicks++;tick++;
          result=document.createElement('div');
          result.innerHTML='<h2>$100.00 or above order is complete</h2><p>Your order to buy 1 contract of '+label+' · $100.00 or above at 28¢ is complete.</p>'+
            '<dl><dt>Filled quantity</dt><dd>1 of 1</dd></dl><button type="button">Done</button>';
          result.querySelector('button').onclick=()=>done++;
          body.replaceWith(result);
        };
      };
      const prepared=await adapter.prepare({...binding,action:'BUY',mode:'BUY',side,quantity:1,limits:{recommendedCents:29}},1);
      if(!prepared.verified)throw Error(prepared.reason);
      const review={...prepared,id:'review',fingerprint:'fingerprint'};
      const permit={reviewId:review.id,reviewFingerprint:review.fingerprint,attemptId:'attempt',submitRequestId:'request',
        binding:{...binding,generation:1},expiresAt:base+(mode==='expires'?290:1500)};
      window.setTimeout=(resume,delay)=>{
        if(delay!==40)return 0;
        polls++;tick+=delay;
        const dl=result.querySelector('dl');
        if(mode.startsWith('time-')){
          if(polls===3)dl.insertAdjacentHTML('beforeend',mode==='time-stale'?updated.replace(new Date(base+1).toISOString(),new Date(base-1).toISOString()):updated);
          if(polls===5){
            if(mode==='time-change')dl.lastElementChild.textContent=new Date(base+2).toISOString();
            if(mode==='time-duplicate')dl.insertAdjacentHTML('beforeend',updated);
            if(mode==='time-clone')dl.replaceWith(dl.cloneNode(true));
            if(mode==='time-control')result.querySelector('button').replaceWith(result.querySelector('button').cloneNode(true));
            if(mode==='time-side')result.querySelector('p').textContent=result.querySelector('p').textContent.replace(label,side==='YES'?'No':'Yes');
            if(mode==='time-roll')env.collectorCommandId++;
          }
          if(polls===8&&mode!=='time-missing')result.querySelector('dl').insertAdjacentHTML('beforeend',id);
          queueMicrotask(resume);
          return;
        }
        if(polls===4&&mode==='clone')result.querySelector('button').replaceWith(result.querySelector('button').cloneNode(true));
        if(polls===5&&['split','changed','missing-time'].includes(mode))dl.insertAdjacentHTML('beforeend',id);
        if(polls===8&&!mode.startsWith('missing')){
          if(mode==='changed')dl.lastElementChild.textContent='other';
          dl.insertAdjacentHTML('beforeend',(['split','changed'].includes(mode)?'':id)+updated);
        }
        queueMicrotask(resume);
      };
      const outcome=await adapter.submitOwned(review,1,permit,()=>!['stop','time-stop'].includes(mode)||polls<6);
      return {outcome,clicks,done,polls};
    },{mode,side});
  }finally{await page.close();}
}
test('a replaced Review observes a delayed reference only in the same unchanged confirmation within the original poll budget',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const mode of ['delayed','split','missing','missing-time','clone','changed','stop','expires']){
      const {outcome,clicks,done,polls}=await scenario(browser,mode);
      assert.equal(clicks,1,mode);assert.equal(done,0,mode);assert.ok(polls<=25,mode);
      if(['delayed','split'].includes(mode)){
        assert.equal(outcome.receipt?.brokerOrderId,'synthetic-id',mode);
        assert.equal(outcome.receipt.status,'FILLED');
      }else{
        assert.equal(outcome.clicked,true);assert.equal(outcome.receipt,undefined,mode);
        if(mode.startsWith('missing')){
          assert.equal(outcome.completion.attemptId,'attempt');
          assert.equal(JSON.stringify(outcome).includes('synthetic-id'),false);
        }
        if(['clone','changed','stop'].includes(mode))assert.equal(outcome.completion,undefined,mode);
      }
    }
  }finally{await browser.close();}
});
test('a native known-order read distinguishes a consistent partial fill from contradictory counts',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const read=await scenario(browser,'partial');
    assert.equal(read.kind,'receipt');
    assert.deepEqual([read.receipt.status,read.receipt.filledQuantity,read.receipt.remainingQuantity,read.receipt.feeCents],
      ['PARTIALLY_FILLED',1,2,2]);
    assert.deepEqual(await scenario(browser,'partial-conflict'),{kind:'conflict'});
  }finally{await browser.close();}
});
for(const side of ['YES','NO'])test(side+' same confirmation receives timestamp before broker ID',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const {outcome,clicks,done,polls}=await scenario(browser,'time-first',side);
    assert.equal(clicks,1);
    assert.equal(done,0);
    assert.equal(outcome.receipt?.brokerOrderId,'synthetic-id');
    assert.equal(outcome.receipt.status,'FILLED');
    assert.equal(outcome.receipt.side,side);
    assert.equal(outcome.receipt.sourceUpdatedAt,Date.parse('2026-11-14T23:34:00.001Z'));
    assert.equal(outcome.donePending,true);
    assert.equal(polls,8);
  }finally{await browser.close();}
});
test('a timestamp alone or a change during confirmation cannot verify a fill',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const mode of ['missing','change','duplicate','clone','control','side','roll','stop','stale']){
      const {outcome,clicks,done,polls}=await scenario(browser,'time-'+mode);
      assert.equal(clicks,1,mode);
      assert.equal(done,0,mode);
      assert.equal(outcome.clicked,true,mode);
      assert.equal(outcome.receipt,undefined,mode);
      assert.equal(outcome.donePending,undefined,mode);
      assert.ok(polls<=25,mode);
    }
  }finally{await browser.close();}
});
