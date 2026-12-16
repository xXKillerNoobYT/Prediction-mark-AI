const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;try{({chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright'));}catch{}
for(const mode of ['BUY','CLOSE','CLOSE_WRONG_TARGET','CLOSE_UNKNOWN_TARGET','CLOSE_CONFLICT_TARGET','ORDER_VALID','ORDER_PENDING_CLOSE','ORDER_WRONG_TARGET','ORDER_UNKNOWN_TARGET','ORDER_WRONG_CONTRACT'])test(`offline actual DOM ${mode} mapping and safety boundaries`,{skip:!chromium&&'Set PMAI_PLAYWRIGHT_MODULE to the installed Playwright module'},async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();await page.route('**/*',route=>route.abort());
    await page.setContent(fs.readFileSync(path.join(__dirname,'ticket-fixture.html'),'utf8'));
    for(const file of ['market.js','public-records.js','order-sizing.js','estimate.js','auto-policy.js','proposals.js','ticket.js','live-sync.js'])
      await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../extension',file),'utf8')});
    const source=fs.readFileSync(path.join(__dirname,'../extension/content.js'),'utf8');
    const result=await page.evaluate(async({mode,source})=>{
      const time=Date.parse('2026-11-14T23:34:00Z');Date.now=()=>time;
      if(mode!=='BUY'){
        document.querySelector('form h2').textContent='No · $100.0 or above';
        document.querySelector('#review').textContent='Close all';
        document.querySelector('[role=tab]').textContent='Close';document.querySelector('select').closest('label').remove();
        const quantity=document.querySelector('#quantity');quantity.closest('label').prepend('1 available ');quantity.setAttribute('aria-label','Contracts');
        document.querySelector('#positions').innerHTML='<h2>Your positions</h2><div>$100.0 or above</div><a href="https://robinhood.com/events/synthetic-ticket">1 No · BTC 15 min 6:30–6:45 PM EST @ 30¢</a>';
        if(mode.startsWith('CLOSE_')){
          const target=mode==='CLOSE_WRONG_TARGET'?'<div>$99.0 or above</div>':mode==='CLOSE_CONFLICT_TARGET'?'<div>$99.0 or above</div><div>$100.0 or above</div>':'';
          document.querySelector('#positions').innerHTML='<h2>Your positions</h2><div>'+target+'<a href="https://robinhood.com/events/synthetic-ticket">1 No · BTC 15 min 6:30–6:45 PM EST @ 30¢</a></div><div><div>$100.0 or above</div><a href="https://robinhood.com/events/unrelated">1 Yes · BTC 15 min 6:30–6:45 PM EST @ 30¢</a></div>';
        }
        if(mode.startsWith('ORDER_')){
          const target=mode==='ORDER_UNKNOWN_TARGET'?'':`<div>$${mode==='ORDER_WRONG_TARGET'?'99.0':'100.0'} or above</div>`;
          const contract=mode==='ORDER_WRONG_CONTRACT'?'BTC 15 min · 6:15–6:30 PM EST':'BTC 15 min 6:30–6:45 PM EST';
          document.querySelector('#orders').innerHTML='<h2>Your orders</h2><div>'+target+'<article><a href="https://robinhood.com/events/synthetic-ticket">Order</a><dl><dt>Contract</dt><dd>'+contract+'</dd><dt>Action</dt><dd>Buy</dd><dt>Status</dt><dd>Filled</dd><dt>Contracts</dt><dd>1</dd></dl></article></div><div><div>$100.0 or above</div><article><a href="https://robinhood.com/events/unrelated">Other order</a></article></div>';
          if(mode==='ORDER_PENDING_CLOSE'){
            document.querySelector('#positions a').textContent='2 No · BTC 15 min 6:30–6:45 PM EST @ 30¢';
            document.querySelector('#quantity').closest('label').firstChild.textContent='2 available ';
            const group=document.querySelector('#orders>div');group.querySelector('dd:last-child').textContent='2';
            group.insertAdjacentHTML('beforeend','<article><a href="https://robinhood.com/events/synthetic-ticket">Pending close</a><dl><dt>Contract</dt><dd>'+contract+'</dd><dt>Action</dt><dd>Close</dd><dt>Status</dt><dd>Pending</dd><dt>Contracts</dt><dd>1</dd></dl></article>');
          }
        }
      }
      const title=document.querySelector('h1').textContent;
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const sourceHealth={sourceStatus:'fresh',lastReadAt:new Date(time).toISOString(),lastSourceUpdateAt:new Date(time).toISOString()};
      const spot={price:'$101.00',observedAt:new Date(time).toISOString(),...sourceHealth};
      const acquisition={generation:'fixture-generation',cycleId:1,capturedAt:spot.observedAt,eventReadAt:spot.observedAt,spotReadAt:spot.observedAt,pairSkewMs:0,status:'paired'};
      const o=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-ticket',title,terms,window:terms.window,observedAt:spot.observedAt,sourceHealth,acquisition,
        pairs:[{side:'YES',threshold:'100',condition:'or above',bid:32,ask:33},{side:'NO',threshold:'100.0',condition:'or above',bid:67,ask:68}]});
      const env={enabled:true,observation:o,spot,collectorCommandId:1,liveSyncEnabled:true,strengthThreshold:7,intervalSeconds:1};
      let listener,finalClicks=0;document.querySelector('#review').addEventListener('click',()=>finalClicks++);
      window.chrome={storage:{local:{async get(keys){return Object.fromEntries(keys.map(key=>[key,env[key]]));},async set(value){Object.assign(env,value);}},onChanged:{addListener(){}}},
        runtime:{id:'synthetic',onMessage:{addListener(fn){listener=fn;}},async sendMessage(){return false;}}};
      new Function('location',source)({origin:'https://robinhood.com',pathname:'/events/synthetic-ticket',href:o.sourceUrl});
      const call=(event,commandId,proposal)=>new Promise(resolve=>listener({type:'privateTicket',event,commandId,tabId:1,expiresAt:time+1000,proposal},{id:'synthetic'},resolve));
      const before=await call('READ',1);
      const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',probabilityYes:mode==='BUY'?.8:.9,strength:8,
        inputObservation:{...o,spotContext:spot},roundKey:o.roundKey,inputAsOf:spot.observedAt,expiresAt:new Date(time+30000).toISOString(),inputFingerprint:PublicRecords.marketFingerprint(o,spot)};
      const model=Proposals.build({forecast,observation:o,spot,running:true,entry:{state:mode==='BUY'?'none':'filled',hold:mode!=='BUY'},privateContext:before.snapshot,tabId:1,collectorCommandId:1,threshold:7},time);
      const proposal=model.sides[mode==='BUY'?'YES':'NO'].find(p=>p.mode===(mode==='BUY'?'BUY':'CLOSE'))||model.sides.NO[0];
      const armed=await call('ARM',2,proposal);
      const filled={quantity:document.querySelector('#quantity').value,price:document.querySelector('#limit').value,finalClicks};
      if(!['BUY','CLOSE','ORDER_VALID','ORDER_PENDING_CLOSE'].includes(mode))return {before:before.snapshot,proposal,armed:armed.status,filled};
      const q=document.querySelector('#quantity');q.value='0';q.dispatchEvent(new Event('input',{bubbles:true}));
      const afterEdit=await call('UPDATE',3,proposal),editedQuantity=q.value;
      const rearmed=await call('ARM',4,proposal);document.querySelector('#review').click();
      const afterReview=await call('UPDATE',5,proposal);
      return {before:before.snapshot,proposal,armed:armed.status,filled,afterEdit:afterEdit.status,editedQuantity,rearmed:rearmed.status,afterReview:afterReview.status,finalClicks};
    },{mode,source});
    assert.equal(result.before.ticket.verified,true);
    if(!['BUY','CLOSE','ORDER_VALID','ORDER_PENDING_CLOSE'].includes(mode)){
      if(mode.startsWith('CLOSE_'))assert.equal(result.before.position.state,'unknown');else{assert.equal(result.before.position.state,'held');assert.equal(result.before.orders.state,'unknown');}
      assert.equal(result.proposal.eligible,false);assert.equal(result.armed.kind,'PAUSED');
      assert.equal(result.filled.quantity,'0');assert.equal(result.filled.price,'32¢');assert.equal(result.filled.finalClicks,0);return;
    }
    assert.equal(result.proposal.eligible,true);
    assert.equal(result.armed.kind,'SYNCING');assert.equal(result.filled.quantity,'1');assert.equal(result.filled.finalClicks,0);
    assert.equal(result.filled.price,result.proposal.limits.recommendedCents+'¢');
    assert.equal(result.afterEdit.kind,'PAUSED');assert.equal(result.editedQuantity,'0');assert.equal(result.rearmed.kind,'SYNCING');
    assert.equal(result.afterReview.kind,'PAUSED');assert.equal(result.finalClicks,1);
    if(mode!=='BUY'){assert.equal(result.before.position.side,'NO');assert.equal(result.before.position.quantity,mode==='ORDER_PENDING_CLOSE'?2:1);assert.equal(result.proposal.availableCloseQuantity,1);}
    if(mode==='ORDER_VALID'){assert.equal(result.before.orders.state,'known');assert.equal(result.before.orders.filledEntryQuantity,1);}
    if(mode==='ORDER_PENDING_CLOSE'){assert.equal(result.before.orders.filledEntryQuantity,2);assert.equal(result.before.orders.pendingCloseQuantity,1);}
  }finally{await browser.close();}
});


