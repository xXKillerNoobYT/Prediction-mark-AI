'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const fixture=fs.readFileSync(path.join(__dirname,'ticket-fixture.html'),'utf8');
const sources=['market.js','public-records.js','estimate.js','order-sizing.js','auto-policy.js','ticket.js','order-controller.js'].map(file=>fs.readFileSync(path.join(__dirname,'../extension',file),'utf8'));

async function m8Scenario(browser,{side='NO',switchSide=true,role=true,info=true,condition='normal',ack=null}={}){
  const page=await browser.newPage();
  try{
    await page.route('**/*',route=>route.abort());await page.setContent('<!doctype html><h1>BTC 15 min · 6:30–6:45 PM EST</h1><form></form>');
    for(const content of sources)await page.addScriptTag({content});
    return await page.evaluate(async ({side,switchSide,role,info,condition,ack})=>{
      const base=Date.parse('2026-11-14T23:34:00Z');let tick=base,sideClicks=0,reviewClicks=0,clicks=0,infoClicks=0,editClicks=0,controller;
      Date.now=()=>tick;
      const label=side=>side==='YES'?'Yes':'No',initial=switchSide?(side==='YES'?'NO':'YES'):side,form=document.querySelector('form');
      const hydrating=ack?.startsWith('hydrate-');
      let selected=initial,doneClicks=0,receiptPanel;
      const entryControl=s=>role?`<div role="button" tabindex="0" aria-disabled="false" data-side="${s}"><span>Buy ${label(s)}</span></div>`
        :`<button type="button" data-side="${s}">Buy ${label(s)}</button>`;
      form.innerHTML=`<header><span id="entry-target">${label(initial)} · $100.00 or above</span>${entryControl('YES')}${entryControl('NO')}</header>
        <label>Buy in <select><option selected>Contracts</option></select></label>
        <label>Contracts <input id="quantity" type="text" placeholder="0" value="0"></label>
        <label>Limit Price <input id="limit" type="text" placeholder="0.1¢" value=""></label>
        <label>Time in force <select><option selected>Good till date</option></select></label><button type="button" id="review">Review order</button>`;
      const wanted=form.querySelector(`[data-side="${side}"]`);
      if(condition==='SIDE_DISABLED')wanted.setAttribute('aria-disabled','true');
      if(condition==='SIDE_DISABLED_ATTRIBUTE')wanted.setAttribute('disabled','');
      if(condition==='SIDE_MISSING_ENABLED')wanted.removeAttribute('aria-disabled');
      if(condition==='SIDE_UNKNOWN_ENABLED')wanted.setAttribute('aria-disabled','unknown');
      if(condition==='SIDE_WRONG_ROLE')wanted.setAttribute('role','link');
      if(condition==='SIDE_TABINDEX')wanted.setAttribute('tabindex','-1');
      if(condition==='SIDE_INERT')wanted.parentElement.setAttribute('inert','');
      if(condition==='SIDE_PARENT_DISABLED')wanted.parentElement.setAttribute('aria-disabled','true');
      if(condition==='SIDE_DUPLICATE')wanted.after(wanted.cloneNode(true));
      if(condition==='SIDE_NATIVE_DUPLICATE')wanted.insertAdjacentHTML('afterend',`<button type="button">Buy ${label(side)}</button>`);
      if(condition==='SIDE_OUTSIDE_FORM')document.body.append(wanted);
      if(condition==='SIDE_OUTSIDE_HEADER')form.append(wanted);
      if(condition==='ROLE_REVIEW'){const roleReview=document.createElement('div');roleReview.id='review';roleReview.setAttribute('role','button');roleReview.textContent='Review order';form.querySelector('#review').replaceWith(roleReview);}
      let committed=0;
      const quantityInput=form.querySelector('#quantity');
      quantityInput.addEventListener('input',()=>{
        if(condition==='DEFERRED_QUANTITY')setTimeout(()=>{if(quantityInput.isConnected)committed=Number(quantityInput.value);},0);
        if(condition==='QUANTITY_RESET')setTimeout(()=>{quantityInput.value='0';},0);
        if(condition==='QUANTITY_SWAP')setTimeout(()=>quantityInput.replaceWith(quantityInput.cloneNode(true)),0);
        if(condition==='QUANTITY_STOP')setTimeout(()=>controller.pause('user_pause'),0);
        if(condition==='QUANTITY_EDIT')setTimeout(()=>{quantityInput.value='2';},0);
        if(condition==='QUANTITY_EVENT_CHANGE')setTimeout(()=>env.collectorCommandId++,0);
        if(condition==='QUANTITY_STALE')setTimeout(()=>{tick=base+31000;},0);
        if(condition==='QUANTITY_INVALID')setTimeout(()=>quantityInput.setAttribute('aria-invalid','true'),0);
      });
      // The price change captures the quantity actually committed in the previous task.
      let submittedQuantity=0;
      form.querySelector('#limit').addEventListener('input',()=>{submittedQuantity=committed;});
      const entryHTML=form.innerHTML;
      function bindEntry(){
        for(const node of document.querySelectorAll('[data-side]'))node.addEventListener('click',()=>{
          sideClicks++;if(condition==='SIDE_NO_UPDATE')return;
          selected=node.dataset.side;form.querySelector('#entry-target').textContent=label(selected)+' · $100.00 or above';
          if(condition==='SIDE_STOP')controller.pause('user_pause');
        });
        form.querySelector('#review').addEventListener('click',renderReview);
      }
      const fields=pairs=>'<dl>'+pairs.map(([name,value])=>`<dt>${name}</dt><dd>${value}</dd>`).join('')+'</dl>';
      form.addEventListener('submit',event=>event.preventDefault());
      function renderReview(countClick=true){
        if(countClick!==false)reviewClicks++;
        const quantity=form.querySelector('#quantity').value,price=form.querySelector('#limit').value.replace(/¢$/,'');
        const annotation=info?'<button id="quote-info" type="button" aria-label="bid and ask limit price detail" aria-controls="bid-ask-tooltip" aria-describedby="bid-ask-tooltip" aria-owns="bid-ask-tooltip" aria-expanded="false" aria-busy="false"><span><span><span aria-hidden="true"><svg role="img"><path></path><path></path></svg></span></span></span></button>':'';
        form.innerHTML=`<div id="card"><header><span>${label(selected)} · $100.00 or above</span></header><div id="review-body">
          <div><span>Contracts</span><span>${quantity}</span></div>
          <div id="limit-row"><div id="limit-left"><span>Limit Price</span><span id="quote-aux"><span><span>Bid 13¢ · </span><span>Ask 14¢${annotation}</span></span></span></div><span id="primary-price">${price}¢</span></div>
          <div><span>Time in Force</span><span>Good till date</span></div>
          <div><span>Est. Cost</span><span>$0.31</span></div><span id="fee">$0.02 commissions and fees</span>
          <div><div><span>Order Summary</span></div><p><span>You're placing a limit order to buy ${quantity} contracts of ${label(selected)} · $100.00 or above that expires tomorrow at 6:45 PM. You agree to synthetic terms.</span></p></div>
          <button type="submit" id="final"><span>Buy</span></button><button type="button" id="edit"><span>Edit</span></button>
          </div><footer></footer><footer></footer></div>`;
        const body=form.querySelector('#review-body'),button=form.querySelector('#quote-info'),aux=form.querySelector('#quote-aux');
        if(condition==='INFO_LABEL')button.setAttribute('aria-label','other detail');
        if(condition==='INFO_TYPE')button.type='submit';
        if(condition==='INFO_MISSING_TYPE')button.removeAttribute('type');
        for(const [mode,attr] of [['INFO_CONTROLS','aria-controls'],['INFO_DESCRIBEDBY','aria-describedby'],['INFO_OWNS','aria-owns']])if(condition===mode)button.setAttribute(attr,'other-tooltip');
        if(condition==='INFO_EXPANDED')button.setAttribute('aria-expanded','true');
        if(condition==='INFO_BUSY')button.setAttribute('aria-busy','true');
        for(const attr of ['aria-label','aria-controls','aria-describedby','aria-owns','aria-expanded','aria-busy'])
          if(condition==='INFO_MISSING_'+attr)button.removeAttribute(attr);
        if(condition==='INFO_DISABLED')button.disabled=true;
        if(condition==='INFO_ARIA_DISABLED')button.setAttribute('aria-disabled','true');
        if(condition==='INFO_INERT')aux.setAttribute('inert','');
        if(condition==='INFO_DUPLICATE')button.after(button.cloneNode(true));
        if(condition==='INFO_FOREIGN'){const foreign=document.createElement('form');foreign.id='foreign-info-form';document.body.append(foreign);button.setAttribute('form',foreign.id);}
        if(condition==='INFO_WRONG_BRANCH')aux.firstElementChild.firstElementChild.append(button);
        if(condition==='INFO_TEXT')button.append('submit');
        if(condition==='INFO_LINK')button.insertAdjacentHTML('beforeend','<a href="#">detail</a>');
        if(condition==='INFO_INPUT')button.append(document.createElement('input'));
        if(condition==='INFO_UNSUPPORTED_TAG')button.append(document.createElement('br'));
        if(condition==='INFO_ROLE')button.setAttribute('role','button');
        if(condition==='INFO_SELF_FOCUSABLE')button.setAttribute('tabindex','0');
        if(condition==='INFO_UNKNOWN_CONTROL')aux.insertAdjacentHTML('beforeend','<button type="button"></button>');
        if(condition==='INFO_FOCUSABLE')button.querySelector('span').setAttribute('tabindex','0');
        if(condition==='INFO_EDITABLE')button.querySelector('span').setAttribute('contenteditable','true');
        if(condition==='INFO_SVG_ROLE')button.querySelector('svg').setAttribute('role','button');
        if(condition==='INFO_AUX_ROLE')aux.setAttribute('role','button');
        if(condition==='INFO_AUX_FOCUSABLE')aux.setAttribute('tabindex','0');
        if(condition==='INFO_AUX_EDITABLE')aux.setAttribute('contenteditable','true');
        if(condition==='INFO_MALFORMED_QUOTES')aux.firstElementChild.firstElementChild.firstChild.textContent='Bid 13¢ ';
        if(condition==='INFO_DIRECT_AUX'){
          const left=form.querySelector('#limit-left'),row=left.parentElement;row.replaceChildren(left.firstElementChild,form.querySelector('#primary-price'));row.after(aux);
        }
        if(condition==='WRONG_COST')body.querySelector('#fee').previousElementSibling.lastElementChild.textContent='$0.30';
        if(condition==='WRONG_IDENTITY')form.querySelector('header span').textContent='Yes · $99.00 or above';
        if(button)button.addEventListener('click',()=>infoClicks++);
        body.querySelector('#edit').addEventListener('click',()=>{editClicks++;selected=initial;form.innerHTML=entryHTML;bindEntry();});
        if(condition==='ROLE_FINAL'){const roleFinal=document.createElement('div');roleFinal.id='final';roleFinal.setAttribute('role','button');roleFinal.textContent='Buy';body.querySelector('#final').replaceWith(roleFinal);}
        if(condition==='DONE_OLD')form.querySelector('footer').innerHTML='<aside hidden>$100.00 or above order is complete</aside>';
        if(condition==='DONE_EXISTING_ID')form.querySelector('footer').innerHTML='<dl hidden><dt>Order ID</dt><dd>m8-owned-result</dd></dl>';
        body.querySelector('#final').addEventListener('click',()=>{
          clicks++;tick=base+1;
          if(condition.startsWith('DONE_')){
            const result=document.createElement('div'),done=document.createElement('button');
            done.type='button';done.textContent='Done';done.onclick=()=>{
              doneClicks++;
              if(!ack){clicks++;return;}
              if(ack==='stuck')return;
              if(ack==='reemerge'){
                const container=result.parentElement;
                result.remove();setTimeout(()=>container.append(result),0);return;
              }
              if(ack==='replaced')result.replaceWith(result.cloneNode(true));
              else result.remove();
            };
            receiptPanel=result;
            result.innerHTML='<h2>$100.00 or above order is complete</h2><p>Your order to buy 1 contract of '+label(selected)+' · $100.00 or above at 28¢ is complete.</p>'
              +fields([['Filled quantity',condition==='DONE_PARTIAL'?'0 of 1':'1 of 1']])+'<div>Payout if correct</div><div>$1.00</div>';
            if(['DONE_COMPACT_ID','DONE_NO_PAYOUT'].includes(condition)){result.lastElementChild.remove();result.lastElementChild.remove();}
            if(condition.startsWith('DONE_PAYOUT')){
              result.lastElementChild.remove();result.lastElementChild.remove();
              result.querySelector('dl').innerHTML='<dt><span>Filled quantity</span></dt><dd><span>1 of 1</span></dd>'
                +'<dt><span>Payout if correct</span></dt><dd>'+(condition==='DONE_PAYOUT_WRONG'?'$2.00':'$1.00')+'</dd>';
              if(condition==='DONE_PAYOUT_DUPLICATE')result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Payout if correct</dt><dd>$1.00</dd>');
              if(condition==='DONE_PAYOUT_CONFLICT')result.querySelector('dt').insertAdjacentHTML('beforeend','<span>Canceled</span>');
            }
            if(condition==='DONE_BAD_HEADING')result.querySelector('h2').textContent='$101.00 or above order is complete';
            if(condition==='DONE_ASYNC')result.querySelector('p').textContent=result.querySelector('p').textContent.replace('28¢','28.5¢');
            if(condition==='DONE_SIDE')result.querySelector('p').textContent=result.querySelector('p').textContent.replace('Yes','No');
            if(condition==='DONE_PRICE')result.querySelector('p').textContent=result.querySelector('p').textContent.replace('28¢','30¢');
            if(condition==='DONE_TARGET')result.querySelector('p').textContent=result.querySelector('p').textContent.replace('100.00','101.00');
            if(condition==='DONE_CONFLICT')result.append(result.querySelector('p').cloneNode(true));
            if(condition==='DONE_CANCELED')result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Status</dt><dd>Canceled</dd>');
            if(condition==='DONE_DENIED')result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Submission status</dt><dd>Rejected</dd>');
            if(condition==='DONE_ERROR')result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Error</dt><dd>Order rejected</dd>');
            if(condition==='DONE_REMAINING')result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Remaining contracts</dt><dd>1</dd>');
            if(condition.endsWith('_ID'))result.querySelector('dl').insertAdjacentHTML('beforeend',
              '<dt>Order ID</dt><dd>m8-owned-result</dd><dt>Updated at</dt><dd>'+new Date(condition==='DONE_STALE_ID'?base-1:tick).toISOString()+'</dd><dt>Commission and fees</dt><dd>$0.02</dd>');
            if(condition==='DONE_DUPLICATE_ID')result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Order ID</dt><dd>second</dd>');
            if(condition==='DONE_EXTRA_ID')result.querySelectorAll('dd')[1].insertAdjacentHTML('afterend','<dd>second</dd>');
            if(condition==='DONE_OTHER_ID')result.insertAdjacentHTML('beforeend','<div>Order ID</div><div>second</div>');
            if(condition==='DONE_STATUS_ID')result.insertAdjacentHTML('beforeend','<div>Order status</div><div>Canceled</div>');
            if(condition==='DONE_REJECTED_ID')result.insertAdjacentHTML('beforeend','<div>Order rejected</div>');
            if(condition==='DONE_ALERT_ID')result.insertAdjacentHTML('beforeend','<span role="alert">Check your order</span>');
            if(condition==='DONE_QUANTITY_ID')result.insertAdjacentHTML('beforeend','<p>Enter a quantity greater than 0.</p>');
            result.append(done);
            if(hydrating){
              if(ack==='hydrate-initial')done.type='submit';
              if(ack==='hydrate-invisible')done.hidden=true;
              if(ack==='hydrate-child')done.innerHTML='<span>Done</span>';
              setTimeout(()=>{
                if(ack==='hydrate-no-payout')result.querySelectorAll('dt, dd').forEach((node,i)=>{if(i>1)node.remove();});
                if(ack==='hydrate-initial')done.type='button';
                if(ack==='hydrate-invisible')done.hidden=false;
                if(ack==='hydrate-submit'){done.type='submit';setTimeout(()=>{done.type='button';},10);}
                if(ack==='hydrate-attribute')done.setAttribute('data-action','other');
                if(ack==='hydrate-hidden'){done.hidden=true;done.hidden=false;}
                if(ack==='hydrate-ancestor'){result.inert=true;result.inert=false;}
                if(ack==='hydrate-child'){done.firstChild.setAttribute('aria-hidden','true');done.firstChild.removeAttribute('aria-hidden');}
                if(ack==='hydrate-label'){done.firstChild.data='Other';done.firstChild.data='Done';}
                if(ack==='hydrate-reinsert'){done.remove();result.append(done);}
                if(ack==='hydrate-swap'){
                  const clone=done.cloneNode(true);done.replaceWith(clone);clone.replaceWith(done);
                }
                if(ack==='hydrate-reference'||ack==='hydrate-reference-changed'){
                  if(ack==='hydrate-reference-changed')done.dataset.action='other';
                  result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Order ID</dt><dd>m8-owned-result</dd>');
                  setTimeout(()=>result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Updated at</dt><dd>'
                    +new Date(tick).toISOString()+'</dd><dt>Commission and fees</dt><dd>$0.02</dd>'),90);
                }
              },80);
            }
            if(condition==='DONE_INTERFERENCE')body.dispatchEvent(new MouseEvent('click',{bubbles:true}));
            if(condition.startsWith('DONE_HYDRATE')){
              body.replaceWith(result);
              if(condition==='DONE_HYDRATE_NO_REFERENCE')return;
              setTimeout(()=>{
                if(condition==='DONE_HYDRATE_CHANGED')result.querySelector('p').textContent=result.querySelector('p').textContent.replace('28¢','27¢');
                if(condition==='DONE_HYDRATE_INTERFERENCE')result.dispatchEvent(new MouseEvent('click',{bubbles:true}));
                if(condition==='DONE_HYDRATE_CLONE')done.replaceWith(done.cloneNode(true));
                result.querySelector('dl').insertAdjacentHTML('beforeend','<dt>Order ID</dt><dd>m8-owned-result</dd><dt>Updated at</dt><dd>'
                  +new Date(condition==='DONE_HYDRATE_STALE'?base-1:tick).toISOString()+'</dd><dt>Commission and fees</dt><dd>$0.02</dd>');
                setTimeout(()=>{tick=base+2000;},180);
              },0);
              return;
            }
            if(condition==='DONE_ASYNC'){setTimeout(()=>body.replaceWith(result),0);return;}
            if(condition==='DONE_IN_PLACE')body.replaceChildren(...result.children);
            else if(condition==='DONE_SIBLING')body.after(result);
            else if(condition==='DONE_REPLACED_FORM')form.replaceWith(result);
            else if(condition==='DONE_REPLAY'){body.replaceWith(result);result.replaceWith(result.cloneNode(true));}
            else body.replaceWith(result);
            if(condition==='DONE_REVOKED')controller.pause('user_pause');
            if(condition==='DONE_HEADER')form.querySelector('header').replaceWith(form.querySelector('header').cloneNode(true));
            setTimeout(()=>{tick=base+200;},0);
            return;
          }
          if(condition==='DEFERRED_QUANTITY'&&submittedQuantity!==1||condition==='QUANTITY_ERROR'){
            body.insertAdjacentHTML('beforeend','<div role="alert"><strong>Error</strong><span>Enter a quantity greater than 0.</span></div>');
            return;
          }
          const result=`<h2>${label(selected)} · $100.00 or above</h2><h3>Order submitted</h3>`+fields([
            ['Contract','BTC 15 min · 6:30–6:45 PM EST'],['Order ID','m8-owned-result'],['Side',label(selected)],['Action','Buy'],['Status','Pending'],
            ['Contracts','1'],['Filled contracts','0'],['Remaining contracts','1'],['Limit price','29¢'],['Total fees','2¢'],['Updated at',new Date(tick).toISOString()]]);
          if(condition==='RESULT_SIBLING'){body.innerHTML='<p>Submitted</p>';body.insertAdjacentHTML('afterend','<div>'+result+'</div>');}
          else body.innerHTML=result;
          setTimeout(()=>{tick=base+200;},0);
        });
      }
      bindEntry();
      const at=new Date(tick).toISOString(),url='https://robinhood.com/events/synthetic-ticket',title=document.querySelector('h1').textContent;
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at},spot={price:'$101.00',observedAt:at,...health};
      const observation=PublicRecords.sanitizeObservation({sourceUrl:url,title,terms,window:terms.window,observedAt:at,sourceHealth:health,
        acquisition:{generation:'synthetic-pair',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
        pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:59,ask:60},{side:'NO',threshold:'100.00',condition:'or above',bid:39,ask:40}]});
      const policy={mode:'manual',manualContracts:1,autoBudgetCents:null,autoMaxContracts:null,revision:1};
      const env={enabled:true,observation,spot,collectorCommandId:4,orderSizing:policy};
      const adapter=Ticket.create({document,location:{origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'},documentId:'m8-document',readPublic:()=>env,now:()=>tick});
      const before=adapter.readAccount(1);
      const proposal={...before.binding,action:'BUY',mode:'BUY',side,quantity:1,eligible:true,eligibilityScope:'app-owned-entry',expiresAt:new Date(base+30000).toISOString(),
        probability:.5,exitFeeReserveCents:2,limits:{minimumCents:20,recommendedCents:29,maximumCents:65},sizing:{settingsFingerprint:OrderSizing.fingerprint(policy)}};
      let book={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',ledgerId:'m8-ledger',revision:1,state:'ready',reason:null,validatedAt:base,
        activeRun:{closedAt:null,quantitySettingsFingerprint:OrderSizing.fingerprint(policy),maxContractsPerCycle:1,maxPriceCents:65},budget:{availableDeclaredCents:300},
        currentRound:{roundKey:before.binding.roundKey,contractFingerprint:before.contractFingerprint,initialBuyBlockedReason:null,ownPosition:{state:'none'},
          ownOrders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0}},priorOwnedRounds:[]};
      controller=OrderController.create({adapter,readExecutionBook:()=>book,now:()=>tick});
      if(['PREEXISTING_REVIEW','PREEXISTING_ROLE_EDIT'].includes(condition)){
        form.querySelector('#quantity').value='1';form.querySelector('#limit').value='29';
        renderReview(false);
        if(condition==='PREEXISTING_ROLE_EDIT'){const edit=document.createElement('div');edit.setAttribute('role','button');edit.textContent='Edit';form.querySelector('#edit').replaceWith(edit);}
      }
      const prepared=await controller.prepare(proposal,1),review=prepared.review;
      if(!review)return {prepared,sideClicks,reviewClicks,clicks,infoClicks,editClicks};
      if(condition==='FINAL_CLONE'){const node=form.querySelector('#final');node.replaceWith(node.cloneNode(true));}
      if(condition==='FEE_CHANGED')form.querySelector('#fee').textContent='$0.03 commissions and fees';
      if(condition==='INFO_CHANGED')form.querySelector('#quote-info').setAttribute('aria-label','changed detail');
      if(condition==='BINDING_CHANGED')env.collectorCommandId++;
      if(condition==='STOP_BEFORE')controller.pause('user_pause');
      book={...book,revision:2,state:'blocked',reason:'own_submission_unresolved',currentRound:{...book.currentRound,ownOrders:{...book.currentRound.ownOrders,submissionPendingQuantity:1}}};
      const permit={scope:'app-owned-entry',ledgerId:book.ledgerId,revision:2,attemptId:'m8-attempt',submitRequestId:'m8-submit',binding:{...before.binding,generation:8},
        expiresAt:base+(hydrating?2000:condition.startsWith('DONE_HYDRATE')?1500:100),issuedAt:base,reviewId:review.id,reviewFingerprint:review.fingerprint,action:'BUY',side,quantity:1,limitCents:29,feesCents:2};
      const submitted=await controller.submit(review.id,1,permit,8);await controller.submit(review.id,1,permit,8);
      if(ack){
        const {completion,receipt}=submitted.nativeOutcome,done=receiptPanel.querySelector('button');
        const beforeAck=doneClicks,proof={attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId:review.id,
          generation:permit.binding.generation,observedAt:(completion||receipt).observedAt};
        if(receipt)Object.assign(proof,{brokerOrderId:receipt.brokerOrderId,sourceUpdatedAt:receipt.sourceUpdatedAt});
        if(ack==='rollAfter')setTimeout(()=>env.collectorCommandId++,0);
        if(ack==='wrongReference')proof.brokerOrderId='other';
        if(ack==='wrongTime')proof.sourceUpdatedAt++;
        if(ack==='other')proof.attemptId='other';
        if(ack==='old')proof.generation--;
        if(ack==='expired')tick=permit.expiresAt;
        if(ack==='moved')env.collectorCommandId++;
        if(ack==='edited')receiptPanel.querySelector('p').textContent=receiptPanel.querySelector('p').textContent.replace('28¢','27¢');
        if(ack==='remounted')done.replaceWith(done.cloneNode(true));
        if(ack==='submit')done.type='submit';
        if(ack==='interference')receiptPanel.dispatchEvent(new MouseEvent('click',{bubbles:true}));
        if(ack==='duplicate')document.body.append(receiptPanel.cloneNode(true));
        if(ack==='manual')done.click();
        if(hydrating)await new Promise(resolve=>setTimeout(resolve,55));
        const pending=submitted.nativeOutcome.donePending===true;
        const confirmed=await adapter.dismissCompletion(proof,()=>ack!=='stopped');
        const replayed=await adapter.dismissCompletion(proof,()=>true);
        return {clicks,beforeAck,doneClicks,confirmed,replayed,completion,receipt,pending,visible:form.textContent.includes('order is complete')};
      }
      if(['DONE_ID','DONE_PAYOUT_ID','DONE_HYDRATE'].includes(condition)){
        const lastReceipt=submitted.nativeOutcome.receipt,target={...before.binding,...lastReceipt,lastReceipt};
        const repeated=adapter.readOwned(target);
        form.querySelector('dd').textContent='0 of 1';
        return {prepared,submitted,clicks,repeated,changed:adapter.readOwned(target)};
      }
      return {prepared,submitted,sideClicks,reviewClicks,clicks,infoClicks,editClicks,book,rawOrders:before.orders.state,rawPosition:before.position.state};
    },{side,switchSide,role,info,condition,ack});
  }finally{await page.close();}
}

