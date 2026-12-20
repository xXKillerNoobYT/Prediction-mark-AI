const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
for(const scenario of ['BUY','BUY_NO','CLOSE','FEES_CHANGED','UNKNOWN_FEES','NO_TICKET','PARTIAL_ORDER','OLD_ROUND','CANCEL','CONTENT_PREPARE','CONTENT_EDIT','CONTENT_NATIVE_SUBMIT','CONTENT_NATIVE_EDIT','CONTENT_NATIVE_ROLE_EDIT','OWNERSHIP_WRONG_TARGET','OWNERSHIP_REMOVED','LABEL_QUOTES','LABEL_QUOTES_TBD','LABEL_QUOTES_NO_UNIT','LABEL_QUOTES_AMBIGUOUS','LABEL_QUOTES_NO_IDENTITY','LABEL_QUOTES_PLAIN_TARGET','LABEL_QUOTES_NO_MODE','LABEL_QUOTES_WRONG_TARGET','LABEL_QUOTES_DUP_TARGET','LABEL_QUOTES_CONFLICT_UNIT','LABEL_QUOTES_BUY_PRESENTATION','LABEL_QUOTES_BUY_WITH_CLOSE','LABEL_QUOTES_BUY_MISSING_REVIEW','LABEL_QUOTES_BUY_DUP_CONTROL']){
  test(`offline manual order DOM ${scenario}`,async()=>{
    const browser=await chromium.launch({headless:true});
    try{
      const page=await browser.newPage();await page.route('**/*',route=>route.abort());
      await page.setContent(fs.readFileSync(path.join(__dirname,'ticket-fixture.html'),'utf8'));
      for(const file of ['market.js','public-records.js','order-sizing.js','ticket.js','order-controller.js','live-sync.js'])await page.addScriptTag({content:fs.readFileSync(path.join(__dirname,'../extension',file),'utf8')});
      const contentSource=fs.readFileSync(path.join(__dirname,'../extension/content.js'),'utf8');
      const result=await page.evaluate(async({scenario,contentSource})=>{
        const time=Date.parse('2026-11-14T23:34:00Z'),at=new Date(time).toISOString(),url='https://robinhood.com/events/synthetic-ticket';
        Date.now=()=>time;
        const title=document.querySelector('h1').textContent;
        const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
        const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
        const spot={price:'$101.00',observedAt:at,...health};
        const observation=PublicRecords.sanitizeObservation({title,terms,window:terms.window,sourceUrl:url,observedAt:at,sourceHealth:health,
          acquisition:{generation:'fixture',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
          pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:59,ask:60},{side:'NO',threshold:'100.00',condition:'or above',bid:39,ask:40}]});
        const env={enabled:true,jevRunning:true,liveSyncEnabled:true,observation,spot,collectorCommandId:4,strengthThreshold:7};
        const location={origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'};
        const adapter=Ticket.create({document,location,documentId:'fixture-document',readPublic:()=>env,now:()=>time});
        const interventions=[];
        let controller=OrderController.create({adapter,now:()=>time});
        if(scenario.startsWith('LABEL_QUOTES')){
          if(scenario==='LABEL_QUOTES_TBD'){
            const heading=document.querySelector('form h2'),button=document.querySelector('form [role="tab"]');
            let clicks=0;
            document.querySelector('form').addEventListener('click',()=>clicks++);
            for(const side of ['Yes','No']){
              button.textContent='Buy '+side;
              heading.textContent=side+' · $TBD or above';
              const pending=adapter.read(1);
              if(pending.ticket.verified||pending.ticket.reason!=='ticket_target_pending')throw Error('Unresolved native target was not identified');
              const checkPending=async()=>{
                const attempt=await adapter.prepare({roundKey:observation.roundKey,action:'BUY',mode:'BUY',side:side.toUpperCase()},1);
                if(attempt.verified||attempt.reason!=='ticket_target_pending'||clicks!==0)throw Error('Pending target allowed ticket interaction');
                if(adapter.read(1).ticket.reason!=='ticket_target_pending')throw Error('Pending target was masked by field state');
              };
              await checkPending();
              const quantity=document.querySelector('#quantity');
              quantity.disabled=true;
              await checkPending();
              const review=document.createElement('h3'),edit=document.createElement('button');
              review.textContent='Review order';edit.type='button';edit.textContent='Edit order';
              heading.after(review,edit);
              await checkPending();
              const checkConflict=async()=>{
                if(adapter.read(1).ticket.reason!=='ticket_contract_identity')throw Error('Conflicting native target was masked');
                const attempt=await adapter.prepare({roundKey:observation.roundKey,action:'BUY',mode:'BUY',side:side.toUpperCase()},1);
                if(attempt.verified||attempt.reason!=='ticket_contract_identity'||clicks!==0)throw Error('Conflicting target allowed interaction');
              };
              heading.textContent=side+' · $99.00 or above';
              await checkConflict();
              review.remove();edit.remove();quantity.disabled=false;
              const limit=document.querySelector('#limit');
              limit.readOnly=true;
              heading.textContent=side+' · $100.00 or below';
              await checkConflict();
              const other=heading.cloneNode(true);
              heading.after(other);
              heading.textContent=side+' · $100.00 or above';
              await checkConflict();
              other.textContent=heading.textContent;
              await checkConflict();
              other.remove();limit.readOnly=false;
              heading.textContent=side+' · $100.00 or above';
              const ready=adapter.read(1);
              if(!ready.ticket.verified||ready.binding.side!==side.toUpperCase()||clicks!==0)throw Error('Fresh form did not recover passively');
            }
            return {clicks};
          }
          const quantity=document.querySelector('#quantity'),limit=document.querySelector('#limit');
          quantity.closest('label').firstChild.textContent='';quantity.type='text';quantity.removeAttribute('id');
          const quantityName=document.createElement('span');quantityName.id='contracts-name';quantityName.textContent='Contracts';quantity.before(quantityName);quantity.setAttribute('aria-labelledby',quantityName.id);
          limit.closest('label').firstChild.textContent='';limit.removeAttribute('id');
          const limitName=document.createElement('span');limitName.id='limit-name';limitName.innerHTML='<span>Limit Price</span><span>Bid 31¢ · Ask 32¢</span>';limit.before(limitName);limit.setAttribute('aria-labelledby',limitName.id);
          if(scenario==='LABEL_QUOTES_NO_UNIT')limit.value='';
          if(scenario==='LABEL_QUOTES_AMBIGUOUS')limit.after(limit.cloneNode());
          if(scenario==='LABEL_QUOTES_NO_IDENTITY')document.querySelector('form h2').remove();
          if(['LABEL_QUOTES_PLAIN_TARGET','LABEL_QUOTES_NO_MODE','LABEL_QUOTES_WRONG_TARGET','LABEL_QUOTES_DUP_TARGET'].includes(scenario)||scenario.startsWith('LABEL_QUOTES_BUY_')){
            const heading=document.createElement('div');heading.innerHTML=`<span>Yes · $${scenario==='LABEL_QUOTES_WRONG_TARGET'?'99.00':'100.00'} or above</span>`;
            document.querySelector('form h2').replaceWith(heading);limit.value='';limit.placeholder='42¢';
            if(scenario==='LABEL_QUOTES_DUP_TARGET')heading.after(heading.cloneNode(true));
            for(const [index,select] of [...document.querySelectorAll('select')].entries()){
              const parent=select.closest('label'),option=select.selectedOptions[0].textContent,name=index===0?'Buy In':'Time in force';
              parent.innerHTML=`<span id="combo-label-${index}">${name}</span><button type="button" role="combobox" aria-labelledby="combo-label-${index}">${option}</button>`;
            }
            if(scenario==='LABEL_QUOTES_NO_MODE'||scenario.startsWith('LABEL_QUOTES_BUY_')){
              const selected=document.querySelector('[role=tab]'),button=document.createElement('div');button.setAttribute('role','button');button.setAttribute('aria-disabled','false');button.textContent='Buy Yes';selected.replaceWith(button);
              if(scenario.startsWith('LABEL_QUOTES_BUY_')){
                const no=button.cloneNode(true);no.textContent='Buy No';button.after(no);
                if(scenario==='LABEL_QUOTES_BUY_WITH_CLOSE'){const close=button.cloneNode(true);close.textContent='Close';no.after(close);}
                if(scenario==='LABEL_QUOTES_BUY_MISSING_REVIEW')document.querySelector('#review').remove();
                if(scenario==='LABEL_QUOTES_BUY_DUP_CONTROL')no.after(no.cloneNode(true));
              }
            }
          }
          if(scenario==='LABEL_QUOTES_CONFLICT_UNIT')limit.placeholder='$0.40';
          document.querySelector('#positions').remove();document.querySelector('#orders').remove();
          return {account:adapter.read(1),review:adapter.readReview(1,'BUY')};
        }
        if(scenario.startsWith('CONTENT_')){
          let listener,commandId=0;
          window.chrome={storage:{local:{async get(keys){return keys.length===2?{enabled:false,intervalSeconds:1}:Object.fromEntries(keys.map(key=>[key,env[key]]));},async set(){}},onChanged:{addListener(){}}},
            runtime:{id:'synthetic',onMessage:{addListener(fn){listener=fn;}},async sendMessage(message){if(message.type==='autoIntervention')interventions.push(message);return false;}}};
          new Function('location',contentSource)(location);
          const call=message=>new Promise(resolve=>listener({type:'privateTicket',commandId:++commandId,tabId:1,expiresAt:time+6000,...message},{id:'synthetic'},resolve));
          await call({event:'READ'});
          controller={async prepare(proposal){return (await call({event:'PREPARE',proposal})).order;},
            async submit(reviewId){return (await call({event:'COMMIT',reviewId})).order;}};
        }
        const order=(id,status,action,quantity,filled=0)=>`<article><a href="${url}">Order</a><div>$100.00 or above</div><dl><dt>Contract</dt><dd>${title}</dd><dt>Order ID</dt><dd>${id}</dd><dt>Side</dt><dd>Yes</dd><dt>Action</dt><dd>${action}</dd><dt>Status</dt><dd>${status}</dd><dt>Contracts</dt><dd>${quantity}</dd><dt>Filled quantity</dt><dd>${filled}</dd><dt>Limit price</dt><dd>40¢</dd></dl></article>`;
        if(scenario==='CANCEL'){
          let finalClicks=0;
          document.querySelector('#orders').innerHTML='<h2>Your orders</h2>'+order('cancel-me','Pending','Buy',1);
          const button=document.createElement('button');button.type='button';button.textContent='Cancel order';
          document.querySelector('#orders article').append(button);
          button.addEventListener('click',()=>{
            document.querySelector('form').innerHTML='<h2>Cancel order</h2><dl><dt>Order ID</dt><dd>cancel-me</dd></dl><button type="button" id="cancel-confirm">Confirm cancellation</button>';
            document.querySelector('#cancel-confirm').addEventListener('click',()=>{finalClicks++;document.querySelector('#orders').innerHTML='<h2>Your orders</h2>'+order('cancel-me','Canceled','Buy',1);});
          });
          const prepared=await controller.prepareCancel('cancel-me',1),clicksBefore=finalClicks;
          adapter.read(1);const ownsCancellation=adapter.owns(document.querySelector('#cancel-confirm'));
          const submitted=prepared.review?await controller.submit(prepared.review.id,1):null;
          if(prepared.review)await controller.submit(prepared.review.id,1);
          return {prepared,submitted,clicksBefore,finalClicks,ownsCancellation};
        }
        if(['CLOSE','NO_TICKET','PARTIAL_ORDER','OLD_ROUND'].includes(scenario)){
          document.querySelector('#positions').innerHTML=`<h2>Your positions</h2><article><a href="${url}">Position</a><div>$100.00 or above</div><dl><dt>Contract</dt><dd>${title}</dd><dt>Side</dt><dd>Yes</dd><dt>Contracts</dt><dd>3</dd><dt>Available contracts</dt><dd>3</dd><dt>Average price</dt><dd>30¢</dd><dt>Entry fees</dt><dd>6¢</dd></dl></article>`;
        }
        if(scenario==='NO_TICKET'){document.querySelector('form').remove();return {account:adapter.readAccount(1)};}
        if(scenario==='PARTIAL_ORDER'){
          document.querySelector('#orders').innerHTML='<h2>Your orders</h2>'+order('partial','Partially filled','Close',3,1)+order('canceled','Canceled','Buy',2,1);
          return {account:adapter.readAccount(1)};
        }
        if(scenario==='OLD_ROUND'){
          adapter.readAccount(1);location.pathname='/events/next';env.observation={...observation,sourceUrl:'https://robinhood.com/events/next',roundKey:'next'};
          document.querySelector('#positions').innerHTML='<h2>Your positions</h2><p>No positions in this market.</p>';
          return {account:adapter.readAccount(1)};
        }
        if(scenario==='CLOSE'){
          document.querySelector('[role=tab]').textContent='Close';document.querySelector('#quantity').max='10';
          document.querySelector('#orders').innerHTML='<h2>Your orders</h2>'+order('prior-close','Pending','Close',1);
        }
        if(scenario==='BUY_NO'){
          const button=document.createElement('button');button.type='button';button.role='tab';button.textContent='Buy No';button.setAttribute('aria-selected','false');
          button.addEventListener('click',()=>{document.querySelector('[role=tab]').setAttribute('aria-selected','false');button.setAttribute('aria-selected','true');document.querySelector('form h2').textContent='No · $100.00 or above';});
          document.querySelector('form').append(button);
        }
        let finalClicks=0,reviewClicks=0;
        const side=scenario==='BUY_NO'?'NO':'YES',action=scenario==='CLOSE'?'CLOSE':'BUY',quantity=scenario==='CLOSE'?2:1;
        const proposal={...adapter.readAccount(1).binding,side,action,mode:action,quantity,eligible:true,
          expiresAt:new Date(time+30000).toISOString(),limits:{minimumCents:30,recommendedCents:40,maximumCents:50}};
        document.querySelector('#review').addEventListener('click',()=>{
          reviewClicks++;
          if(scenario==='CONTENT_EDIT'){
            setTimeout(()=>{const input=document.querySelector('#quantity');input.value='2';input.dispatchEvent(new Event('input',{bubbles:true}));},0);
            return;
          }
          const qty=document.querySelector('#quantity').value,limit=document.querySelector('#limit').value;
          document.querySelector('form').innerHTML=`<h2>Review order</h2><h3>${side==='YES'?'Yes':'No'} · $100.00 or above</h3><dl><dt>Contract</dt><dd>${title}</dd><dt>Side</dt><dd>${side==='YES'?'Yes':'No'}</dd><dt>Action</dt><dd>${action==='CLOSE'?'Close':'Buy'}</dd><dt>Contracts</dt><dd>${qty}</dd><dt>Limit price</dt><dd>${limit}</dd><dt>Fees</dt><dd id="fees">${scenario==='UNKNOWN_FEES'?'Unknown':'2¢'}</dd><dt>Time in force</dt><dd>Good till date</dd><dt>Expiration</dt><dd>November 15, 2026 3:00 AM EST</dd></dl><button type="button" id="submit">Submit order</button>`;
          document.querySelector('#submit').addEventListener('click',()=>{
            finalClicks++;
            const html=order('new-order','Pending',action==='CLOSE'?'Close':'Buy',quantity).replace('<dd>Yes</dd>',`<dd>${side==='YES'?'Yes':'No'}</dd>`);
            document.querySelector('#orders').innerHTML='<h2>Your orders</h2>'+html;
          });
        });
        const prepared=await controller.prepare(proposal,1),clicksBefore=finalClicks;
        const interventionsBefore=interventions.length;
        if(scenario.startsWith('OWNERSHIP_')){
          adapter.read(1);const control=document.querySelector('#submit'),before=adapter.owns(control);
          if(scenario==='OWNERSHIP_WRONG_TARGET')document.querySelector('form h3').textContent='Yes · $99.00 or above';
          else document.querySelector('form').remove();
          adapter.read(1);return {before,after:adapter.owns(control)};
        }
        if(scenario==='CONTENT_NATIVE_SUBMIT')document.querySelector('#submit').click();
        if(scenario==='CONTENT_NATIVE_EDIT'||scenario==='CONTENT_NATIVE_ROLE_EDIT'){
          const button=document.createElement(scenario==='CONTENT_NATIVE_ROLE_EDIT'?'div':'button');button.setAttribute('role','button');button.textContent='Edit order';
          document.querySelector('form').append(button);button.click();
        }
        if(scenario==='FEES_CHANGED')document.querySelector('#fees').textContent='3¢';
        const submitted=prepared.review?await controller.submit(prepared.review.id,1):null;
        if(prepared.review)await controller.submit(prepared.review.id,1);
        return {prepared,submitted,clicksBefore,finalClicks,reviewClicks,interventionsBefore,interventions:interventions.length};
      },{scenario,contentSource});
      if(scenario.startsWith('OWNERSHIP_')){assert.equal(result.before,true);assert.equal(result.after,false);return;}
      if(scenario.startsWith('LABEL_QUOTES')){
        if(scenario==='LABEL_QUOTES_TBD'){assert.equal(result.clicks,0);return;}
        assert.equal(result.account.position.state,'unknown');assert.equal(result.account.orders.state,'unknown');assert.equal(result.review.verified,false);
        if(['LABEL_QUOTES','LABEL_QUOTES_PLAIN_TARGET','LABEL_QUOTES_BUY_PRESENTATION'].includes(scenario)){assert.equal(result.account.ticket.verified,true);assert.equal(result.account.ticket.limitCents,scenario==='LABEL_QUOTES'?32:null);assert.equal(result.account.binding.mode,'BUY');}
        else {assert.equal(result.account.ticket.verified,false);assert.equal(result.account.ticket.reason,
          ['LABEL_QUOTES_NO_UNIT','LABEL_QUOTES_CONFLICT_UNIT'].includes(scenario)?'limit_price_unit':scenario==='LABEL_QUOTES_NO_MODE'||scenario.startsWith('LABEL_QUOTES_BUY_')?'selected_side_or_action':
            ['LABEL_QUOTES_NO_IDENTITY','LABEL_QUOTES_WRONG_TARGET','LABEL_QUOTES_DUP_TARGET'].includes(scenario)?'ticket_contract_identity':'contracts_or_limit_price_label');}
        return;
      }
      if(scenario==='NO_TICKET'){
        assert.equal(result.account.position.state,'held');assert.equal(result.account.position.quantity,3);assert.equal(result.account.position.entryFeesCents,6);
        assert.equal(result.account.orders.state,'known');assert.equal(result.account.ticket.verified,false);return;
      }
      if(scenario==='PARTIAL_ORDER'){
        assert.equal(result.account.orders.state,'known');assert.equal(result.account.orders.pendingCloseQuantity,2);
        assert.equal(result.account.orders.filledCloseQuantity,1);assert.equal(result.account.orders.filledEntryQuantity,1);
        assert.equal(result.account.orders.pendingEntryQuantity,0);assert.equal(result.account.orders.items[0].status,'PARTIALLY_FILLED');return;
      }
      if(scenario==='OLD_ROUND'){
        assert.equal(result.account.position.state,'none');assert.equal(result.account.previousRounds.length,1);
        assert.equal(result.account.previousRounds[0].state,'UNKNOWN');assert.equal(result.account.previousRounds[0].position.quantity,3);return;
      }
      if(scenario==='CANCEL'){
        assert.equal(result.prepared.kind,'REVIEW_READY');assert.equal(result.clicksBefore,0);
        assert.equal(result.submitted.kind,'CANCELED');assert.equal(result.finalClicks,1);assert.equal(result.ownsCancellation,true);return;
      }
      assert.equal(result.clicksBefore,0);assert.equal(result.reviewClicks,1);
      if(scenario.startsWith('CONTENT_NATIVE_')){
        assert.equal(result.prepared.kind,'REVIEW_READY');assert.equal(result.interventionsBefore,0);
        assert.equal(result.interventions,1);assert.equal(result.submitted.kind,'PAUSED');
        assert.equal(result.finalClicks,scenario==='CONTENT_NATIVE_SUBMIT'?1:0,'only the deliberate native click may submit');return;
      }
      if(scenario==='CONTENT_PREPARE')assert.equal(result.interventions,0,'programmatic writes must not report manual intervention');
      if(scenario==='CONTENT_EDIT'){assert.equal(result.prepared.kind,'PAUSED');assert.equal(result.prepared.reason,'manual_edit');assert.equal(result.finalClicks,0);return;}
      if(scenario==='UNKNOWN_FEES'){assert.equal(result.prepared.kind,'PAUSED');assert.equal(result.finalClicks,0);return;}
      assert.equal(result.prepared.kind,'REVIEW_READY');
      if(scenario==='FEES_CHANGED'){assert.equal(result.submitted.kind,'PAUSED');assert.equal(result.finalClicks,0);return;}
      assert.equal(result.submitted.kind,'PENDING');assert.equal(result.finalClicks,1);
      assert.equal(result.prepared.review.quantity,scenario==='CLOSE'?2:1);
      assert.equal(result.prepared.review.feesCents,2);
    }finally{await browser.close();}
  });
}