test('event History blocks a second initial buy without turning a summary into a position or receipt',{skip:!chromium},async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();await page.route('**/*',route=>route.abort());
    await page.setContent(fs.readFileSync(path.join(__dirname,'ticket-fixture.html'),'utf8'));
    for(const file of ['market.js','public-records.js','order-sizing.js','ticket.js'])
      await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../extension',file),'utf8')});
    const checks=await page.evaluate(()=>{
      const time=Date.parse('2026-11-14T23:34:00Z'),title=document.querySelector('h1').textContent;
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const observation=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-ticket',title,terms,window:terms.window,observedAt:new Date(time).toISOString(),pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:32,ask:33}]});
      const location={origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'};
      const env={enabled:true,observation,collectorCommandId:1},host=document.createElement('div');document.body.append(host);
      const placed='<button><h3>$100.00 or above Limit Buy</h3><div>Yes · 2s</div><div>Placed</div></button>';
      const debit=placed.replace('Yes','No').replace('Placed','-$0.18</div><div>1 contract @16¢');
      const rows={placed,debit,wrongTarget:placed.replace('$100','$99'),wrongCondition:placed.replace('above','below'),
        stale:debit.replace('2s','5m'),rejected:placed.replace('Placed','Rejected'),noStatus:placed.replace('Placed',''),
        invalidCost:debit.replace('0.18','0.00'),hidden:placed.replace('<button>','<button hidden>'),
        unrelated:'<h2>About</h2>'+placed,wrongLink:'<a href="/events/old">'+placed+'</a>',
        unbounded:placed.replaceAll('button','div'),badContract:placed};
      const results={};
      for(const [label,row] of Object.entries(rows)){
        host.innerHTML='<h2>History</h2>'+row;
        if(label==='badContract')location.pathname='/events/previous';
        const adapter=Ticket.create({document,location,documentId:'synthetic',readPublic:()=>env,now:()=>time});
        const snap=adapter.readAccount(1);
        results[label]=[OrderSizing.currentEntrySeen(snap),snap.position.state,snap.orders.items?.length??0];
        host.replaceChildren();
        if(OrderSizing.currentEntrySeen(adapter.readAccount(1))!==results[label][0])throw Error('transient History gap: '+label);
      }
      return results;
    });
    for(const [label,actual] of Object.entries(checks))
      assert.deepEqual(actual,[['placed','debit'].includes(label),label==='badContract'?'unknown':'none',0],label);
  }finally{await browser.close();}
});