async function scenario(browser,mode='PENDING',summaryLayout=false){
  const page=await browser.newPage();
  try{
    await page.route('**/*',route=>route.abort());await page.setContent(fixture);
    for(const content of sources)await page.addScriptTag({content});
    return await page.evaluate(async ({mode,summaryLayout})=>{
      const base=Date.parse('2026-11-14T23:34:00Z');let tick=base,clicks=0,reviewClicks=0,editClicks=0,controller;
      const reviewFees=mode==='FEE_ZERO'?57:mode==='FEE_NEGATIVE'?58:2;
      Date.now=()=>tick;
      const at=new Date(tick).toISOString(),url='https://robinhood.com/events/synthetic-ticket',title=document.querySelector('h1').textContent;
      const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
      const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at},spot={price:'$101.00',observedAt:at,...health};
      const observation=PublicRecords.sanitizeObservation({sourceUrl:url,title,terms,window:terms.window,observedAt:at,sourceHealth:health,
        acquisition:{generation:'synthetic-pair',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
        pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:59,ask:60},{side:'NO',threshold:'100.00',condition:'or above',bid:39,ask:40}]});
      const policy={mode:'manual',manualContracts:3,autoBudgetCents:null,autoMaxContracts:null,revision:1};
      const env={enabled:true,observation,spot,collectorCommandId:4,orderSizing:policy};
      if(mode!=='LEGACY_KNOWN'){document.querySelector('#positions').remove();document.querySelector('#orders').remove();}
      const form=document.querySelector('form');document.querySelector('#quantity').max='3';
      if(mode==='PREEXISTING_ELSEWHERE')document.body.insertAdjacentHTML('beforeend','<section><h2>History</h2><dl><dt>Order ID</dt><dd>owned-result-one</dd></dl></section>');
      const side=['NO_PENDING','NESTED_SPAN_AUX_NO'].includes(mode)?'NO':'YES',sideLabel=side==='YES'?'Yes':'No';
      form.querySelector('h2').textContent=`${sideLabel} · $100.00 or above`;form.querySelector('[role=tab]').textContent='Buy '+sideLabel;
      const fields=(pairs)=>'<dl>'+pairs.map(([name,value])=>`<dt>${name}</dt><dd>${value}</dd>`).join('')+'</dl>';
      function resultMarkup(){
        const partial=mode==='PARTIALLY_FILLED',filled=mode==='FILLED'||mode==='BAD_FILLED_COUNTS';
        const status=partial?'Partially filled':filled?'Filled':mode==='UNKNOWN_STATUS'?'Processing':'Pending';
        const pairs=[['Contract',title],['Order ID','owned-result-one'],['Side',mode==='WRONG_SIDE'?'No':sideLabel],['Action','Buy'],['Status',status],
          ['Contracts',mode==='WRONG_QUANTITY'?'4':'3'],['Filled contracts',partial?'1':filled&&mode!=='BAD_FILLED_COUNTS'?'3':mode==='BAD_PENDING_COUNTS'?'1':'0'],
          ['Remaining contracts',filled?'0':partial?'2':mode==='BAD_PENDING_COUNTS'?'2':'3'],['Limit price',mode==='WRONG_PRICE'?'30¢':'29¢'],
          ['Total fees',mode==='BAD_FEE_UNITS'?'2 USD':'2¢'],['Updated at',new Date(mode==='FUTURE_UPDATE'?tick+1000:mode==='OLD_UPDATE'?base-1:tick).toISOString()]];
        if(mode==='MISSING_ID')pairs.splice(pairs.findIndex(([name])=>name==='Order ID'),1);
        if(mode==='MISSING_FEE')pairs.splice(pairs.findIndex(([name])=>name==='Total fees'),1);
        if(mode==='DUPLICATE_ID')pairs.push(['Order ID','another-id']);
        return `<h2>${sideLabel} · $${mode==='WRONG_TARGET'?'99.00':'100.00'} or above</h2><h3>Order submitted</h3>`+fields(pairs);
      }
      const entryHTML=form.innerHTML;
      function renderReview(countClick=true){
        if(countClick)reviewClicks++;
        const cost=((3*29+reviewFees)/100).toFixed(2),fee=(reviewFees/100).toFixed(2);
        form.innerHTML=summaryLayout?`<div><span>${sideLabel} · $100.00 or above</span></div><div><div id="summary-review"><div><div><div>
          <div><span>Contracts</span><span>3</span></div>
          <div><div><span>Limit Price</span><div><span>Bid 13¢ · </span><span>Ask 14¢</span></div></div><span>29¢</span></div>
          <div><span>Time in Force</span><span>Good till date</span></div>
          <div><div><span>Est. Cost</span><span>$${cost}</span></div><div><span>$${fee} commissions and fees</span></div></div>
          <div><span>${sideLabel} · $100.00 or above</span></div>
          <div><div><span>Order Summary</span></div><div><span>You're placing a limit order to buy 3 contracts of ${sideLabel} · $100.00 or above that expires tomorrow at 6:45 PM. You agree to synthetic terms.</span></div></div>
          </div></div></div><div><button type="button" id="owned-submit"><span><span><span>Buy</span></span></span></button><button type="button" id="summary-edit"><span><span><span>Edit</span></span></span></button></div></div></div>`
          :`<h2>${sideLabel} · $100.00 or above</h2><h3>Review order</h3>`+fields([
          ['Side',sideLabel],['Action','Buy'],['Contracts','3'],['Limit price','29¢'],['Fees',reviewFees+'¢'],['Time in force','Good till date'],['Expiration','November 14, 2026 6:45 PM EST']
        ])+'<button type="button" id="owned-submit">Submit order</button>';
        const resultScope=summaryLayout?form.querySelector('#summary-review'):form;
        if(mode.startsWith('NESTED_SPAN_AUX')){
          const label=[...resultScope.querySelectorAll('span')].find(n=>n.textContent==='Limit Price'),aux=label.parentElement.children[1],span=document.createElement('span');
          span.textContent=aux.textContent;aux.replaceWith(span);
        }
        if(summaryLayout==='sibling'){
          const card=resultScope.parentElement,header=document.createElement('header');header.id='identity-header';card.id='review-card';
          const target=[...resultScope.querySelectorAll('span')].find(n=>!n.children.length&&n.textContent===sideLabel+' · $100.00 or above');
          header.append(target.parentElement);form.firstElementChild.remove();card.prepend(header);card.append(document.createElement('footer'),document.createElement('footer'));
          const label=[...resultScope.querySelectorAll('span')].find(n=>n.textContent==='Limit Price'),left=label.parentElement,row=left.parentElement,primary=left.nextElementSibling;
          const auxiliary=document.createElement('span');auxiliary.id='review-auxiliary';auxiliary.innerHTML=left.children[1].innerHTML;row.replaceChildren(label,primary);row.after(auxiliary);
          const summaryLabel=[...resultScope.querySelectorAll('span')].find(n=>n.textContent==='Order Summary'),value=summaryLabel.parentElement.nextElementSibling,p=document.createElement('p');p.innerHTML=value.innerHTML;value.replaceWith(p);
        }
        const leaves=()=>[...resultScope.querySelectorAll('span')].filter(n=>!n.children.length),exact=s=>leaves().find(n=>n.textContent===s);
        const summary=()=>leaves().find(n=>n.textContent.startsWith("You're placing"));
        if(summaryLayout==='sibling'){
          const header=form.querySelector('#identity-header'),card=form.querySelector('#review-card'),aux=form.querySelector('#review-auxiliary');
          if(mode==='HEADER_WRONG_TARGET')header.querySelector('span').textContent=sideLabel+' · $99.00 or above';
          if(mode==='HEADER_WRONG_SIDE')header.querySelector('span').textContent='No · $100.00 or above';
          if(mode==='HEADER_WRONG_CONDITION')header.querySelector('span').textContent=sideLabel+' · $100.00 or below';
          if(mode==='HEADER_DUPLICATE')header.append(header.querySelector('span').cloneNode(true));
          if(mode==='HEADER_GLOBAL')document.body.append(header);
          if(mode==='HEADER_WHOLE_FORM')form.append(header);
          if(mode==='BODY_WRONG_HEADER')resultScope.insertAdjacentHTML('afterbegin','<span>Yes · $99.00 or above</span>');
          if(mode==='EXTRA_CARD_CONTROL')card.insertAdjacentHTML('beforeend','<button type="button">Edit</button>');
          if(mode==='AUX_MISSING')aux.remove();
          if(mode==='AUX_MALFORMED')aux.textContent='Bid 13¢ Ask 14¢';
          if(mode==='AUX_DUPLICATE')aux.after(aux.cloneNode(true));
          if(mode==='AUX_HIDDEN')aux.hidden=true;
          if(mode==='AUX_SELF_ROLE')aux.setAttribute('role','button');
          if(mode==='AUX_SELF_EDITABLE')aux.setAttribute('contenteditable','true');
          if(mode==='AUX_SELF_TABINDEX')aux.setAttribute('tabindex','0');
          if(mode==='AUX_DESC_CONTROL')aux.append(document.createElement('button'));
          if(mode==='AUX_DESC_ROLE')aux.querySelector('span').setAttribute('role','button');
          if(mode==='AUX_DESC_EDITABLE')aux.querySelector('span').setAttribute('contenteditable','true');
          if(mode==='AUX_RENDERED_TEXT')aux.innerHTML='<span style="display:block">Bid 13¢ ·</span><span>Ask 14¢</span>';
          if(mode==='PRIMARY_WITHOUT_UNIT')exact('29¢').textContent='29';
          if(mode==='QUOTE_AS_PRIMARY')exact('29¢').textContent='Bid 13¢ · Ask 14¢';
        }
        if(summaryLayout){
          document.querySelector('#summary-edit').addEventListener('click',()=>{editClicks++;form.innerHTML=entryHTML;bindEntry();});
          if(mode==='AUXILIARY_CHANGES'){exact('Bid 13¢ · ').textContent='Bid 77¢ · ';exact('Ask 14¢').textContent='Ask 88¢';}
          if(mode==='DUPLICATE_REVIEW')resultScope.insertAdjacentHTML('afterend',resultScope.outerHTML);
          if(mode==='DUPLICATE_ROW')exact('Contracts').parentElement.insertAdjacentHTML('afterend',exact('Contracts').parentElement.outerHTML);
          if(mode==='DUPLICATE_PRIMARY')exact('29¢').innerHTML='<span>29¢</span><span>29¢</span>';
          if(mode==='MISSING_PRIMARY')exact('29¢').textContent='Unavailable';
          if(mode==='UNKNOWN_AUXILIARY')exact('Ask 14¢').textContent='Fee 14¢';
          if(mode==='MISSING_REVIEW_FEE')exact(`$${fee} commissions and fees`).textContent='Fees included';
          if(mode==='OUTSIDE_REVIEW_FEE')resultScope.after(exact(`$${fee} commissions and fees`));
          if(mode==='DUPLICATE_REVIEW_FEE')exact(`$${fee} commissions and fees`).parentElement.insertAdjacentHTML('beforeend',`<span>$${fee} commissions and fees</span>`);
          if(mode==='WRONG_COST')exact(`$${cost}`).textContent='$0.90';
          if(mode==='WRONG_SUMMARY_QUANTITY')summary().textContent=summary().textContent.replace('buy 3','buy 2');
          if(mode==='WRONG_SUMMARY_SIDE')summary().textContent=summary().textContent.replace('of Yes','of No');
          if(mode==='WRONG_SUMMARY_TARGET')summary().textContent=summary().textContent.replace('$100.00','$99.00');
          if(mode==='WRONG_SUMMARY_CONDITION')summary().textContent=summary().textContent.replace('or above','or below');
          if(mode==='BAD_EXPIRY')summary().textContent=summary().textContent.replace('tomorrow at 6:45 PM','soon');
          if(mode==='DISABLED_BUY')resultScope.querySelector('#owned-submit').disabled=true;
          if(mode==='ARIA_DISABLED_BUY')resultScope.querySelector('#owned-submit').setAttribute('aria-disabled','true');
          if(mode==='DUPLICATE_BUY')resultScope.insertAdjacentHTML('beforeend','<button type="button">Buy</button>');
          if(mode==='GLOBAL_BUY')document.body.insertAdjacentHTML('beforeend','<button type="button">Buy</button>');
          if(mode==='FOREIGN_FORM'){const foreign=document.createElement('form');foreign.append(resultScope);document.body.append(foreign);}
          if(mode==='REPLACED_ENTRY_FORM')form.replaceWith(form.cloneNode(true));
          if(mode==='STOP_PREPARING')controller.pause('user_pause');
          if(mode==='CHANGED_COMMAND_PREPARING')env.collectorCommandId=5;
        }
        resultScope.querySelector('#owned-submit').addEventListener('click',()=>{
          clicks++;tick=base+1;
          if(mode==='STOP_DURING')controller.pause('user_pause');
          if(mode==='WRONG_COMMAND_AFTER_CLICK')env.collectorCommandId=5;
          if(mode==='OUTSIDE_ROOT'){const replacement=document.createElement('form');replacement.innerHTML=resultMarkup();form.replaceWith(replacement);}
          else if(mode==='UNRELATED_RESULT'){document.body.insertAdjacentHTML('beforeend','<section>'+resultMarkup()+'</section>');}
          else if(mode==='REPLACED_INNER_RESULT')resultScope.replaceWith(Object.assign(document.createElement('div'),{innerHTML:resultMarkup()}));
          else if(mode==='SIBLING_RESULT')resultScope.insertAdjacentHTML('afterend','<div>'+resultMarkup()+'</div>');
          else if(mode==='SIBLING_AFTER_BODY_CLEAR'){resultScope.innerHTML='<p>Submitted</p>';resultScope.insertAdjacentHTML('afterend','<div>'+resultMarkup()+'</div>');}
          else if(mode.endsWith('_REMOUNT')){
            const markup=resultMarkup();
            resultScope.innerHTML=markup.replace('<dt>Filled contracts</dt><dd>0</dd>','');
            setTimeout(()=>{
              const successor=document.createElement('div');successor.innerHTML=mode==='WRONG_ID_REMOUNT'?markup.replace('owned-result-one','other-id'):markup;
              resultScope.replaceWith(successor);
              if(mode==='AMBIGUOUS_SLOT_REMOUNT')successor.after(document.createElement('aside'));
            },0);
          } else resultScope.innerHTML=resultMarkup();
          setTimeout(()=>{tick=base+200;},mode.endsWith('_REMOUNT')?180:0);
        });
      }
      function bindEntry(){form.querySelector('#review').addEventListener('click',()=>renderReview());}
      bindEntry();
      const adapter=Ticket.create({document,location:{origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'},documentId:'owned-document',readPublic:()=>env,now:()=>tick});
      const before=adapter.readAccount(1);
      const proposal={...before.binding,action:'BUY',mode:'BUY',side,quantity:3,eligible:true,expiresAt:new Date(base+30000).toISOString(),
        probability:.5,exitFeeReserveCents:2,limits:{minimumCents:20,recommendedCents:29,maximumCents:50},sizing:{settingsFingerprint:OrderSizing.fingerprint(policy)}};
      if(mode==='PROBABILITY_MISSING')delete proposal.probability;
      if(mode==='PROBABILITY_NONFINITE')proposal.probability=NaN;
      if(mode==='PROBABILITY_INVALID')proposal.probability=1.1;
      if(mode==='RESERVE_MISSING')delete proposal.exitFeeReserveCents;
      if(mode==='RESERVE_NONFINITE')proposal.exitFeeReserveCents=Infinity;
      if(mode==='RESERVE_BELOW_FLOOR')proposal.exitFeeReserveCents=1;
      if(mode!=='LEGACY_UNKNOWN'&&mode!=='LEGACY_KNOWN')proposal.eligibilityScope='app-owned-entry';
      let book={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',ledgerId:'synthetic-ledger',revision:1,state:'ready',reason:null,validatedAt:base,
        activeRun:{closedAt:null,quantitySettingsFingerprint:OrderSizing.fingerprint(policy),maxContractsPerCycle:3,maxPriceCents:50},budget:{availableDeclaredCents:300},
        currentRound:{roundKey:before.binding.roundKey,contractFingerprint:before.contractFingerprint,initialBuyBlockedReason:null,ownPosition:{state:'none'},
          ownOrders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0}},priorOwnedRounds:[]};
      if(mode==='UNKNOWN_APP_BOOK'){book.state='blocked';book.reason='own_submission_unresolved';}
      controller=OrderController.create({adapter,readExecutionBook:()=>book,now:()=>tick});
      if(summaryLayout&&['PREEXISTING_REVIEW','UNOWNED_REVIEW'].includes(mode))renderReview(false);
      if(mode==='UNOWNED_REVIEW')return {unowned:adapter.readReview(1,'BUY'),clicks,reviewClicks};
      let prepared=await controller.prepare(proposal,1);
      if(mode==='REPEAT_EDIT'&&prepared.kind==='REVIEW_READY')prepared=await controller.prepare(proposal,1);
      const review=prepared.review;
      if(!review)return {prepared,clicks,reviewClicks,rawPosition:before.position.state,rawOrders:before.orders.state};
      if(mode==='PREEXISTING_IN_REVIEW')(summaryLayout?form.querySelector('#summary-review'):form).insertAdjacentHTML('beforeend',fields([['Order ID','owned-result-one']]));
      const changeReview=(name,value)=>{
        if(summaryLayout){
          const spans=[...form.querySelectorAll('#summary-review span')].filter(n=>!n.children.length);
          if(name==='Fees'){spans.find(n=>n.textContent.endsWith(' commissions and fees')).textContent='$'+(Number(value.replace('¢',''))/100).toFixed(2)+' commissions and fees';return;}
          spans.find(n=>n.textContent==='29¢').textContent=value;return;
        }
        [...form.querySelectorAll('dt')].find(node=>node.textContent===name).nextElementSibling.textContent=value;
      };
      if(mode==='REVIEW_FEES_CHANGED')changeReview('Fees','3¢');
      if(mode==='FEE_NEGATIVE_BEFORE_SUBMIT')changeReview('Fees','58¢');
      if(mode==='REVIEW_PRICE_CHANGED')changeReview('Limit price','30¢');
      if(summaryLayout){
        const inner=form.querySelector('#summary-review'),spans=[...inner.querySelectorAll('span')].filter(n=>!n.children.length);
        if(mode==='REVIEW_QUANTITY_CHANGED')spans.find(n=>n.textContent==='3').textContent='2';
        if(mode==='REVIEW_EXPIRY_CHANGED'){const s=spans.find(n=>n.textContent.startsWith("You're placing"));s.textContent=s.textContent.replace('6:45 PM','6:46 PM');}
        if(mode==='REVIEW_TARGET_CHANGED')(summaryLayout==='sibling'?form.querySelector('#identity-header span'):spans.find(n=>n.textContent===sideLabel+' · $100.00 or above')).textContent=sideLabel+' · $99.00 or above';
        if(mode==='CLONED_HEADER'){const h=form.querySelector('#identity-header');h.replaceWith(h.cloneNode(true));}
        if(mode==='CLONED_HEADER_LEAF'){const h=form.querySelector('#identity-header span');h.replaceWith(h.cloneNode(true));}
        if(mode==='CLONED_CARD'){const c=form.querySelector('#review-card');c.replaceWith(c.cloneNode(true));}
        if(mode==='CLONED_INNER')inner.replaceWith(inner.cloneNode(true));
        if(mode==='CLONED_FINAL'){const b=inner.querySelector('#owned-submit');b.replaceWith(b.cloneNode(true));}
        if(mode==='REPLACED_FORM_AFTER_PREPARE')form.replaceWith(form.cloneNode(true));
        if(mode==='GENERIC_REPLACEMENT')form.innerHTML=`<h2>${sideLabel} · $100.00 or above</h2><h3>Review order</h3>`+fields([
          ['Side',sideLabel],['Action','Buy'],['Contracts','3'],['Limit price','29¢'],['Fees','2¢'],['Time in force','Good till date'],['Expiration','tomorrow at 6:45 PM']
        ])+'<button type="button">Submit order</button>';
      }
      if(mode==='STOP_BEFORE')controller.pause('user_pause');
      book={...book,revision:2,state:'blocked',reason:'own_submission_unresolved',currentRound:{...book.currentRound,ownOrders:{...book.currentRound.ownOrders,submissionPendingQuantity:3}}};
      if(mode==='PRIOR_UNKNOWN')book.priorOwnedRounds=[{state:'UNKNOWN'}];
      const permit={scope:'app-owned-entry',ledgerId:book.ledgerId,revision:2,attemptId:'synthetic-attempt',submitRequestId:'synthetic-submit',
        binding:{...before.binding,generation:8},expiresAt:base+100,issuedAt:base,reviewId:review.id,reviewFingerprint:review.fingerprint,
        action:'BUY',side,quantity:3,limitCents:29,feesCents:2};
      const permitChanges={BAD_REVIEW_ID:{reviewId:'wrong-review'},BAD_REVIEW_FP:{reviewFingerprint:'wrong-fingerprint'},BAD_PERMIT_SIDE:{side:'NO'},
        BAD_PERMIT_QUANTITY:{quantity:1},BAD_PERMIT_PRICE:{limitCents:30},BAD_PERMIT_FEES:{feesCents:3},EXPIRED_PERMIT:{expiresAt:base},FUTURE_PERMIT:{issuedAt:base+1},
        BAD_LEDGER_REVISION:{revision:1},BAD_PERMIT_SCOPE:{scope:'broker-wide'},BAD_PERMIT_DOCUMENT:{binding:{...permit.binding,documentId:'different-document'}},
        BAD_PERMIT_COMMAND:{binding:{...permit.binding,collectorCommandId:5}},BAD_PERMIT_CONTRACT:{binding:{...permit.binding,contractFingerprint:'different-contract'}}};
      Object.assign(permit,permitChanges[mode]||{});
      const submitted=await controller.submit(review.id,1,mode==='MISSING_PERMIT'?null:permit,mode==='BAD_GENERATION'?9:8);
      await controller.submit(review.id,1,permit,8);
      let ownedRead;
      if(mode.startsWith('READ_')){
        tick=base+1000;const target={roundKey:before.binding.roundKey,sourceUrl:before.binding.sourceUrl,contractFingerprint:before.contractFingerprint,
          brokerOrderId:'owned-result-one',side,quantity:3,limitCents:29,lastReceipt:{sourceUpdatedAt:base+1}};
        if(mode==='READ_ABSENT')form.innerHTML='<p>No row is visible</p>';
        if(mode==='READ_WRONG_ROUND')target.roundKey='prior-round';
        if(mode==='READ_DUPLICATE')document.body.insertAdjacentHTML('beforeend','<article><dl><dt>Order ID</dt><dd>owned-result-one</dd></dl></article>');
        if(mode==='READ_CONFLICT')changeReview('Limit price','30¢');
        ownedRead=adapter.readOwned(target);
      }
      return {prepared,submitted,final:controller.status(),clicks,reviewClicks,editClicks,ownedRead,book,rawPosition:before.position.state,rawOrders:before.orders.state};
    },{mode,summaryLayout});
  }finally{await page.close();}
}

