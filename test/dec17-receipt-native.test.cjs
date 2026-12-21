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
      const late=mode.startsWith('late-');
      let tick=base,clicks=0,polls=0,done=0,result,originalBody;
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
          result.querySelector('button').onclick=()=>{
            done++;
            if(!late||mode==='late-stuck')return;
            result.remove();
            if(mode==='late-compact')return;
            const heldSide=mode==='late-pending'?(side==='YES'?'No':'Yes'):label;
            const quantity=mode==='late-quantity'?2:1,price=mode==='late-price'?27:28;
            document.body.insertAdjacentHTML('beforeend','<section><h2>Your positions</h2><span>$100.00 or above</span><p>'+
              quantity+' '+heldSide+' · '+title+' @ '+price+'¢</p></section>');
          };
          if(mode==='late-pending'||mode==='late-swapped'){
            body.innerHTML='<h2>'+label+' · $100.00 or above</h2><dl>'+id+updated+
              '<dt>Action</dt><dd>Buy</dd><dt>Side</dt><dd>'+label+'</dd><dt>Contracts</dt><dd>1</dd>'+
              '<dt>Order status</dt><dd>Pending</dd><dt>Filled quantity</dt><dd>0</dd><dt>Remaining contracts</dt><dd>1</dd>'+
              '<dt>Limit price</dt><dd>29¢</dd></dl>';
          }
          if(late)originalBody=body;
          else body.replaceWith(result);
        };
      };
      const prepared=await adapter.prepare({...binding,action:'BUY',mode:'BUY',side,quantity:1,limits:{recommendedCents:29}},1);
      if(!prepared.verified)throw Error(prepared.reason);
      const review={...prepared,id:'review',fingerprint:'fingerprint'};
      const permit={reviewId:review.id,reviewFingerprint:review.fingerprint,attemptId:'attempt',submitRequestId:'request',
        binding:{...binding,generation:1},expiresAt:base+(mode==='expires'?290:1500)};
      if(late)permit.observeUntil=base+60000;
      window.setTimeout=(resume,delay)=>{
        if(late){
          if(![40,200].includes(delay))return 0;
          tick+=delay;
          if(originalBody&&tick>=base+39000){
            if(mode==='late-stop')adapter.cancelObservation();
            if(mode==='late-action')document.body.click();
            if(mode==='late-market')env.collectorCommandId++;
            if(mode==='late-foreign')result.querySelector('p').textContent='Unrelated order';
            result.querySelector('dl').insertAdjacentHTML('beforeend',mode==='late-compact'?
              '<dt>Payout if correct</dt><dd>$1.00</dd>':id+'<dt>Updated at</dt><dd>'+new Date(tick).toISOString()+'</dd>');
            if(mode==='late-swapped')result.querySelectorAll('dd')[1].textContent='different-id';
            originalBody.replaceWith(result);originalBody=null;
            if(mode==='late-remount')result.replaceWith(result.cloneNode(true));
          }
          queueMicrotask(resume);return 0;
        }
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
      if(late){
        const request={attemptId:'attempt',submitRequestId:'request',reviewId:review.id,generation:1,observeUntil:permit.observeUntil};
        const observed=await adapter.observeCompletion(request,()=>true);
        const duplicate=await adapter.observeCompletion(request,()=>true);
        const facts=observed?.receipt||observed?.completion;
        const proof={...request,observedAt:facts?.observedAt,...(observed?.receipt?
          {brokerOrderId:facts.brokerOrderId,sourceUpdatedAt:facts.sourceUpdatedAt}:{})};
        if(mode==='late-wrong-proof')proof.reviewId='other';
        let positionVerified=null;
        const dismissed=await adapter.dismissCompletion(proof,()=>true,verified=>{positionVerified=verified;});
        const replay=await adapter.dismissCompletion(proof,()=>true);
        return {outcome,observed,duplicate,dismissed,positionVerified,replay,clicks,done,elapsed:tick-base};
      }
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

for(const side of ['YES','NO'])test(side+' late Manual confirmation preserves original Review ownership through the read-only wait',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const gone=['late-filled','late-pending','late-compact','late-quantity','late-price'];
    for(const mode of [...gone,'late-swapped','late-stuck','late-wrong-proof','late-remount','late-action','late-market','late-foreign','late-stop']){
      const r=await scenario(browser,mode,side);
      assert.equal(r.outcome.observationPending,true,mode);
      assert.equal(r.clicks,1,mode);
      assert.equal(r.duplicate,null,mode);
      assert.equal(r.replay,false,mode);
      assert.equal(r.done,gone.includes(mode)||mode==='late-stuck'?1:0,mode);
      assert.equal(r.dismissed,gone.includes(mode),mode);
      assert.equal(r.positionVerified,gone.includes(mode)?mode==='late-filled':null,mode);
      if(mode==='late-pending'||mode==='late-swapped')assert.equal(r.outcome.receipt?.status,'PENDING',mode);
      if(gone.includes(mode)&&mode!=='late-compact'){
        assert.equal(r.observed.receipt.brokerOrderId,'synthetic-id');
        assert.equal(r.observed.receipt.side,side);
        assert.ok(r.elapsed>=39000);
      }else if(mode==='late-compact'){
        assert.equal(r.observed.completion.priceCents,28);
        assert.equal(r.observed.receipt,undefined);
      }else if(!['late-stuck','late-wrong-proof'].includes(mode))assert.equal(r.observed,null,mode);
    }
  }finally{await browser.close();}
});
