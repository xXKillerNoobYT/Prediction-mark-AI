'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PMAI_PLAYWRIGHT_MODULE||'playwright');
const script=name=>fs.readFileSync(path.join(__dirname,'../extension',name+'.js'),'utf8');
test('inactive-book entry rechecks the selected fractional native quote and retains proof only on the owned review',async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    async function exercise(mode,side='NO'){
      const page=await browser.newPage();
      try{
        await page.route('**/*',route=>route.abort());
        await page.setContent('<h1>BTC 15 min · 6:30–6:45 PM EST</h1><form></form>');
        for(const name of ['market','public-records','estimate','order-sizing','auto-policy','proposals','ticket','order-controller'])await page.addScriptTag({content:script(name)});
        return await page.evaluate(async({mode,side})=>{
          const base=Date.parse('2026-11-14T23:34:00Z'),iso=t=>new Date(t).toISOString();
          const switching=mode.startsWith('switch-');
          let t=base,selected=switching&&side==='YES'?'NO':'YES',sideClicks=0,reviewClicks=0,finalClicks=0;
          const form=document.querySelector('form'),title=document.querySelector('h1').textContent,fmt=s=>s==='YES'?'Yes':'No';
          const sourceUrl='https://robinhood.com/events/fixture',instrumentId='22222222-2222-4222-8222-222222222222';
          const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
          const roundKey=Market.roundKey(terms.window,terms.threshold,sourceUrl),health={sourceStatus:'fresh',lastReadAt:iso(t),lastSourceUpdateAt:iso(t)};
          const observation=PublicRecords.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:iso(t),sourceHealth:health,
            acquisition:{generation:'fixture',cycleId:1,capturedAt:iso(t),eventReadAt:iso(t),spotReadAt:iso(t),pairSkewMs:0,status:'paired'},
            // A fractional 5.1c ask rounds up to 6c, leaving 40c after costs at the 50% cap.
            pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:side==='YES'?4.3:94.9,ask:side==='YES'?5.1:95.7},{side:'NO',threshold:'100.00',condition:'or above',bid:side==='NO'?4.3:94.9,ask:side==='NO'?5.1:95.7}]});
          observation.exchangeContractId=instrumentId;
          for(const row of observation.pairs){
            row.provenance='companion-public-book';row.quoteEvidence={kind:row.provenance,roundKey,sourceUrl,instrumentId,eventId:'11111111-1111-4111-8111-111111111111',symbol:'KXBTC15M-SYNTHETIC',
              quoteState:'inactive',eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',
              bidVenueTimestamp:iso(t),askVenueTimestamp:iso(t),sourceUpdatedAt:iso(t),receivedAt:iso(t),validatedAt:iso(t),identityVerifiedAt:iso(t),metadataReceivedAt:iso(t)};
          }
          observation.pairs[0].quoteEvidence.nativeTicketQuote={side:'YES',bid:observation.pairs[0].bid,ask:observation.pairs[0].ask,roundKey,instrumentId,observedAt:iso(t)};
          const spot={price:'$101.00',observedAt:iso(t),...health};
          const orderSizing={mode:'manual',manualContracts:1,autoBudgetCents:null,autoMaxContracts:null,revision:1};
          const env={enabled:true,observation,spot,collectorCommandId:4,orderSizing};
          const a=Ticket.create({document,location:{origin:'https://robinhood.com',pathname:'/events/fixture'},documentId:'synthetic',readPublic:()=>env,now:()=>t});
          const binding=a.readAccount(1).binding,ownOrders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
          let book={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',ledgerId:'fixture',revision:1,state:'ready',reason:null,validatedAt:t,
            activeRun:{mode:'manual',closedAt:null,quantitySettingsFingerprint:OrderSizing.fingerprint(orderSizing),maxContractsPerCycle:1,maxPriceCents:75},budget:{availableDeclaredCents:300},
            currentRound:{roundKey,contractFingerprint:binding.contractFingerprint,initialBuyBlockedReason:null,ownPosition:{state:'none'},ownOrders},priorOwnedRounds:[]};
          const c=OrderController.create({adapter:a,readExecutionBook:()=>book,now:()=>t});
          const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'WAIT',probabilityYes:side==='NO'?.15:.85,strength:9,
            inputObservation:{...observation,spotContext:spot},inputAsOf:iso(t),expiresAt:iso(t+30000),roundKey,inputFingerprint:PublicRecords.marketFingerprint(observation,spot)};
          function build(review){
            const args={forecast,observation,spot,running:true,jevRunning:true,threshold:7,privateContext:a.read(1),executionBook:book,
              collectorCommandId:4,tabId:1,entry:{state:'none',hold:false},orderSizing,preparedReview:review};
            return Proposals.build(args,t).sides[side][0];
          }
          const row=()=>observation.pairs.find(r=>r.side===selected);
          const auditQuote=ask=>'Bid '+row().bid+'¢ · Ask '+ask+'¢';
          function showSelected(){
            form.querySelector('#entry-target').textContent=fmt(selected)+' · $100.00 or above';
            form.querySelectorAll('button[data-side]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.side===selected)));
            form.querySelector('#quote').textContent=mode==='missing'?'':auditQuote(mode==='other-price'?row().ask-.1:row().ask);
          }
          form.innerHTML='<header><span id="entry-target"></span><button type="button" data-side="YES">Buy Yes</button><button type="button" data-side="NO">Buy No</button></header>'+
            '<label>Buy in <select><option selected>Contracts</option></select></label><label>Contracts <input placeholder="0"></label>'+
            '<label><span id="price-name"><span id="caption">Limit Price</span><span id="quote"></span></span><input id="limit" aria-labelledby="price-name" placeholder="1¢"></label><label>Time in force <select><option selected>Good till date</option></select></label>'+
            '<button type="button" id="review">Review order</button>';
          const limit=form.querySelector('#limit');
          if(switching){
            const caption=document.createElement('label');
            caption.id='price-name';
            caption.append(form.querySelector('#caption'),form.querySelector('#quote'));
            limit.closest('label').replaceWith(caption,limit);
          }
          if(mode==='split')limit.setAttribute('aria-labelledby','caption quote');
          if(mode==='conflicting-label'){
            limit.closest('label').insertAdjacentHTML('beforeend','<span>Bid 46.1¢ · Ask 47.2¢</span>');
          }else if(mode==='foreign-label'){
            document.body.insertAdjacentHTML('afterbegin','<section><span id="outside">Limit Price Bid 46.3¢ · Ask 47.1¢</span></section>');
            limit.setAttribute('aria-labelledby','outside');
          }else if(mode==='borrowed-label'){
            form.insertAdjacentHTML('beforeend','<label><span id="unrelated">Limit Price Bid 46.3¢ · Ask 47.1¢</span><input></label>');
            limit.setAttribute('aria-labelledby','unrelated');
          }else if(mode==='ambiguous-id'){
            form.insertAdjacentHTML('beforeend','<span id="price-name">Limit Price Bid 46.3¢ · Ask 47.1¢</span>');
          }
          if(mode==='buy-more')form.insertAdjacentHTML('beforeend','<button type="button">Buy more</button>');
          if(mode==='close')form.insertAdjacentHTML('beforeend','<button type="button">Close</button>');
          if(switching||['disabled-until-fill','disabled-always','ambiguous-review','aria-disabled-review'].includes(mode)){
            form.querySelectorAll('[data-side]').forEach(node=>{
              const control=document.createElement('div');control.setAttribute('role','button');control.tabIndex=0;
              control.setAttribute('aria-disabled','false');control.dataset.side=node.dataset.side;control.textContent=node.textContent;node.replaceWith(control);
            });
            const reviewButton=form.querySelector('#review');reviewButton.disabled=true;
            if(switching||mode==='disabled-until-fill')form.addEventListener('input',()=>{
              reviewButton.disabled=!(limit.value&&form.querySelector('input[placeholder="0"]').value);
            });
            if(mode==='ambiguous-review'){const duplicate=reviewButton.cloneNode(true);duplicate.disabled=false;reviewButton.after(duplicate);}
            if(mode==='aria-disabled-review'){reviewButton.disabled=false;reviewButton.setAttribute('aria-disabled','true');}
          }
          function onSideChange(b){
            sideClicks++;selected=b.dataset.side;showSelected();
            if(!switching||mode==='switch-ready')return;
            const quote=form.querySelector('#quote');
            quote.textContent=mode==='switch-conflict'?auditQuote(row().ask+.1):'';
            if(mode==='switch-missing')return;
            setTimeout(()=>{
              if(mode==='switch-stop')c.pause('user_pause');
              if(mode==='switch-expire')t+=5000;
              if(mode==='switch-replace')limit.replaceWith(limit.cloneNode(true));
              if(mode==='switch-page')env.collectorCommandId++;
              if(mode==='switch-edit')limit.value='39';
              if(mode==='switch-moved')quote.textContent=auditQuote(row().ask+.1);
              else showSelected();
            },100);
          }
          form.querySelectorAll('[data-side]').forEach(b=>b.onclick=()=>onSideChange(b));
          showSelected();
          form.querySelector('#review').onclick=()=>{
            reviewClicks++;const limit=Math.ceil(row().ask);
            const field=(k,v)=>'<dt>'+k+'</dt><dd>'+v+'</dd>';
            form.innerHTML='<h2>'+fmt(selected)+' · $100.00 or above</h2><h3>Review order</h3><dl>'+[
              ['Side',fmt(selected)],['Action',mode==='review-buy-more'?'Buy more':'Buy'],['Contracts',1],['Limit price',limit+'¢'],['Fees','2¢'],['Time in force','Good till date'],['Expiration','tomorrow']
            ].map(([k,v])=>field(k,v)).join('')+'</dl><button type="button" id="final">Submit order</button>';
            form.querySelector('#final').onclick=()=>{finalClicks++;form.innerHTML='<h2>'+fmt(selected)+' · $100.00 or above</h2><h3>Order submitted</h3><dl>'+
              [['Side',fmt(selected)],['Action','Buy'],['Status','Pending'],['Contracts',1],['Limit price',limit+'¢'],['Order ID','synthetic-id'],
                ['Filled contracts',0],['Remaining contracts',1],['Total fees','2¢'],['Updated at',iso(t)]].map(([k,v])=>field(k,v)).join('')+'</dl>';};
          };
          const p=build(),prepared=await c.prepare(p,1),review=prepared.review;
          if(!review)return {p:p.eligible,reason:prepared.reason,sideClicks,reviewClicks,finalClicks,quantity:form.querySelector('input')?.value,limit:limit.value};
          delete observation.pairs[0].quoteEvidence.nativeTicketQuote;
          if(mode==='expires')t+=5000;
          if(mode==='rebind')env.collectorCommandId++;
          if(mode==='offer-changed')row().ask-=.1;
          if(mode==='review-quote')form.insertAdjacentHTML('beforeend','<span>'+auditQuote(row().ask-.1)+'</span>');
          if(mode==='foreign-final'){const b=form.querySelector('#final');b.replaceWith(b.cloneNode(true));}
          const normal=build(),resumed=build(review),foreign=build({...review,proposalId:'other'});
          const safe={p:p.eligible,score:p.strength,limitCents:review.limitCents,normal:Proposals.entryDecision(normal,7,t).eligible,foreign:Proposals.entryDecision(foreign,7,t).eligible,
            manual:Proposals.entryDecision(resumed,7,t).eligible,auto:Proposals.entryDecision(resumed,9,t).eligible,reviewOnly:resumed.reviewOnlyId===review.id};
          if(mode==='prepare-again'){const retry=await c.prepare(resumed,1);return {...safe,reason:retry.reason,reviewClicks,finalClicks};}
          book={...book,revision:2,state:'blocked',reason:'own_submission_unresolved',currentRound:{...book.currentRound,ownOrders:{...ownOrders,submissionPendingQuantity:1}}};
          const permit={scope:'app-owned-entry',ledgerId:book.ledgerId,revision:2,attemptId:'attempt',submitRequestId:'request',binding:{...binding,generation:8},
            expiresAt:base+5000,issuedAt:base,reviewId:review.id,reviewFingerprint:review.fingerprint,action:'BUY',side,quantity:1,limitCents:review.limitCents,feesCents:2};
          const sent=await c.submit(review.id,1,permit,8);await c.submit(review.id,1,permit,8);
          return {...safe,sideClicks,reviewClicks,finalClicks,ack:sent.nativeOutcome?.receipt?.status??null,reason:sent.reason};
        },{mode,side});
      }finally{await page.close();}
    }
    for(const side of ['YES','NO']){
      for(const mode of ['switch-ready','switch-delayed']){
        const v=await exercise(mode,side);
        assert.deepEqual([v.p,v.sideClicks,v.reviewClicks,v.finalClicks,v.ack],[true,1,1,1,'PENDING'],mode+' '+side+' '+JSON.stringify(v));
      }
      for(const mode of ['switch-missing','switch-conflict','switch-moved','switch-stop','switch-expire','switch-replace','switch-page','switch-edit']){
        const v=await exercise(mode,side);
        assert.deepEqual([v.p,v.sideClicks,v.reviewClicks,v.finalClicks,v.quantity,v.limit],[true,1,0,0,'',mode==='switch-edit'?'39':''],mode+' '+side+' '+JSON.stringify(v));
      }
    }
    for(const mode of ['ready','split','disabled-until-fill'])for(const side of ['YES','NO']){
      const v=await exercise(mode,side);
      assert.deepEqual([v.score,v.limitCents],[10,6]);
      assert.deepEqual([v.p,v.normal,v.foreign,v.manual,v.auto,v.reviewOnly,v.reviewClicks,v.finalClicks,v.ack],[true,false,false,true,true,true,1,1,'PENDING'],mode+' '+side+' '+JSON.stringify(v));
    }
    for(const mode of ['missing','other-price','buy-more','close','conflicting-label','foreign-label','borrowed-label','ambiguous-id','disabled-always','ambiguous-review','aria-disabled-review']){
      const v=await exercise(mode);assert.deepEqual([v.reviewClicks,v.finalClicks],[0,0],mode+' '+JSON.stringify(v));
      if(mode==='other-price')assert.equal(v.reason,'native_entry_quote_unverified');
    }
    for(const mode of ['expires','rebind','offer-changed','review-quote','foreign-final','prepare-again','review-buy-more']){
      const v=await exercise(mode);assert.deepEqual([v.reviewClicks,v.finalClicks],[1,0],mode+' '+JSON.stringify(v));
    }
  }finally{await browser.close();}
});