test('owned actual native Review transitions report direct pending, partial and filled facts once with raw broker state still unknown',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const [mode,status,filled,remaining] of [['PENDING','PENDING',0,3],['NO_PENDING','PENDING',0,3],['PARTIALLY_FILLED','PARTIALLY_FILLED',1,2],['FILLED','FILLED',3,0]]){
      const result=await scenario(browser,mode);assert.equal(result.prepared.kind,'REVIEW_READY',mode);assert.equal(result.clicks,1,mode);
      assert.equal(result.rawPosition,'unknown');assert.equal(result.rawOrders,'unknown');assert.equal(result.submitted.kind,'UNKNOWN');
      assert.equal(result.submitted.nativeOutcome.clicked,true);const receipt=result.submitted.nativeOutcome.receipt;
      assert.equal(receipt.brokerOrderId,'owned-result-one',mode);assert.equal(receipt.status,status);assert.equal(receipt.quantity,3);
      assert.equal(receipt.filledQuantity,filled);assert.equal(receipt.remainingQuantity,remaining);assert.equal(receipt.limitCents,29);assert.equal(receipt.feeCents,2);
      assert.equal(receipt.side,mode==='NO_PENDING'?'NO':'YES');assert.equal(receipt.observedAt,receipt.receivedAt);assert.equal(receipt.sourceUpdatedAt,receipt.observedAt);
    }
  }finally{await browser.close();}
});

