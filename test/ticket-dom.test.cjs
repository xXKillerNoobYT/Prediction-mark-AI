const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;try{({chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright'));}catch{}
for(const mode of ['BUY','CLOSE','CLOSE_WRONG_TARGET','CLOSE_UNKNOWN_TARGET','CLOSE_CONFLICT_TARGET'])test(`offline actual DOM ${mode} mapping and safety boundaries`,{skip:!chromium&&'Set PMAI_PLAYWRIGHT_MODULE to the installed Playwright module'},async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();await page.route('**/*',route=>route.abort());
    await page.setContent(fs.readFileSync(path.join(__dirname,'ticket-fixture.html'),'utf8'));
    for(const file of ['market.js','public-records.js','estimate.js','proposals.js','ticket.js','live-sync.js'])
      await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../extension',file),'utf8')});
    const source=fs.readFileSync(path.join(__dirname,'../extension/content.js'),'utf8');
    const result=await page.evaluate(async({mode,source})=>{
      const time=Date.parse('2026-11-14T23:34:00Z');Date.now=()=>time;
      if(mode!=='BUY'){
        document.querySelector('form h2').textContent='No · $100.0 or above';
        document.querySelector('[role=tab]').textContent='Close';document.querySelector('select').closest('label').remove();
        const quantity=document.querySelector('#quantity');quantity.closest('label').prepend('1 available ');quantity.setAttribute('aria-label','Contracts');
        document.querySelector('#positions').innerHTML='<h2>Your positions</h2><div>$100.0 or above</div><a href="https://robinhood.com/events/synthetic-ticket">1 No · BTC 15 min 6:30–6:45 PM EST @ 30¢</a>';
        if(mode!=='CLOSE'){
          const target=mode==='CLOSE_WRONG_TARGET'?'<div>$99.0 or above</div>':mode==='CLOSE_CONFLICT_TARGET'?'<div>$99.0 or above</div><div>$100.0 or above</div>':'';
          document.querySelector('#positions').innerHTML='<h2>Your positions</h2><div>'+target+'<a href="https://robinhood.com/events/synthetic-ticket">1 No · BTC 15 min 6:30–6:45 PM EST @ 30¢</a></div><div><div>$100.0 or above</div><a href="https://robinhood.com/events/unrelated">1 Yes · BTC 15 min 6:30–6:45 PM EST @ 30¢</a></div>';
        }
      }
      const title=document.querySelector('h1').textContent;
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const spot={price:'$101.00',observedAt:new Date(time).toISOString()};
      const o=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic-ticket',title,terms,window:terms.window,observedAt:spot.observedAt,
        pairs:[{side:'YES',threshold:'100',condition:'or above',bid:32,ask:33},{side:'NO',threshold:'100.0',condition:'or above',bid:67,ask:68}]});
      const env={enabled:true,observation:o,spot,collectorCommandId:1,liveSyncEnabled:true,strengthThreshold:7,intervalSeconds:1};
      let listener,finalClicks=0;document.querySelector('#review').addEventListener('click',()=>finalClicks++);
      window.chrome={storage:{local:{async get(keys){return Object.fromEntries(keys.map(key=>[key,env[key]]));},async set(value){Object.assign(env,value);}},onChanged:{addListener(){}}},
        runtime:{id:'synthetic',onMessage:{addListener(fn){listener=fn;}},async sendMessage(){return false;}}};
      new Function('location',source)({origin:'https://robinhood.com',pathname:'/events/synthetic-ticket',href:o.sourceUrl});
      const call=(event,commandId,proposal)=>new Promise(resolve=>listener({type:'privateTicket',event,commandId,tabId:1,expiresAt:time+1000,proposal},{id:'synthetic'},resolve));
      const before=await call('READ',1);
      const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',probabilityYes:mode==='BUY'?.8:.9,strength:8,
        inputObservation:{...o,spotContext:spot},roundKey:o.roundKey,inputAsOf:spot.observedAt,expiresAt:new Date(time+30000).toISOString(),inputFingerprint:PublicRecords.marketFingerprint(o,spot)};
      const model=Proposals.build({forecast,observation:o,spot,running:true,entry:{state:mode==='BUY'?'none':'filled',hold:mode!=='BUY'},privateContext:before.snapshot,tabId:1,collectorCommandId:1,threshold:7},time);
      const proposal=model.sides[mode==='BUY'?'YES':'NO'].find(p=>p.mode===(mode==='BUY'?'BUY':'CLOSE'))||model.sides.NO[0];
      const armed=await call('ARM',2,proposal);
      const filled={quantity:document.querySelector('#quantity').value,price:document.querySelector('#limit').value,finalClicks};
      if(!['BUY','CLOSE'].includes(mode))return {before:before.snapshot,proposal,armed:armed.status,filled};
      const q=document.querySelector('#quantity');q.value='0';q.dispatchEvent(new Event('input',{bubbles:true}));
      const afterEdit=await call('UPDATE',3,proposal),editedQuantity=q.value;
      const rearmed=await call('ARM',4,proposal);document.querySelector('#review').click();
      const afterReview=await call('UPDATE',5,proposal);
      return {before:before.snapshot,proposal,armed:armed.status,filled,afterEdit:afterEdit.status,editedQuantity,rearmed:rearmed.status,afterReview:afterReview.status,finalClicks};
    },{mode,source});
    assert.equal(result.before.ticket.verified,true);
    if(!['BUY','CLOSE'].includes(mode)){
      assert.equal(result.before.position.state,'unknown');assert.equal(result.proposal.eligible,false);assert.equal(result.armed.kind,'PAUSED');
      assert.equal(result.filled.quantity,'0');assert.equal(result.filled.price,'32¢');assert.equal(result.filled.finalClicks,0);return;
    }
    assert.equal(result.proposal.eligible,true);
    assert.equal(result.armed.kind,'SYNCING');assert.equal(result.filled.quantity,'1');assert.equal(result.filled.finalClicks,0);
    assert.equal(result.filled.price,result.proposal.limits.recommendedCents+'¢');
    assert.equal(result.afterEdit.kind,'PAUSED');assert.equal(result.editedQuantity,'0');assert.equal(result.rearmed.kind,'SYNCING');
    assert.equal(result.afterReview.kind,'PAUSED');assert.equal(result.finalClicks,1);
    if(mode==='CLOSE'){assert.equal(result.before.position.side,'NO');assert.equal(result.before.position.quantity,1);assert.equal(result.proposal.availableCloseQuantity,1);}
  }finally{await browser.close();}
});