for(const shape of ['div-heading','generic-row','wrong-target','multiple-rows','hidden-row','history-only','other-round'])test(`bounded private position parser ${shape}`,{skip:!chromium},async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();await page.route('**/*',route=>route.abort());
    await page.setContent(fs.readFileSync(path.join(__dirname,'ticket-fixture.html'),'utf8'));
    for(const file of ['market.js','public-records.js','order-sizing.js','ticket.js'])await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../extension',file),'utf8')});
    const result=await page.evaluate(shape=>{
      const time=Date.parse('2026-11-14T23:34:00Z'),title=document.querySelector('h1').textContent;
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const observation=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-ticket',title,terms,window:terms.window,observedAt:new Date(time).toISOString(),pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:32,ask:33}]});
      const heading=shape==='div-heading'?'<div><span>Your positions</span></div>':'<h2>Your positions</h2>';
      const row=`<div class="private-row" ${shape==='hidden-row'?'hidden':''}><div>$${shape==='wrong-target'?'99.00':'100.00'} or above</div><div><span>3 Yes · BTC 15 min ${shape==='other-round'?'6:15–6:30':'6:30–6:45'} PM EST @ 20¢</span></div></div>`;
      document.querySelector('#positions').outerHTML=`<div>${heading}${shape==='history-only'?'':row}${shape==='multiple-rows'?row:''}</div><h2>History</h2>${row}`;
      const env={enabled:true,observation,collectorCommandId:1};
      const adapter=Ticket.create({document,location:{origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'},documentId:'synthetic',readPublic:()=>env,now:()=>time});
      const position=adapter.readAccount(1).position;
      document.querySelectorAll('.private-row').forEach(row=>row.remove());
      if(OrderSizing.currentEntrySeen(adapter.readAccount(1))!==(position.state==='held'))throw Error('position guard lost or incorrectly inferred');
      return position;
    },shape);
    if(['div-heading','generic-row'].includes(shape)){assert.equal(result.state,'held');assert.equal(result.side,'YES');assert.equal(result.quantity,3);assert.equal(result.availableCloseQuantity,null);}
    else assert.equal(result.state,'unknown');
  }finally{await browser.close();}
});

async function decimalTicketScenario(mode){
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();await page.route('**/*',route=>route.abort());
    await page.setContent(fs.readFileSync(path.join(__dirname,'ticket-fixture.html'),'utf8'));
    for(const file of ['market.js','public-records.js','estimate.js','order-sizing.js','auto-policy.js','ticket.js','order-controller.js'])
      await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../extension',file),'utf8')});
    return await page.evaluate(async mode=>{
      const time=Date.parse('2026-11-14T23:34:00Z'),at=new Date(time).toISOString(),title=document.querySelector('h1').textContent;
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at},spot={price:'$101.00',observedAt:at,...health};
      const observation=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-ticket',title,terms,window:terms.window,observedAt:at,
        sourceHealth:health,acquisition:{generation:'fixture',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
        pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:32,ask:33}]});
      const env={enabled:true,observation,spot,collectorCommandId:1},form=document.querySelector('form'),price=document.querySelector('#limit');
      const adapter=Ticket.create({document,location:{origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'},documentId:'decimal-fixture',readPublic:()=>env,now:()=>time});
      let finalClicks=0;
      const addReview=()=>{
        form.insertAdjacentHTML('beforeend','<h3>Review order</h3><dl><dt>Side</dt><dd>Yes</dd><dt>Action</dt><dd>Buy</dd><dt>Contracts</dt><dd>1</dd><dt>Limit price</dt><dd id="decimal-review-price">$0.29</dd><dt>Fees</dt><dd id="decimal-review-fees">$0.02</dd><dt>Time in force</dt><dd>Good till date</dd><dt>Expiration</dt><dd>November 14, 2026 6:45 PM EST</dd></dl><button type="button" id="decimal-submit">Submit order</button>');
        document.querySelector('#decimal-submit').addEventListener('click',()=>finalClicks++);
      };
      if(mode==='native-preparation'){
        price.value='$0.32';document.querySelector('#review').addEventListener('click',addReview);
        const before=adapter.readAccount(1),controller=OrderController.create({adapter,now:()=>time});
        const proposal={...before.binding,action:'BUY',mode:'BUY',side:'YES',quantity:1,eligible:true,expiresAt:new Date(time+30000).toISOString(),
          limits:{minimumCents:20,recommendedCents:29,maximumCents:40}};
        const result=await controller.prepare(proposal,1),review=adapter.readReview(1,'BUY'),written=price.value;
        controller.pause();if(result.review)await controller.submit(result.review.id,1);
        return {result,review,written,finalClicks,afterPause:controller.status()};
      }
      document.querySelector('#quantity').value='1';addReview();
      if(mode.startsWith('receipt-diagnostic:')){
        const shape=mode.split(':')[1];
        const review=adapter.readReview(1,'BUY');
        let current=true;
        document.querySelector('#decimal-submit').addEventListener('click',()=>{
          if(shape==='still')return;
          if(shape==='gone'){form.remove();return;}
          if(shape==='revoked'){current=false;return;}
          form.querySelector('h3').textContent='Order submitted';
          form.querySelector('dl').insertAdjacentHTML('beforeend',`${shape==='no-id'?'':'<dt>Order ID</dt><dd>synthetic-owned-1</dd>'}
            <dt>Status</dt><dd>Filled</dd><dt>Filled contracts</dt><dd>1</dd><dt>Remaining contracts</dt><dd>0</dd>
            <dt>Total fees</dt><dd>$0.02</dd><dt>Updated at</dt><dd>${shape==='invalid'?new Date(time-1).toISOString():at}</dd>`);
        });
        const result=await adapter.submitOwned(review,1,{expiresAt:time+5000},()=>current);
        return {result,finalClicks};
      }
      document.querySelector('#positions').innerHTML=`<h2>Your positions</h2><article><a href="${observation.sourceUrl}">Position</a><div>$100.00 or above</div><dl><dt>Contract</dt><dd>${title}</dd><dt>Side</dt><dd>Yes</dd><dt>Contracts</dt><dd>1</dd><dt>Average price</dt><dd id="decimal-average">$0.29</dd><dt>Entry fees</dt><dd id="decimal-entry-fees">$0.02</dd></dl></article>`;
      document.querySelector('#orders').innerHTML=`<h2>Your orders</h2><article><a href="${observation.sourceUrl}">Order</a><div>$100.00 or above</div><dl><dt>Contract</dt><dd>${title}</dd><dt>Order ID</dt><dd>decimal-order</dd><dt>Side</dt><dd>Yes</dd><dt>Action</dt><dd>Buy</dd><dt>Status</dt><dd>Filled</dd><dt>Contracts</dt><dd>1</dd><dt>Limit price</dt><dd id="decimal-order-price">$0.29</dd></dl></article>`;
      const readValues=(input,explicit,unit)=>{
        price.value=input;price.placeholder=unit==='dollars'?'$0.01':unit==='cents'?'1¢':'';
        for(const id of ['decimal-review-price','decimal-review-fees','decimal-average','decimal-entry-fees','decimal-order-price'])document.getElementById(id).textContent=explicit;
        const account=adapter.read(1),review=adapter.readReview(1,'BUY');
        return {ticket:account.ticket.limitCents,review:review.limitCents,fees:review.feesCents,average:account.position.averageEntryCents,
          entryFees:account.position.entryFeesCents,receipt:account.orders.items?.[0]?.limitCents,reviewVerified:review.verified,ticketVerified:account.ticket.verified};
      };
      if(mode==='integer-dollar-levels'){
        const mismatches=[];let checked=0;
        for(const bare of [false,true])for(let n=1;n<100;n++){
          const dollars=(n/100).toFixed(2),actual=readValues(bare?dollars:'$'+dollars,'$'+dollars,bare?'dollars':null);checked++;
          if(!actual.ticketVerified||!actual.reviewVerified||['ticket','review','fees','average','entryFees','receipt'].some(key=>actual[key]!==n))
            mismatches.push({bare,expected:n,actual});
        }
        return {checked,mismatches,finalClicks};
      }
      const positives=[['$0.291','$0.291',null,29.1],['29.1¢','29.1¢',null,29.1],['29¢','29¢',null,29],['0.291','$0.291','dollars',29.1],
        ['29.1','29.1¢','cents',29.1],['$0.000000001','$0.000000001',null,.0000001],['$000.2900','$000.2900',null,29]];
      const positiveResults=positives.map(([input,explicit,unit,expected])=>({input,expected,actual:readValues(input,explicit,unit)}));
      const invalid=['$0.29¢','$0.290000000000000001','29.0000000000000001¢','$90071992547409.93','$1e-2','1e-2','Infinity','NaN','0x10',
        '29.','.29','-0.29','$-0.29','$0,29','29¢$','29 ¢','$ 0.29'];
      const invalidResults=invalid.map(input=>({input,actual:readValues(input,input,'dollars')}));
      price.value='$0.29';price.placeholder='29¢';const ambiguous=adapter.read(1).ticket;
      price.value='0.29';price.placeholder='';const unitMissing=adapter.read(1).ticket;
      return {positiveResults,invalidResults,ambiguous,unitMissing,finalClicks};
    },mode);
  }finally{await browser.close();}
}