test('native missing, ambiguous, unrelated, preexisting and malformed result evidence remains unconfirmed after one controlled click',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const positive=await scenario(browser,'PENDING');assert.equal(positive.submitted.nativeOutcome.receipt.status,'PENDING');
    for(const mode of ['MISSING_ID','DUPLICATE_ID','UNKNOWN_STATUS','OUTSIDE_ROOT','UNRELATED_RESULT','PREEXISTING_ELSEWHERE','WRONG_SIDE','WRONG_QUANTITY',
      'WRONG_TARGET','WRONG_PRICE','BAD_FEE_UNITS','OLD_UPDATE','FUTURE_UPDATE','BAD_PENDING_COUNTS','BAD_FILLED_COUNTS','WRONG_COMMAND_AFTER_CLICK','STOP_DURING']){
      const result=await scenario(browser,mode);assert.equal(result.prepared.kind,'REVIEW_READY',mode);assert.equal(result.clicks,1,mode);
      assert.equal(result.submitted.kind,'UNKNOWN',mode);assert.equal(result.submitted.nativeOutcome.clicked,true,mode);
      assert.equal(Object.hasOwn(result.submitted.nativeOutcome,'receipt'),false,mode);
    }
    const missingFee=await scenario(browser,'MISSING_FEE');assert.equal(missingFee.submitted.nativeOutcome.receipt.status,'PENDING');
    assert.equal(missingFee.submitted.nativeOutcome.receipt.feeCents,null);assert.equal(missingFee.submitted.nativeOutcome.receipt.feeUnit,null);
  }finally{await browser.close();}
});

test('actual controller rejects mismatched Review, permit, generation, own uncertainty and Stop before native submit',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const positive=await scenario(browser,'PENDING');assert.equal(positive.clicks,1);assert.equal(positive.submitted.nativeOutcome.receipt.status,'PENDING');
    for(const mode of ['MISSING_PERMIT','BAD_REVIEW_ID','BAD_REVIEW_FP','BAD_PERMIT_SIDE','BAD_PERMIT_QUANTITY','BAD_PERMIT_PRICE','BAD_PERMIT_FEES',
      'EXPIRED_PERMIT','FUTURE_PERMIT','BAD_LEDGER_REVISION','BAD_PERMIT_SCOPE','BAD_PERMIT_DOCUMENT','BAD_PERMIT_COMMAND','BAD_PERMIT_CONTRACT',
      'BAD_GENERATION','REVIEW_FEES_CHANGED','REVIEW_PRICE_CHANGED','PREEXISTING_IN_REVIEW','PRIOR_UNKNOWN','STOP_BEFORE']){
      const result=await scenario(browser,mode);assert.equal(result.prepared.kind,'REVIEW_READY',mode);assert.equal(result.clicks,0,mode);
      assert.equal(result.submitted.kind,'PAUSED',mode);
    }
  }finally{await browser.close();}
});