test('all 99 dollar cent levels remain exact in native ticket review receipt and position parsing',{skip:!chromium},async()=>{
  const result=await decimalTicketScenario('integer-dollar-levels');assert.equal(result.checked,198);assert.deepEqual(result.mismatches,[]);assert.equal(result.finalClicks,0);
});

test('receipt diagnostic reports only observed original-review failures without changing acceptance',{skip:!chromium},async()=>{
  const expected={still:'review_still_visible',gone:'review_gone','no-id':'receipt_id_unverified',invalid:'receipt_fields_unverified',valid:undefined,revoked:undefined};
  for(const [shape,diagnostic] of Object.entries(expected)){
    const {result,finalClicks}=await decimalTicketScenario(`receipt-diagnostic:${shape}`);
    assert.equal(result.clicked,true,shape);assert.equal(finalClicks,1,shape);
    assert.equal(result.receiptDiagnostic,diagnostic,shape);
    if(shape==='valid')assert.equal(result.receipt?.status,'FILLED');
    else assert.equal(result.receipt,undefined,shape);
  }
});
test('fractional cents stay fractional and ambiguous malformed or lossy amounts remain unverified',{skip:!chromium},async()=>{
  const result=await decimalTicketScenario('fractional-and-invalid');
  for(const {input,expected,actual} of result.positiveResults){
    assert.equal(actual.ticketVerified,true,input);
    for(const key of ['ticket','review','fees','average','entryFees','receipt'])assert.equal(actual[key],expected,input+' '+key);
    assert.equal(actual.reviewVerified,Number.isInteger(expected),input+' review');
  }
  for(const {input,actual} of result.invalidResults){
    for(const key of ['ticket','review','fees','average','entryFees','receipt'])assert.equal(actual[key],null,input+' '+key);
    assert.equal(actual.reviewVerified,false,input);
  }
  assert.equal(result.ambiguous.verified,false);assert.equal(result.ambiguous.reason,'limit_price_unit');assert.equal(result.finalClicks,0);
  assert.equal(result.unitMissing.verified,false);assert.equal(result.unitMissing.reason,'limit_price_unit');assert.equal(result.unitMissing.limitCents,null);
});
test('native dollar preparation verifies exactly 29 cents and Stop prevents submission',{skip:!chromium},async()=>{
  const result=await decimalTicketScenario('native-preparation');assert.equal(result.result.kind,'REVIEW_READY');
  assert.equal(result.review.verified,true);assert.equal(result.review.limitCents,29);assert.equal(result.review.feesCents,2);
  assert.equal(result.written,'$0.29');assert.equal(result.afterPause.kind,'PAUSED');assert.equal(result.finalClicks,0);
});