test('app-book admission does not turn raw broker UNKNOWN into a legacy private proof',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const app=await scenario(browser,'PENDING');assert.equal(app.prepared.kind,'REVIEW_READY');assert.equal(app.rawOrders,'unknown');assert.equal(app.clicks,1);
    for(const mode of ['UNKNOWN_APP_BOOK','LEGACY_UNKNOWN']){
      const rejected=await scenario(browser,mode);assert.equal(rejected.prepared.kind,'PAUSED',mode);assert.equal(rejected.clicks,0,mode);assert.equal(rejected.rawOrders,'unknown');
    }
    const legacy=await scenario(browser,'LEGACY_KNOWN');assert.equal(legacy.prepared.kind,'REVIEW_READY');assert.equal(legacy.rawOrders,'known');
    assert.equal(legacy.rawPosition,'none');assert.equal(legacy.clicks,1);assert.equal(legacy.submitted.kind,'UNKNOWN');
    assert.equal(Object.hasOwn(legacy.submitted,'nativeOutcome'),false);
  }finally{await browser.close();}
});
test('known-ID native reads preserve original update time; absence is unobserved and contradictory rows conflict',async()=>{
  const browser=await chromium.launch({headless:true});try{
    const observed=await scenario(browser,'READ_KNOWN');assert.equal(observed.ownedRead.kind,'receipt');assert.equal(observed.ownedRead.receipt.status,'PENDING');
    assert.equal(observed.ownedRead.receipt.observedAt-observed.ownedRead.receipt.sourceUpdatedAt,999);assert.equal(observed.clicks,1);
    for(const mode of ['READ_ABSENT','READ_WRONG_ROUND']){const r=await scenario(browser,mode);assert.equal(r.ownedRead.kind,'unobserved',mode);assert.equal(r.clicks,1);}
    for(const mode of ['READ_DUPLICATE','READ_CONFLICT']){const r=await scenario(browser,mode);assert.equal(r.ownedRead.kind,'conflict',mode);assert.equal(r.clicks,1);}
  }finally{await browser.close();}
});
test('actual native initial BUY never submits zero/negative reviewed value or missing analysis',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const mode of ['PENDING','NO_PENDING']){const r=await scenario(browser,mode);assert.equal(r.prepared.kind,'REVIEW_READY');assert.equal(r.clicks,1);}
    for(const mode of ['FEE_ZERO','FEE_NEGATIVE','PROBABILITY_MISSING','PROBABILITY_NONFINITE','PROBABILITY_INVALID','RESERVE_MISSING','RESERVE_NONFINITE','RESERVE_BELOW_FLOOR']){
      const r=await scenario(browser,mode);assert.equal(r.prepared.kind,'PAUSED',mode);assert.equal(r.clicks,0,mode);
      assert.equal(r.prepared.reason,mode.startsWith('PROBABILITY_')?'entry_history_changed':mode.startsWith('FEE_')?'reviewed_edge_not_positive':'reviewed_edge_unverified',mode);
    }
    const changed=await scenario(browser,'FEE_NEGATIVE_BEFORE_SUBMIT');assert.equal(changed.prepared.kind,'REVIEW_READY');assert.equal(changed.submitted.kind,'PAUSED');assert.equal(changed.clicks,0);
  }finally{await browser.close();}
});
test('the declared content loader provides the actual policy and its dependencies before the native controller',()=>{
  const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'../extension/manifest.json'),'utf8'));
  const js=manifest.content_scripts.find(script=>script.js.includes('order-controller.js')).js;
  for(const dep of ['estimate.js','public-records.js','order-sizing.js'])assert.ok(js.indexOf(dep)<js.indexOf('auto-policy.js'));
  assert.ok(js.indexOf('auto-policy.js')<js.indexOf('order-controller.js'));
});

test('M6 native summary BUY uses actual rows and fees for both sides, scoped Edit and one owned submit',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const mode of ['PENDING','NO_PENDING','AUXILIARY_CHANGES','GLOBAL_BUY','REPEAT_EDIT','PREEXISTING_REVIEW']){
      const r=await scenario(browser,mode,true);assert.equal(r.prepared.kind,'REVIEW_READY',mode);assert.equal(r.clicks,1,mode);
      assert.equal(r.prepared.review.quantity,3);assert.equal(r.prepared.review.limitCents,29);assert.equal(r.prepared.review.feesCents,2);
      assert.equal(r.prepared.review.expiration,'tomorrow at 6:45 PM');assert.equal(r.prepared.review.timeInForce,'Good till date');
      assert.equal(r.submitted.kind,'UNKNOWN');assert.equal(r.submitted.nativeOutcome.receipt.status,'PENDING');
      assert.equal(r.submitted.nativeOutcome.receipt.side,mode==='NO_PENDING'?'NO':'YES');assert.equal(r.submitted.nativeOutcome.receipt.feeCents,2);
      assert.equal(r.rawOrders,'unknown');assert.equal(r.book.reason,'own_submission_unresolved');
      assert.equal(r.editClicks,['REPEAT_EDIT','PREEXISTING_REVIEW'].includes(mode)?1:0,mode);
      assert.equal(r.reviewClicks,mode==='REPEAT_EDIT'?2:1,mode);
    }
    const unowned=await scenario(browser,'UNOWNED_REVIEW',true);assert.equal(unowned.unowned.verified,false);assert.equal(unowned.clicks,0);
  }finally{await browser.close();}
});

test('M6 ambiguous or inconsistent summary Review facts never reach a native final click',async()=>{
  const browser=await chromium.launch({headless:true});try{
    assert.equal((await scenario(browser,'PENDING',true)).clicks,1);
    for(const mode of ['DUPLICATE_REVIEW','DUPLICATE_ROW','DUPLICATE_PRIMARY','MISSING_PRIMARY','UNKNOWN_AUXILIARY','MISSING_REVIEW_FEE',
      'DUPLICATE_REVIEW_FEE','OUTSIDE_REVIEW_FEE','WRONG_COST','WRONG_SUMMARY_QUANTITY','WRONG_SUMMARY_SIDE','WRONG_SUMMARY_TARGET','WRONG_SUMMARY_CONDITION',
      'BAD_EXPIRY','DISABLED_BUY','ARIA_DISABLED_BUY','DUPLICATE_BUY','FOREIGN_FORM','REPLACED_ENTRY_FORM','STOP_PREPARING','CHANGED_COMMAND_PREPARING','FEE_ZERO','FEE_NEGATIVE']){
      const r=await scenario(browser,mode,true);assert.equal(r.prepared.kind,'PAUSED',mode);assert.equal(r.clicks,0,mode);
    }
  }finally{await browser.close();}
});

test('M6 prepared summary requires the same Review and final button, unchanged economics, current permit and authority',async()=>{
  const browser=await chromium.launch({headless:true});try{
    assert.equal((await scenario(browser,'PENDING',true)).clicks,1);
    for(const mode of ['CLONED_INNER','CLONED_FINAL','REPLACED_FORM_AFTER_PREPARE','GENERIC_REPLACEMENT','REVIEW_FEES_CHANGED','REVIEW_PRICE_CHANGED','REVIEW_QUANTITY_CHANGED',
      'REVIEW_TARGET_CHANGED','REVIEW_EXPIRY_CHANGED','STOP_BEFORE','MISSING_PERMIT','BAD_GENERATION','BAD_PERMIT_DOCUMENT','BAD_PERMIT_COMMAND',
      'BAD_PERMIT_CONTRACT','EXPIRED_PERMIT','FUTURE_PERMIT','PREEXISTING_IN_REVIEW','PRIOR_UNKNOWN']){
      const r=await scenario(browser,mode,true);assert.equal(r.prepared.kind,'REVIEW_READY',mode);assert.equal(r.clicks,0,mode);assert.equal(r.submitted.kind,'PAUSED',mode);
      assert.equal(r.book.reason,'own_submission_unresolved');assert.equal(r.book.currentRound.ownOrders.submissionPendingQuantity,3);
    }
  }finally{await browser.close();}
});

test('M6 first result remains bound to exact inner Review without whole-form or history adoption',async()=>{
  const browser=await chromium.launch({headless:true});try{
    const filled=await scenario(browser,'FILLED',true);assert.equal(filled.clicks,1);assert.equal(filled.submitted.nativeOutcome.receipt.status,'FILLED');
    assert.equal(filled.submitted.nativeOutcome.receipt.filledQuantity,3);
    for(const mode of ['REPLACED_INNER_RESULT','SIBLING_RESULT','OUTSIDE_ROOT','UNRELATED_RESULT','PREEXISTING_ELSEWHERE','MISSING_ID','DUPLICATE_ID',
      'UNKNOWN_STATUS','BAD_FILLED_COUNTS','BAD_FEE_UNITS','OLD_UPDATE','FUTURE_UPDATE','STOP_DURING','WRONG_COMMAND_AFTER_CLICK']){
      const r=await scenario(browser,mode,true);assert.equal(r.prepared.kind,'REVIEW_READY',mode);assert.equal(r.clicks,1,mode);
      assert.equal(r.submitted.kind,'UNKNOWN',mode);assert.equal(r.submitted.nativeOutcome.clicked,true);assert.equal(Object.hasOwn(r.submitted.nativeOutcome,'receipt'),false,mode);
      assert.equal(r.book.reason,'own_submission_unresolved');assert.equal(r.book.currentRound.ownOrders.submissionPendingQuantity,3);
    }
  }finally{await browser.close();}
});

test('M7 sibling-header Review and direct primary row support both sides and scoped repeated Edit',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const mode of ['PENDING','NO_PENDING','REPEAT_EDIT','PREEXISTING_REVIEW','AUXILIARY_CHANGES','AUX_RENDERED_TEXT']){
      const r=await scenario(browser,mode,'sibling');assert.equal(r.prepared.kind,'REVIEW_READY',mode);assert.equal(r.clicks,1,mode);
      assert.equal(r.prepared.review.limitCents,29);assert.equal(r.prepared.review.feesCents,2);assert.equal(r.prepared.review.expiration,'tomorrow at 6:45 PM');
      assert.equal(r.submitted.nativeOutcome.receipt.status,'PENDING');assert.equal(r.submitted.nativeOutcome.receipt.side,mode==='NO_PENDING'?'NO':'YES');
      assert.equal(r.editClicks,['REPEAT_EDIT','PREEXISTING_REVIEW'].includes(mode)?1:0);assert.equal(r.book.reason,'own_submission_unresolved');
    }
    const unowned=await scenario(browser,'UNOWNED_REVIEW','sibling');assert.equal(unowned.unowned.verified,false);assert.equal(unowned.clicks,0);
  }finally{await browser.close();}
});

test('M7 identity and direct auxiliary ambiguity fail without borrowing header, primary or fee evidence',async()=>{
  const browser=await chromium.launch({headless:true});try{
    assert.equal((await scenario(browser,'PENDING','sibling')).clicks,1);
    for(const mode of ['HEADER_WRONG_TARGET','HEADER_WRONG_SIDE','HEADER_WRONG_CONDITION','HEADER_DUPLICATE','HEADER_GLOBAL','HEADER_WHOLE_FORM','BODY_WRONG_HEADER',
      'EXTRA_CARD_CONTROL','AUX_MISSING','AUX_MALFORMED','AUX_DUPLICATE','AUX_HIDDEN','AUX_SELF_ROLE','AUX_SELF_EDITABLE','AUX_SELF_TABINDEX',
      'AUX_DESC_CONTROL','AUX_DESC_ROLE','AUX_DESC_EDITABLE','DUPLICATE_PRIMARY','MISSING_PRIMARY','OUTSIDE_REVIEW_FEE','WRONG_COST','FEE_ZERO','FEE_NEGATIVE','STOP_PREPARING']){
      const r=await scenario(browser,mode,'sibling');assert.equal(r.prepared.kind,'PAUSED',mode);assert.equal(r.clicks,0,mode);
    }
  }finally{await browser.close();}
});

test('M7 pins card, header, target leaf, body and final button and preserves existing final revalidation',async()=>{
  const browser=await chromium.launch({headless:true});try{
    assert.equal((await scenario(browser,'PENDING','sibling')).clicks,1);
    for(const mode of ['CLONED_CARD','CLONED_HEADER','CLONED_HEADER_LEAF','CLONED_INNER','CLONED_FINAL','REPLACED_FORM_AFTER_PREPARE','REVIEW_TARGET_CHANGED',
      'REVIEW_FEES_CHANGED','REVIEW_PRICE_CHANGED','REVIEW_EXPIRY_CHANGED','STOP_BEFORE','EXPIRED_PERMIT','BAD_PERMIT_COMMAND','BAD_PERMIT_DOCUMENT']){
      const r=await scenario(browser,mode,'sibling');assert.equal(r.prepared.kind,'REVIEW_READY',mode);assert.equal(r.submitted.kind,'PAUSED',mode);assert.equal(r.clicks,0,mode);
      assert.equal(r.book.currentRound.ownOrders.submissionPendingQuantity,3);
    }
  }finally{await browser.close();}
});

test('M7 sibling identity never broadens first-result ownership beyond the exact original body',async()=>{
  const browser=await chromium.launch({headless:true});try{
    const positive=await scenario(browser,'FILLED','sibling');assert.equal(positive.clicks,1);assert.equal(positive.submitted.nativeOutcome.receipt.status,'FILLED');
    for(const mode of ['SIBLING_AFTER_BODY_CLEAR','REPLACED_INNER_RESULT','UNRELATED_RESULT','PREEXISTING_ELSEWHERE','MISSING_ID','DUPLICATE_ID','BAD_FILLED_COUNTS','STOP_DURING']){
      const r=await scenario(browser,mode,'sibling');assert.equal(r.prepared.kind,'REVIEW_READY',mode);assert.equal(r.clicks,1,mode);assert.equal(r.submitted.kind,'UNKNOWN',mode);
      assert.equal(Object.hasOwn(r.submitted.nativeOutcome,'receipt'),false,mode);assert.equal(r.book.reason,'own_submission_unresolved');assert.equal(r.book.currentRound.ownOrders.submissionPendingQuantity,3);
    }
  }finally{await browser.close();}
});

test('M7 legacy nested auxiliary SPAN remains supported without malformed direct-primary fallback',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const mode of ['NESTED_SPAN_AUX','NESTED_SPAN_AUX_NO']){
      const r=await scenario(browser,mode,true);assert.equal(r.prepared.kind,'REVIEW_READY',mode);assert.equal(r.clicks,1,mode);
      assert.equal(r.prepared.review.limitCents,29);assert.equal(r.submitted.nativeOutcome.receipt.side,mode.endsWith('_NO')?'NO':'YES');
    }
    for(const mode of ['PRIMARY_WITHOUT_UNIT','QUOTE_AS_PRIMARY','DUPLICATE_PRIMARY']){
      const r=await scenario(browser,mode,'sibling');assert.equal(r.prepared.kind,'PAUSED',mode);assert.equal(r.clicks,0,mode);
    }
  }finally{await browser.close();}
});

function assertM8Ready(result,side){
  assert.equal(result.prepared.kind,'REVIEW_READY',JSON.stringify(result));assert.equal(result.prepared.review.side,side);
  assert.equal(result.prepared.review.quantity,1);assert.equal(result.prepared.review.limitCents,29);assert.equal(result.prepared.review.feesCents,2);
  assert.equal(result.reviewClicks,1);assert.equal(result.clicks,1);assert.equal(result.infoClicks,0);
  assert.equal(result.submitted.kind,'UNKNOWN');assert.equal(result.submitted.nativeOutcome.receipt.status,'PENDING');
  assert.equal(result.submitted.nativeOutcome.receipt.side,side);assert.equal(result.submitted.nativeOutcome.receipt.quantity,1);
  assert.equal(result.rawOrders,'unknown');assert.equal(result.rawPosition,'unknown');assert.equal(result.book.reason,'own_submission_unresolved');
}

test('Manual BUY commits the quantity before price and Review on each side',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const side of ['YES','NO'])assertM8Ready(await m8Scenario(browser,{side,condition:'DEFERRED_QUANTITY'}),side);
  }finally{await browser.close();}
});

test('Manual BUY stops before Review on a reset, replacement, edit, invalid input, Stop or stale binding',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const condition of ['QUANTITY_RESET','QUANTITY_SWAP','QUANTITY_EDIT','QUANTITY_STOP','QUANTITY_EVENT_CHANGE','QUANTITY_STALE','QUANTITY_INVALID']){
      const r=await m8Scenario(browser,{condition});
      assert.deepEqual([r.reviewClicks,r.clicks],[0,0],condition);
      assert.notEqual(r.prepared.kind,'REVIEW_READY',condition);
    }
  }finally{await browser.close();}
});

test('Manual BUY reports a scoped quantity error without claiming a receipt or repeating the final click',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const side of ['YES','NO']){
      const r=await m8Scenario(browser,{side,condition:'QUANTITY_ERROR'});
      assert.equal(r.submitted.receiptDiagnostic,'review_quantity_error');
      assert.equal(r.submitted.kind,'UNKNOWN');assert.equal(r.submitted.nativeOutcome.receipt,undefined);
      assert.equal(r.clicks,1);assert.equal(r.reviewClicks,1);
    }
  }finally{await browser.close();}
});

test('M8 unchanged native BUTTON and plain nested Review positive controls remain valid',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const side of ['YES','NO'])assertM8Ready(await m8Scenario(browser,{side,role:false,info:false}),side);
  }finally{await browser.close();}
});

test('M8 ENTRY role-DIV side switches reach verified Review and one owned submit in both directions',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const side of ['YES','NO']){
      for(const role of [false,true]){
        const r=await m8Scenario(browser,{side,role,info:false});
        assertM8Ready(r,side);
        assert.equal(r.sideClicks,1,`Combined Buy ${side} must only be selected once`);
      }
      const selected=await m8Scenario(browser,{side,switchSide:false,info:false});assertM8Ready(selected,side);assert.equal(selected.sideClicks,0);
    }
  }finally{await browser.close();}
});

test('M8 exact nested quote-info annotation preserves both primary prices and is never clicked',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const side of ['YES','NO']){
      assertM8Ready(await m8Scenario(browser,{side,role:false,switchSide:false,info:false}),side);
      const r=await m8Scenario(browser,{side,role:false,switchSide:false});assertM8Ready(r,side);assert.equal(r.sideClicks,0);
    }
  }finally{await browser.close();}
});

test('M8 combined native ENTRY and nested Review contracts retain one final click and exact body receipt',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const side of ['YES','NO'])assertM8Ready(await m8Scenario(browser,{side}),side);
    const existing=await m8Scenario(browser,{condition:'PREEXISTING_REVIEW'});assertM8Ready(existing,'NO');assert.equal(existing.editClicks,1);
    const unrelated=await m8Scenario(browser,{condition:'RESULT_SIBLING'});assert.equal(unrelated.prepared.kind,'REVIEW_READY');assert.equal(unrelated.clicks,1);
    assert.equal(unrelated.submitted.kind,'UNKNOWN');assert.equal(Object.hasOwn(unrelated.submitted.nativeOutcome,'receipt'),false);
    assert.equal(unrelated.book.currentRound.ownOrders.submissionPendingQuantity,1);
  }finally{await browser.close();}
});

test('M8 ENTRY rejects unavailable, ambiguous and foreign role controls and preserves Stop and readback',async()=>{
  const browser=await chromium.launch({headless:true});try{
    assertM8Ready(await m8Scenario(browser,{role:false,info:false}),'NO');
    for(const condition of ['SIDE_DISABLED','SIDE_DISABLED_ATTRIBUTE','SIDE_MISSING_ENABLED','SIDE_UNKNOWN_ENABLED','SIDE_WRONG_ROLE','SIDE_TABINDEX','SIDE_INERT','SIDE_PARENT_DISABLED',
      'SIDE_DUPLICATE','SIDE_NATIVE_DUPLICATE','SIDE_OUTSIDE_FORM','SIDE_OUTSIDE_HEADER','SIDE_NO_UPDATE','SIDE_STOP','ROLE_REVIEW']){
      const r=await m8Scenario(browser,{info:false,condition});assert.equal(r.prepared.kind,'PAUSED',condition);assert.equal(r.reviewClicks,0,condition);assert.equal(r.clicks,0,condition);
      if(!['SIDE_NO_UPDATE','SIDE_STOP','ROLE_REVIEW'].includes(condition))assert.equal(r.sideClicks,0,condition);
      if(condition==='SIDE_STOP')assert.equal(r.prepared.reason,'user_pause');
    }
  }finally{await browser.close();}
});

test('M8 quote-info exception rejects malformed and foreign annotations without expanding direct auxiliary support',async()=>{
  const browser=await chromium.launch({headless:true});try{
    assertM8Ready(await m8Scenario(browser,{role:false,switchSide:false,info:false}),'NO');
    for(const condition of ['INFO_LABEL','INFO_TYPE','INFO_MISSING_TYPE','INFO_CONTROLS','INFO_DESCRIBEDBY','INFO_OWNS','INFO_EXPANDED','INFO_BUSY',
      ...['aria-label','aria-controls','aria-describedby','aria-owns','aria-expanded','aria-busy'].map(attr=>'INFO_MISSING_'+attr),
      'INFO_DISABLED','INFO_ARIA_DISABLED','INFO_INERT','INFO_DUPLICATE','INFO_FOREIGN','INFO_WRONG_BRANCH','INFO_TEXT','INFO_LINK','INFO_INPUT',
      'INFO_UNKNOWN_CONTROL','INFO_FOCUSABLE','INFO_EDITABLE','INFO_SVG_ROLE','INFO_AUX_ROLE','INFO_AUX_FOCUSABLE','INFO_AUX_EDITABLE',
      'INFO_UNSUPPORTED_TAG','INFO_ROLE','INFO_SELF_FOCUSABLE','INFO_MALFORMED_QUOTES','INFO_DIRECT_AUX','WRONG_COST','WRONG_IDENTITY','ROLE_FINAL','PREEXISTING_ROLE_EDIT']){
      const r=await m8Scenario(browser,{role:false,switchSide:false,condition});assert.equal(r.prepared.kind,'PAUSED',condition);assert.equal(r.clicks,0,condition);assert.equal(r.infoClicks,0,condition);
    }
  }finally{await browser.close();}
});

test('M8 recognized annotation does not bypass final node, economics, binding or Stop revalidation',async()=>{
  const browser=await chromium.launch({headless:true});try{
    assertM8Ready(await m8Scenario(browser,{}),'NO');
    for(const condition of ['FINAL_CLONE','FEE_CHANGED','INFO_CHANGED','BINDING_CHANGED','STOP_BEFORE']){
      const r=await m8Scenario(browser,{condition});assert.equal(r.prepared.kind,'REVIEW_READY',condition);assert.equal(r.clicks,0,condition);
      assert.equal(r.submitted.kind,'PAUSED',condition);assert.equal(r.book.currentRound.ownOrders.submissionPendingQuantity,1);
    }
  }finally{await browser.close();}
});

test('a persisted completion dismisses only the original Done once and verifies disappearance',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const side of ['YES','NO'])for(const condition of ['DONE_PAYOUT','DONE_PAYOUT_ID']){
      const r=await m8Scenario(browser,{side,condition,ack:'persisted'});
      assert.equal(r.clicks,1);assert.equal(r.beforeAck,0);assert.equal(r.doneClicks,1);
      assert.equal(r.confirmed,true);assert.equal(r.replayed,false);assert.equal(r.visible,false);
      if(condition==='DONE_PAYOUT'){assert.equal(r.receipt,undefined);assert.equal(r.completion.priceCents,28);}
      else assert.equal(r.receipt.status,'FILLED');
    }
    for(const ack of ['manual','other','old','stopped','expired','moved','edited','remounted','submit','interference','stuck','replaced','reemerge','duplicate']){
      const r=await m8Scenario(browser,{side:'NO',condition:'DONE_PAYOUT',ack});
      assert.equal(r.clicks,1,ack);assert.equal(r.beforeAck,0,ack);
      assert.equal(r.doneClicks,['manual','stuck','replaced','reemerge'].includes(ack)?1:0,ack);
      assert.equal(r.confirmed,false,ack);assert.equal(r.replayed,false,ack);
      assert.equal(r.visible,ack!=='manual',ack);
    }
  }finally{await browser.close();}
});

test('Done must remain unchanged throughout confirmation hydration while separate receipt fields may arrive late',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const mode of ['initial','invisible','submit','attribute','hidden','ancestor','child','label','reinsert','swap',
      'reference-changed','reference','unchanged']){
      const ack='hydrate-'+mode,allowed=['reference','unchanged'].includes(mode);
      const r=await m8Scenario(browser,{side:'NO',condition:'DONE_PAYOUT',ack});
      assert.equal(r.clicks,1,ack);assert.equal(r.beforeAck,0,ack);assert.equal(r.doneClicks,allowed?1:0,ack);
      assert.equal(r.pending,allowed,ack);assert.equal(r.confirmed,allowed,ack);assert.equal(r.replayed,false,ack);
      assert.equal(r.visible,!allowed,ack);
      if(mode.startsWith('reference'))assert.equal(r.receipt?.status,'FILLED',ack);
      else assert.equal(r.completion?.priceCents,28,ack);
    }
  }finally{await browser.close();}
});

test('a direct completion after the original Buy distinguishes a visible completion from an identified receipt',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const side of ['YES','NO'])for(const condition of ['DONE_IN_PLACE','DONE_REMOUNT','DONE_ASYNC','DONE_ID','DONE_PAYOUT','DONE_PAYOUT_ID','DONE_HYDRATE','DONE_HYDRATE_NO_REFERENCE']){
      const r=await m8Scenario(browser,{side,condition}),outcome=r.submitted.nativeOutcome;
      assert.equal(r.clicks,1);assert.equal(r.submitted.kind,'UNKNOWN');assert.equal(outcome.clicked,true);
      if(['DONE_ID','DONE_PAYOUT_ID','DONE_HYDRATE'].includes(condition)){
        assert.equal(outcome.receipt?.status,'FILLED',condition);assert.equal(outcome.receipt.brokerOrderId,'m8-owned-result');
        assert.equal(outcome.receipt.limitCents,29);assert.equal(outcome.receipt.feeCents,2);assert.equal(outcome.receipt.side,side);
        assert.deepEqual(r.repeated,{kind:'unobserved'});assert.deepEqual(r.changed,{kind:'conflict'});
        assert.equal(outcome.completion,undefined);
      }else{
        assert.equal(outcome.receipt,undefined);
        assert.deepEqual(outcome.completion,{attemptId:'m8-attempt',submitRequestId:'m8-submit',reviewId:r.prepared.review.id,
          generation:8,observedAt:Date.parse('2026-11-14T23:34:00.001Z'),priceCents:condition==='DONE_ASYNC'?28.5:28});
      }
    }
    for(const mode of ['PARTIAL','SIDE','PRICE','TARGET','BAD_HEADING','CONFLICT','SIBLING','REPLACED_FORM','REPLAY','HEADER','OLD',
      'CANCELED','DENIED','ERROR','REMAINING','STALE_ID','EXISTING_ID','DUPLICATE_ID','REVOKED','INTERFERENCE',
      'EXTRA_ID','OTHER_ID','STATUS_ID','REJECTED_ID','ALERT_ID','QUANTITY_ID','PAYOUT_WRONG','PAYOUT_DUPLICATE','PAYOUT_CONFLICT',
      'HYDRATE_CHANGED','HYDRATE_INTERFERENCE','HYDRATE_CLONE','HYDRATE_STALE']){
      const r=await m8Scenario(browser,{side:'YES',condition:'DONE_'+mode});
      assert.equal(r.prepared.kind,'REVIEW_READY',mode);
      const outcome=r.submitted.nativeOutcome;
      assert.equal(r.clicks,1,mode);assert.equal(outcome.clicked,true,mode);
      assert.equal(outcome.receipt,undefined,mode);assert.equal(outcome.completion,undefined,mode);
    }
  }finally{await browser.close();}
});

test('remounted native receipt requires the new ID first seen in the original owned Review and the same form slot',async()=>{
  const browser=await chromium.launch({headless:true});try{
    for(const mode of ['BOUND_REMOUNT','WRONG_ID_REMOUNT','AMBIGUOUS_SLOT_REMOUNT','REPLACED_INNER_RESULT']){
      const result=await scenario(browser,mode,true);
      assert.equal(result.prepared.kind,'REVIEW_READY',mode);assert.equal(result.clicks,1,mode);
      const receipt=result.submitted.nativeOutcome.receipt;
      if(mode==='BOUND_REMOUNT'){assert.equal(receipt?.brokerOrderId,'owned-result-one',mode);assert.equal(receipt.status,'PENDING');}
      else assert.equal(receipt,undefined,mode);
    }
  }finally{await browser.close();}
});
for(const side of ['YES','NO'])test(side+' verified compact fill without a payout row dismisses exactly once',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const r=await m8Scenario(browser,{side,condition:'DONE_COMPACT_ID',ack:'persisted'});
    assert.equal(r.receipt.status,'FILLED');
    assert.equal(r.receipt.side,side);
    assert.equal(r.clicks,1);
    assert.equal(r.beforeAck,0);
    assert.equal(r.doneClicks,1);
    assert.equal(r.confirmed,true);
    assert.equal(r.replayed,false);
    assert.equal(r.visible,false);
  }finally{await browser.close();}
});
test('compact confirmations require a durable matching reference or the original full payout evidence',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const ack of ['wrongReference','wrongTime','stopped','expired','moved','remounted','submit','duplicate','manual','rollAfter']){
      const r=await m8Scenario(browser,{side:'NO',condition:'DONE_COMPACT_ID',ack});
      assert.equal(r.receipt.status,'FILLED',ack);
      assert.equal(r.clicks,1,ack);
      assert.equal(r.doneClicks,['manual','rollAfter'].includes(ack)?1:0,ack);
      assert.equal(r.confirmed,false,ack);
      assert.equal(r.replayed,false,ack);
    }
    const r=await m8Scenario(browser,{side:'YES',condition:'DONE_NO_PAYOUT',ack:'persisted'});
    assert.equal(r.completion.priceCents,28);
    assert.equal(r.receipt,undefined);
    assert.equal(r.pending,false);
    assert.equal(r.doneClicks,0);
  }finally{await browser.close();}
});
test('a compact result cannot lose its payout during hydration and still dismiss',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const r=await m8Scenario(browser,{side:'YES',condition:'DONE_PAYOUT',ack:'hydrate-no-payout'});
    assert.equal(r.clicks,1);
    assert.equal(r.receipt,undefined);
    assert.equal(r.doneClicks,0);
    assert.equal(r.confirmed,false);
    assert.equal(r.replayed,false);
  }finally{await browser.close();}
});
