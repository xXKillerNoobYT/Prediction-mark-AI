(function(root){
  'use strict';
  const P=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const M=typeof module!=='undefined'?require('./market.js'):root.Market;
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
  const A=typeof module!=='undefined'?require('./auto-policy.js'):root.AutoPolicy;
  const normalized=value=>String(value||'').trim().replace(/\s+/g,' ');
  const text=node=>normalized(typeof node?.innerText==='string'?node.innerText:node?.textContent);
  const visible=node=>!!node?.getClientRects?.().length;
  const all=(node,selector)=>Array.from(node.querySelectorAll(selector)).filter(visible);
  const count=value=>/^\d+$/.test(normalized(value))?Number(value):null;
  const contractTitle=value=>normalized(value).replace(/^BTC 15 min(?: ·)? /,'BTC 15 min · ');
  function decimalText(value,shift=0){
    const [whole,fraction='']=value.split('.'),digits=whole+fraction,point=whole.length+shift;
    const left=(point>0?digits.padEnd(point,'0').slice(0,point):'0').replace(/^0+(?=\d)/,'');
    const right=(point<0?'0'.repeat(-point)+digits:digits.slice(Math.max(0,point))).replace(/0+$/,'');
    return left+(right?'.'+right:'');
  }
  function cents(value,unit=null){
    const m=/^(\$)?(\d+(?:\.\d+)?)(¢)?$/.exec(normalized(value));if(!m||m[1]&&m[3])return null;
    const explicit=m[1]?'dollars':m[3]?'cents':null,currency=explicit||unit;
    if(!['dollars','cents'].includes(currency)||explicit&&unit&&explicit!==unit)return null;
    const canonical=decimalText(m[2],currency==='dollars'?2:0),amount=Number(canonical);
    if(!Number.isFinite(amount)||amount>Number.MAX_SAFE_INTEGER)return null;
    const [coefficient,exponent='0']=String(amount).split('e');
    return decimalText(coefficient,Number(exponent))===canonical?amount:null;
  }
  function create({document,location,documentId,readPublic,readExecutionBook=()=>null,now=Date.now}) {
    let nodeId=0,writing=false,fields=null,reviewOwnership=null,summaryOrigin=null;const nodes=new WeakMap(),accountHistory=new Map();
    let guardedReview=null,pendingDone=null,pendingObservation=null;
    function cancelObservation(){
      pendingObservation?.close();pendingObservation=null;
      pendingDone?.close();pendingDone=null;
    }
    async function observeCompletion(request,check=()=>false){
      return pendingObservation?.observe(request,check)??null;
    }
    const hasInactiveBook=o=>o?.pairs?.some(row=>row.quoteEvidence?.quoteState==='inactive');
    const nativeQuote=value=>{
      const match=/^(?:Limit Price(?: \([¢$]\))?\s*)?Bid\s+(\d+(?:\.\d+)?¢|\$\d+(?:\.\d+)?)\s*·\s*Ask\s+(\d+(?:\.\d+)?¢|\$\d+(?:\.\d+)?)$/i.exec(normalized(value));
      return match?{bid:cents(match[1]),ask:cents(match[2])}:null;
    };
    const awaitingQuote=Symbol('awaiting native price label');
    // Edge can include the adjacent info button's name in the price input's
    // accessible name. Accept it only on a split ticket with the exact same
    // visible cents quote and one independently visible, non-submit button.
    function splitPriceDetail(input){
      const name=normalized(input.getAttribute('aria-label'));
      const suffix='bid and ask limit price detail';
      if(input.tagName!=='INPUT'||input.hasAttribute('aria-label')&&!name.endsWith(' '+suffix)||input.hasAttribute('aria-labelledby')
        ||input.labels?.length!==1)return null;
      const caption=input.labels[0],buttons=caption.querySelectorAll('button'),button=buttons[0];
      if(buttons.length!==1||caption.querySelectorAll('input,select,textarea').length!==1)return null;
      const quote=name?name.slice(0,-suffix.length-1):text(caption);
      if(!splitHeading()||caption.control!==input||!caption.contains(input)
        ||input.id&&document.querySelectorAll('#'+CSS.escape(input.id)).length!==1
        ||button.type!=='button'||!shown(button)||!enabledControl(button)
        ||button.getAttribute('aria-label')!==suffix||button.hasAttribute('aria-labelledby')||text(button)
        ||button.matches('[role]:not([role="button"]),[aria-pressed],[aria-selected]')
        ||!/^Limit Price Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/.test(quote)
        ||text(caption)!==quote||!splitCaptionShown(caption,input,button))return null;
      return {quote,button};
    }
    function entryTicketQuote(input,scope=fields?.scope){
      if(!input||!scope?.contains(input))return null;
      if(fields?.scope===scope&&fields.price===input&&fields.direction?.adjacent){
        const o=readPublic().observation,entry=o&&splitDirection(scope,o)?.adjacent;
        return entry?.price===input?entry.quote:null;
      }
      const ids=normalized(input.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
      const refs=ids.map(key=>document.getElementById(key)),labels=Array.from(input.labels||[]);
      if(new Set(ids).size!==ids.length||ids.some(key=>document.querySelectorAll('#'+CSS.escape(key)).length!==1)
        ||[...refs,...labels].some(node=>!node||!visible(node)||!scope.contains(node)
          ||node.closest('label')?.control&&node.closest('label').control!==input))return null;
      if(all(scope,'input').some(other=>other!==input&&normalized(other.getAttribute('aria-labelledby')).split(' ').some(key=>ids.includes(key))))return null;
      const hasQuote=value=>/\b(?:Bid|Ask)\b/i.test(value);
      const labelQuotes=labels.map(text).filter(hasQuote);
      if(labelQuotes.length>1)return null;
      const names=[...labelQuotes,refs.map(text).join(' ')].filter(hasQuote).map(nativeQuote);
      const aria=splitPriceDetail(input)?.quote||input.getAttribute('aria-label');
      if(!names.length){
        const captions=[...labels.map(text),refs.map(text).join(' '),aria].filter(Boolean);
        return captions.length&&captions.every(name=>/^Limit Price(?: \([¢$]\))?$/i.test(name))?awaitingQuote:null;
      }
      if(aria&&hasQuote(aria))names.push(nativeQuote(aria));
      const quote=names[0];
      return quote&&names.every(other=>other&&other.bid===quote.bid&&other.ask===quote.ask)?quote:null;
    }
    function reviewQuoteMatches(scope,proof){
      const marked=all(scope,'*').filter(node=>/\b(?:Bid|Ask)\b/i.test(text(node)));
      if(!marked.length)return true;
      const complete=marked.filter(node=>nativeQuote(text(node)));
      const leaves=complete.filter(node=>!complete.some(other=>other!==node&&node.contains(other)));
      const q=leaves.length===1?nativeQuote(text(leaves[0])):null;
      return q?.bid===proof.bid&&q?.ask===proof.ask&&marked.every(node=>node===leaves[0]||node.contains(leaves[0])||leaves[0].contains(node));
    }
    function firstBuyTicket(scope){
      return scope&&!all(scope,'button,[role="button"],[role="tab"]').some(node=>/^(?:Buy more|Close|Sell)(?:\b|$)/i.test(text(node)));
    }
    function entryQuoteMatches(proposal,snapshot,proof,q=entryTicketQuote(fields?.price)){
      return snapshot.ticket?.verified&&snapshot.ticket.stage==='ENTRY'&&snapshot.binding?.side===proposal.side&&snapshot.binding.mode==='BUY'
        &&snapshot.binding.contractFingerprint===proof.contractFingerprint&&firstBuyTicket(fields?.scope)
        &&q?.bid===proof.bid&&q?.ask===proof.ask&&A.matchesEntryQuoteProof(readPublic().observation,proof,now());
    }
    const id=node=>{if(!nodes.has(node))nodes.set(node,++nodeId);return nodes.get(node);};
    function fieldName(value){
      const name=normalized(value);
      const quoted=/^(Limit Price(?: \([¢$]\))?)\s*Bid\s+(?:\d+(?:\.\d+)?¢|\$\d+(?:\.\d+)?|—)\s*·\s*Ask\s+(?:\d+(?:\.\d+)?¢|\$\d+(?:\.\d+)?|—)$/i.exec(name);
      return quoted?quoted[1]:name;
    }
    function label(input){
      const aria=input.getAttribute('aria-label');if(aria)return fieldName(splitPriceDetail(input)?.quote||aria);
      const ids=normalized(input.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
      if(ids.length){const names=ids.map(value=>document.getElementById(value));if(names.every(Boolean))return fieldName(names.map(text).join(' '));}
      const labels=Array.from(input.labels||[]);
      if(!labels.length&&input.id)labels.push(...Array.from(document.querySelectorAll('label')).filter(node=>node.htmlFor===input.id));
      return fieldName(labels.map(node=>{
        const copy=node.cloneNode(true);for(const control of copy.querySelectorAll('input, select, textarea, button, [role="combobox"]'))control.remove();
        return copy.textContent;
      }).join(' '));
    }
    const enabledControl=node=>!!node&&!node.matches(':disabled')&&!node.closest('[disabled],[inert],[aria-disabled="true"]');
    function field(scope,pattern){
      const found=all(scope,'input').filter(input=>pattern.test(label(input)));
      const input=found.length===1?found[0]:null;
      if(!enabledControl(input)||input.readOnly||input.getAttribute('aria-readonly')==='true')return null;
      if(/^Contracts\b/i.test(label(input))){
        const refs=normalized(input.getAttribute('aria-labelledby')).split(' ').filter(Boolean).map(id=>document.getElementById(id));
        const money=/\b(?:Dollars?|Amount|USD)\b|\$/i;
        if(money.test(input.placeholder)||money.test(input.value)||[...(input.labels||[]),...refs].some(node=>!node||money.test(text(node))))return null;
      }
      return input;
    }
    function selectorControl(scope,name){
      const matches=all(scope,'select,[role="combobox"]').filter(input=>label(input).toLowerCase()===name.toLowerCase());
      return matches.length===1&&enabledControl(matches[0])?matches[0]:null;
    }
    function selected(scope,name){
      const control=selectorControl(scope,name);
      if(!control)return null;
      if(control.tagName==='SELECT')return control.selectedOptions.length===1&&enabledControl(control.selectedOptions[0])?text(control.selectedOptions[0]):null;
      const shown=text(control),aria=normalized(control.getAttribute('aria-valuetext'));
      return aria&&shown&&aria!==shown?null:aria||shown;
    }
    function ticketHeadings(scope){
      const found=all(scope,'*').map(node=>({node,match:/^(Yes|No) · \$([\d,.]+|TBD) (or above|or below)$/.exec(text(node))})).filter(item=>item.match);
      return found.filter(item=>!found.some(other=>other!==item&&item.node.contains(other.node))).map(item=>item.match);
    }
    function ticketLabel(scope){
      const headings=ticketHeadings(scope);
      return headings.length===1?headings[0]:null;
    }
    function ticketIdentity(scope,o,match=ticketLabel(scope)){
      if(!match||match[2]==='TBD')return null;
      return M.normalizeThreshold(match[2])===o.terms.threshold&&o.pairs?.some(pair=>pair.side===match[1].toUpperCase()&&pair.condition===match[3])?match:null;
    }
    function buyOnlyPresentation(scope){
      const buttons=all(scope,'button, [role="button"]');
      if(buttons.some(node=>/^(?:Close|Sell)(?:\b|$)|^Buy more$/i.test(text(node))))return false;
      const enabled=buttons.filter(enabledControl);
      return ['Buy Yes','Buy No'].every(name=>enabled.filter(node=>text(node)===name).length===1)
        &&selected(scope,'Buy in')==='Contracts'&&!!reviewButton(scope,false);
    }
    function section(name){
      const candidates=all(document,'h2, h3, [role="heading"], div, p, span').filter(node=>node.matches('h2, h3, [role="heading"]')
        ||/^(Your positions|Your orders|Select a contract|History|About|Timeline|Trading prohibitions)$/.test(text(node)));
      const headings=candidates.filter(node=>!(name==='History'&&node.closest('button, [role="button"]'))
        &&!candidates.some(other=>other!==node&&node.contains(other)&&text(other)===text(node)));
      const found=headings.filter(node=>text(node)===name);
      if(found.length!==1)return null;
      const heading=found[0],semantic=heading.closest('section, [role="region"]');
      if(semantic&&all(semantic,'h2, h3, [role="heading"]').length===1)return semantic;
      const end=headings.find(node=>node!==heading&&(heading.compareDocumentPosition(node)&4));
      const contains=node=>!!node&&node!==heading&&!node.contains(heading)&&(!end||!node.contains(end))
        &&!!(heading.compareDocumentPosition(node)&4)&&(!end||!!(node.compareDocumentPosition(end)&4));
      const elements=Array.from(document.querySelectorAll('*')).filter(contains);
      const roots=elements.filter(node=>!contains(node.parentElement));
      return {boundedRange:true,contains,querySelectorAll:selector=>Array.from(document.querySelectorAll(selector)).filter(contains),
        innerText:[name,...roots.map(text)].join(' ')};
    }
    function value(row,names){
      const values=all(row,'dt').filter(node=>names.includes(text(node))).map(node=>text(node.nextElementSibling));
      return values.length===1?values[0]:null;
    }
    function rows(scope,url){
      const candidates=all(scope,'li, article, [role="row"], a[href]').filter(row=>[...(row.tagName==='A'?[row]:[]),...all(row,'a[href]')].some(a=>{
        try{const u=new URL(a.href,location.origin);return u.origin+u.pathname===url;}catch{return false;}
      }));
      const structured=candidates.filter(row=>row.tagName!=='A');
      return [...structured.filter(row=>!structured.some(other=>other!==row&&row.contains(other))),
        ...candidates.filter(row=>row.tagName==='A'&&!structured.some(parent=>parent.contains(row)))];
    }
    function targetMatches(row,scope,o){
      for(let container=row;container&&scope.contains(container);container=container.parentElement){
        const links=[...(container.tagName==='A'?[container]:[]),...all(container,'a[href]')];
        if(links.some(link=>{
          try{const u=new URL(link.href,location.origin);return u.origin===location.origin&&/^\/events\/[^/]+$/.test(u.pathname)&&u.origin+u.pathname!==o.sourceUrl;}catch{return true;}
        }))return false;
        const evidence=[container,...all(container,'*')].filter(visible).map(node=>/^(?:(?:Yes|No) · )?\$([\d,.]+) (or above|or below)$/.exec(text(node))).filter(Boolean);
        if(evidence.length){
          const targets=new Set(evidence.map(match=>JSON.stringify([M.normalizeThreshold(match[1]),match[2]])));
          const conditions=[...new Set((o.pairs||[]).map(pair=>pair.condition))];
          const condition=conditions.length===1?conditions[0]:null;
          return !!condition&&targets.size===1&&targets.has(JSON.stringify([o.terms.threshold,condition]));
        }
        if(container===scope)break;
      }
      if(scope.boundedRange){
        const targets=new Set(all(scope,'*').map(node=>/^\$([\d,.]+) (or above|or below)$/.exec(text(node))).filter(Boolean)
          .map(match=>JSON.stringify([M.normalizeThreshold(match[1]),match[2]])));
        const conditions=[...new Set((o.pairs||[]).map(pair=>pair.condition))];
        return targets.size===1&&conditions.length===1&&targets.has(JSON.stringify([o.terms.threshold,conditions[0]]));
      }
      return false;
    }
    const compactPosition=node=>/^(\d+) (Yes|No) · (BTC 15 min(?: ·)? .+?) @ (\d+(?:\.\d+)?)¢$/.exec(text(node));
    function positionRows(scope,url){
      const candidates=[...new Set([...rows(scope,url),...all(scope,'a, div, p, span').filter(compactPosition)])]
        .filter(row=>compactPosition(row)||value(row,['Market','Contract']));
      return candidates.filter(row=>!candidates.some(other=>other!==row&&row.contains(other)));
    }
    function privateState(o,ticket) {
      let position={state:'unknown'},orders={state:'unknown'};
      const positions=section('Your positions');
      if(positions){
        const matches=positionRows(positions,o.sourceUrl);
        if(matches.length===0&&/^Your positions No positions(?: in this market)?\.?$/i.test(text(positions)))position={state:'none'};
        if(matches.length===1){
          const row=matches[0],compact=compactPosition(row);
          const thresholdMatches=targetMatches(row,positions,o);
          const validCompact=compact&&contractTitle(compact[3])===o.title&&thresholdMatches;
          const structuredTitle=value(row,['Market','Contract']);
          const identityMatched=thresholdMatches&&(validCompact||contractTitle(structuredTitle)===o.title);
          const side=value(row,['Side'])||(validCompact?compact[2]:null),quantity=count(value(row,['Contracts','Quantity']))??(validCompact?Number(compact[1]):null);
          const available=count(value(row,['Available contracts','Available to close']));
          const average=cents(value(row,['Average price','Average entry']))??(validCompact?Number(compact[4]):null);
          if(identityMatched&&['YES','NO'].includes(side?.toUpperCase())&&Number.isSafeInteger(quantity)&&quantity>0)
            position={state:'held',side:side.toUpperCase(),quantity,availableCloseQuantity:available,averageEntryCents:average,
              entryFeesCents:cents(value(row,['Entry fees','Opening fees'])),observedAt:new Date(now()).toISOString()};
        }
      }
      const orderSection=section('Your orders');
      if(orderSection){
        const zero={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0,items:[]};
        const matches=rows(orderSection,o.sourceUrl);
        if(matches.length===0&&/^Your orders No orders(?: in this market)?\.?$/i.test(text(orderSection)))orders=zero;
        if(matches.length>0&&!all(orderSection,'button, a').some(node=>/^(Load more|Next)$/i.test(text(node)))){
          let valid=true;const result={...zero,items:[]},orderIds=new Set();
          for(const row of matches){
            if(!targetMatches(row,orderSection,o)||contractTitle(value(row,['Market','Contract']))!==o.title){valid=false;break;}
            const action=value(row,['Action']),status=normalized(value(row,['Status'])).toLowerCase(),quantity=count(value(row,['Contracts','Quantity']));
            const states={'submitting':'SUBMITTING','pending':'PENDING','open':'PENDING','placed':'PENDING','partially filled':'PARTIALLY_FILLED',
              'filled':'FILLED','cancelled':'CANCELED','canceled':'CANCELED','rejected':'REJECTED','expired':'EXPIRED','settled':'SETTLED'};
            if(!['Buy','Close','Sell'].includes(action)||!states[status]||!Number.isSafeInteger(quantity)||quantity<1){valid=false;break;}
            const explicitFilled=count(value(row,['Filled contracts','Filled quantity']));
            const filledQuantity=status==='filled'||status==='settled'?quantity:explicitFilled??(status==='partially filled'?null:0);
            if(!Number.isSafeInteger(filledQuantity)||filledQuantity<0||filledQuantity>quantity){valid=false;break;}
            const pending=['submitting','pending','open','placed','partially filled'].includes(status),remainingQuantity=pending?quantity-filledQuantity:0;
            const orderId=value(row,['Order ID','Order number']);
            if(orderId&&(orderId.length>120||! /^[A-Za-z0-9_-]+$/.test(orderId)||orderIds.has(orderId))){valid=false;break;}
            if(orderId)orderIds.add(orderId);
            if(status==='submitting')result.submissionPendingQuantity+=remainingQuantity;
            else result['pending'+(action==='Buy'?'EntryQuantity':'CloseQuantity')]+=remainingQuantity;
            result['filled'+(action==='Buy'?'EntryQuantity':'CloseQuantity')]+=filledQuantity;
            const side=normalized(value(row,['Side'])).toUpperCase();
            result.items.push({id:orderId||null,action:action==='Buy'?'BUY':'CLOSE',status:states[status],quantity,filledQuantity,remainingQuantity,
              side:['YES','NO'].includes(side)?side:null,limitCents:cents(value(row,['Limit price','Limit Price'])),roundKey:o.roundKey});
          }
          if(valid)orders=result;
        }
      }
      if(position.state==='held'&&position.availableCloseQuantity===null&&Number.isInteger(ticket?.available))position={...position,availableCloseQuantity:ticket.available};
      return {position,orders};
    }
    let observedEntryMarket=null;
    // A private order row on this event can rule out another initial buy. A
    // summary has no correlated order ID and must never be treated as a fill.
    function eventEntrySeen(o,time){
      const scope=section('History');
      if(!scope||!o.pairs?.length)return false;
      return all(scope,'button, [role="button"]').some(row=>{
        if(row.closest('form, a, [aria-hidden="true"]')||row.querySelector('a, button, [role="button"]')
          ||row.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true})===false)return false;
        const header=/^\$([\d,.]+) (or above|or below) Limit Buy (Yes|No) · (.+)$/i.exec(text(row));
        if(!header||M.normalizeThreshold(header[1])!==o.terms.threshold
          ||!o.pairs.every(pair=>pair.condition===header[2].toLowerCase()))return false;
        const summary=/^(?:(\d{1,3})(s|m) )?(Placed|Pending|Filled|-\$\d+\.\d{2})(?: ([1-9]\d{0,6}) (contracts?) @\s?(\d{1,2}(?:\.\d{1,2})?)¢)?$/.exec(header[4]);
        if(!summary)return false;
        const [,age,unit,status,quantity,label,price]=summary;
        if(age&&Number(age)*(unit==='s'?1000:60000)>time-Date.parse(o.window.start))return false;
        if(quantity&&(!(Number(price)>0)||label!==(quantity==='1'?'contract':'contracts')))return false;
        return !status.startsWith('-')||!!age&&!!quantity&&cents(status.slice(1))>=Number(price)*Number(quantity);
      });
    }
    function entryFields(scope,identity,direction=null){
      const quantity=field(scope,/^Contracts(?: \d+ available)?$/i),price=field(scope,/^Limit [Pp]rice(?: \([¢$]\))?$/);
      if(!quantity||!price)return null;
      if(!identity&&!direction)return {reason:'ticket_contract_identity'};
      const modes=all(scope,'[role="tab"][aria-selected="true"], button[aria-pressed="true"], [role="button"][aria-pressed="true"]').map(node=>enabledControl(node)?text(node):null);
      const side=direction?.side||identity[1].toUpperCase();
      const mode=direction?'BUY':modes.length===1&&modes[0]==='Close'?'CLOSE':modes.length===1&&['Buy '+(side==='YES'?'Yes':'No'),'Buy more'].includes(modes[0])?'BUY'
        :modes.length===0&&buyOnlyPresentation(scope)?'BUY':null;
      const priceText=normalized(price.value),adornment=text(price.closest('label')||price.parentElement);
      const placeholder=normalized(price.getAttribute('placeholder'));
      const unitEvidence=new Set([
        ...(label(price).includes('¢')||[priceText,placeholder].some(value=>/^\d+(?:\.\d+)?¢$/.test(value))||/^Limit [Pp]rice\s*¢$/.test(adornment)?['cents']:[]),
        ...(label(price).includes('$')||[priceText,placeholder].some(value=>/^\$\d+(?:\.\d+)?$/.test(value))||/^Limit [Pp]rice\s*\$$/.test(adornment)?['dollars']:[]),
      ]);
      const unit=unitEvidence.size===1?[...unitEvidence][0]:null;
      const units=all(scope,'select,[role="combobox"]').map(label).filter(name=>/^(?:Buy|Sell|Close) in$/i.test(name));
      const countMode=units.length===0?mode==='CLOSE':units.length===1&&selected(scope,units[0])==='Contracts'
        &&(mode==='CLOSE'||/^Buy in$/i.test(units[0]));
      const tif=selected(scope,'Time in force');
      const stage=all(scope,'h2, h3, [role="heading"]').some(node=>/^(Review order|Order submitted|Confirm order)$/i.test(text(node)))?'REVIEW':'ENTRY';
      const reason=!mode?'selected_side_or_action':!unit?'limit_price_unit':!countMode?'buy_in_contracts':tif!=='Good till date'?'time_in_force':null;
      const availableMatch=/\b(\d+) available\b/.exec(text(quantity.closest('label')||quantity.parentElement));
      return {scope,quantity,price,side,mode,unit,stage,reason,direction,available:availableMatch?Number(availableMatch[1]):null};
    }
    function splitBook(o,spot,time,{passive=false,retained=null}={}){
      // Public snapshots may fall back to an embedded spot. Entry also needs
      // the live storage read for the same acquisition.
      if((!spot&&!passive)||!o.exchangeContractId||o.conflicts?.length!==0||o.pairs?.length!==2||!M.publicEventUrl(location.href)
        ||location.hash||!['','?source=expired_settled_banner','?source=prediction_hub_card'].includes(location.search))return false;
      let clean;
      try{clean=P.sanitizeObservation(o);}catch{return false;}
      if(!clean.terms||clean.title!==o.title||clean.pairs.length!==2||clean.exchangeContractId!==o.exchangeContractId
        ||clean.roundKey!==o.roundKey||P.contractFingerprint(clean)!==P.contractFingerprint(o)
        ||(!passive&&!P.snapshot(clean,spot,false,'unknown',time).liveUsable))return false;
      const key=location.pathname.slice(8),eventId=clean.pairs[0].quoteEvidence?.eventId;
      if(!eventId||o.eventId!==key||key!==eventId&&key!==closingSlug(clean.window))return false;
      const fresh=value=>time>=Date.parse(value)&&time-Date.parse(value)<5000;
      const state=clean.pairs[0].quoteEvidence?.quoteState;
      if(!['active','inactive'].includes(state)||passive&&state!=='inactive')return false;
      if(state==='inactive'&&!passive
        &&!clean.pairs.some(row=>A.initialBuyQuoteProof(clean,row.side,time))
        &&!A.matchesEntryQuoteProof(clean,retained,time))return false;
      return clean.pairs.every(({condition,bid,ask,quoteEvidence:q})=>condition==='or above'&&Number.isFinite(bid)&&Number.isFinite(ask)
        &&(state==='active'||bid>=0&&bid<=ask&&ask>0&&ask<=100)
        &&q?.kind==='companion-public-book'&&q.eventId===eventId&&q.instrumentId===o.exchangeContractId
        &&q.quoteState===state&&q.eventState==='ARSENAL_EVENT_STATE_ACTIVE'&&q.contractTradability==='EVENT_CONTRACT_TRADABILITY_TRADABLE'
        &&[q.sourceUpdatedAt,q.identityVerifiedAt,q.metadataReceivedAt,q.validatedAt,
          ...(state==='inactive'?[q.receivedAt]:[])].every(fresh));
    }
    const shown=node=>visible(node)&&!node.closest('[hidden],[inert],[aria-hidden="true"]')
      &&(!node.checkVisibility||node.checkVisibility({visibilityProperty:true,opacityProperty:true}));
    // Mirror the public scanner's split heading only when there is no h1.
    // A hidden, duplicate or conflicting primary heading is never a fallback.
    function marketHeading(){
      const titles=document.querySelectorAll('h1');
      if(titles.length)return titles.length===1&&visible(titles[0])?titles[0]:null;
      const matches=Array.from(document.querySelectorAll('h2,h3,[role="heading"]'))
        .filter(node=>text(node)==='BTC 15 min');
      const node=matches[0];
      if(matches.length!==1||!shown(node)||!node.closest('main')||node.closest('form,button,a,[role="dialog"]')
        ||node.matches('[role]:not([role="heading"]),[aria-labelledby]')
        ||node.hasAttribute('aria-label')&&normalized(node.getAttribute('aria-label'))!==text(node)
        ||node.hasAttribute('aria-level')&&!['1','2','3'].includes(node.getAttribute('aria-level')))return null;
      return node;
    }
    const splitHeading=()=>text(marketHeading())==='BTC 15 min';
    // innerText alone still includes transparent text. Inspect each caption
    // separately from its embedded control, whose value is checked below.
    function splitCaptionShown(node,control=null,detail=null){
      return shown(node)&&Array.from(node.querySelectorAll('*')).every(child=>control?.contains(child)||child===detail
        ||!child.matches('[aria-label],[aria-labelledby]')&&(!normalized(child.textContent)||shown(child)));
    }
    function splitNameMatches(form,node,expected,adjacentDetail=null){
      const agrees=name=>fieldName(name).toLowerCase()===expected.toLowerCase();
      const detail=splitPriceDetail(node);
      if(node.hasAttribute('aria-label')&&!agrees(detail?.quote||node.getAttribute('aria-label')))return false;
      if(node.hasAttribute('aria-labelledby')){
        const ids=normalized(node.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
        if(!ids.length||new Set(ids).size!==ids.length)return false;
        const refs=ids.map(id=>document.getElementById(id));
        if(refs.some((ref,i)=>!ref||!form.contains(ref)||!splitCaptionShown(ref,null,adjacentDetail)||ref.hasAttribute('aria-labelledby')
          ||ref.hasAttribute('aria-label')||document.querySelectorAll('#'+CSS.escape(ids[i])).length!==1)
          ||!agrees(refs.map(text).join(' ')))return false;
      }
      for(const caption of node.labels||[]){
        if(!form.contains(caption)||caption.control!==node||!splitCaptionShown(caption,node,detail?.button)
          ||caption.matches('[aria-label],[aria-labelledby]'))return false;
        const copy=caption.cloneNode(true);
        for(const control of copy.querySelectorAll('input,select,textarea,button,[role="combobox"]'))control.remove();
        if(!agrees(copy.textContent))return false;
      }
      return true;
    }
    function splitTextMatches(form,node,expected){
      return splitCaptionShown(node)&&text(node)===expected&&splitNameMatches(form,node,expected);
    }
    // Native controls can name a different form even inside this ticket.
    // A non-native combobox only has its containing form as evidence.
    function splitOwned(form,node){
      return !!node&&node.closest('form')===form&&('form' in node?node.form===form:!node.hasAttribute('form'));
    }
    function splitSelection(form,control,expected){
      if(!splitOwned(form,control)||!shown(control)||!splitNameMatches(form,control,label(control))
        ||control.hasAttribute('aria-valuetext')&&normalized(control.getAttribute('aria-valuetext'))!==expected)return false;
      if(control.tagName!=='SELECT')return splitCaptionShown(control)&&text(control)===expected;
      const option=control.selectedOptions[0];
      return !!option&&!option.closest('[hidden],[aria-hidden="true"]')&&text(option)===expected
        &&normalized(option.label)===expected&&splitNameMatches(form,option,expected);
    }
    const targetMarket=o=>M.settlementFamily({...o,eventUrl:o.sourceUrl})==='closing_brti_at_least_target';
    const splitButton=(node,form)=>node?.tagName==='BUTTON'&&node.type==='button'&&node.form===form;
    const directionName=side=>side==='YES'?'Up':side==='NO'?'Down':null;
    // A collapsed combobox and its own off-form listbox may share one label.
    // Never use a hidden option as the selected value or as an action target.
    function adjacentLabelOwners(control,key){
      const refs=Array.from(document.querySelectorAll('[aria-labelledby~='+CSS.escape(key)+']'));
      if(refs.length===1)return refs[0]===control&&!control.hasAttribute('aria-controls');
      const id=control.getAttribute('aria-controls');
      if(refs.length!==2||!control.matches('button[role="combobox"][aria-expanded="false"][aria-haspopup="listbox"]')
        ||!control.id||document.querySelectorAll('#'+CSS.escape(control.id)).length!==1
        ||!id||/\s/.test(id)||document.querySelectorAll('#'+CSS.escape(id)).length!==1
        ||document.querySelectorAll('[aria-controls~='+CSS.escape(id)+']').length!==1)return false;
      const list=document.getElementById(id);
      if(!refs.includes(list)||list.getAttribute('aria-labelledby')!==key||list.closest('form')
        ||!list.matches('ul[role="listbox"][tabindex="-1"]')||list.matches('[aria-label],[aria-multiselectable="true"]')
        ||visible(list)||Array.from(list.querySelectorAll('*')).some(visible)
        ||list.querySelector('a,button,input,select,textarea,[contenteditable],[role="button"],[role="combobox"],[role="listbox"]'))return false;
      const options=Array.from(list.querySelectorAll('[role="option"]'));
      const selected=options.filter(option=>option.getAttribute('aria-selected')==='true');
      return options.length===2&&!options.some(option=>option.querySelector('[role="option"]'))
        &&(selected.length===0||selected.length===1&&text(selected[0])===text(control));
    }
    // This presentation has no selected tab. The exact payout caption names
    // the side. Each field instead references its adjacent label by ID.
    function adjacentEntry(form,directions,review,payout){
      if(!form.matches('form')||form.childElementCount!==1||form.firstElementChild.tagName!=='DIV'
        ||form.matches('[action],[method],[target],[novalidate],[onsubmit]')
        ||form.querySelector('a,textarea,select,[role="link"],[role="button"],[role="tab"],[role="radio"],[aria-checked],[aria-selected],[aria-pressed],[data-state],[data-selected]')
        ||form.querySelectorAll('button').length!==6||form.querySelectorAll('label').length!==4
        ||form.elements.length!==8||Array.from(form.elements).some(n=>!form.contains(n))
        ||/\b(?:submit|confirm|place order|buy now|execute|cancel)\b/i.test(form.textContent)
        ||directions.some(b=>b.matches('[role],[aria-label],[aria-labelledby],[title]'))
        ||payout?.tagName!=='SPAN'||payout.parentElement.tagName!=='DIV'
        ||!review.matches('button[type="submit"]')||review.form!==form||!enabledControl(review)
        ||review.matches('[role],[aria-label],[aria-labelledby],[aria-description],[aria-describedby],[title],[name],[value],[form],[formaction],[formmethod],[formtarget],[formenctype],[formnovalidate]')
        ||normalized(review.textContent)!=='Review order')return null;
      const controls=Array.from(form.querySelectorAll('input,[role="combobox"]'));
      const rows=new Set(),fields=new Map();
      let detail,quote;
      for(const control of controls){
        const key=control.getAttribute('aria-labelledby');
        if(!key||/\s/.test(key)||document.querySelectorAll('#'+CSS.escape(key)).length!==1
          ||!adjacentLabelOwners(control,key)
          ||!splitOwned(form,control)||!enabledControl(control)||!shown(control)
          ||control.matches('[aria-label],[form],[title]')||control.labels?.length)return null;
        const caption=document.getElementById(key),row=caption?.parentElement;
        if(caption?.tagName!=='LABEL'||caption.hasAttribute('for')||row.tagName!=='DIV'
          ||row.childElementCount!==2||row.firstElementChild!==caption||row.lastElementChild.tagName!=='DIV'
          ||!row.lastElementChild.contains(control)||rows.has(row))return null;
        rows.add(row);
        const name=fieldName(text(caption));
        if(fields.has(name))return null;
        fields.set(name,control);
        if(control.tagName==='BUTTON'){
          if(!splitButton(control,form)||control.getAttribute('aria-expanded')!=='false'
            ||!['Buy In','Time in force'].includes(name)||caption.control)return null;
        }else{
          if(!control.matches('input[type="text"][inputmode="numeric"]')||control.matches('[name],[id],[role]')
            ||control.readOnly||control.getAttribute('aria-readonly')==='true')return null;
          if(name==='Contracts'){
            if(!/^\d+$/.test(control.placeholder)||caption.control)return null;
          }else if(name==='Limit Price'){
            detail=caption.querySelector('button');
            if(!/^\d+¢$/.test(control.placeholder)||!splitButton(detail,form)||!enabledControl(detail)||!shown(detail)
              ||caption.control&&caption.control!==detail||detail.getAttribute('aria-label')!=='bid and ask limit price detail'
              ||detail.matches('[aria-labelledby],[role],[title]')||text(detail)
              ||!/^Limit Price Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/.test(text(caption)))return null;
            quote=nativeQuote(text(caption));
          }else return null;
        }
      }
      if(fields.size!==4||!detail||!quote||new Set([...rows].map(r=>r.parentElement)).size!==1)return null;
      return {review,detail,quote,quantity:fields.get('Contracts'),price:fields.get('Limit Price')};
    }
    function splitDirection(form,o){
      if(!targetMarket(o)||!splitHeading()||o.title==='BTC 15 min'
        ||ticketHeadings(form).length||!enabledControl(form))return null;
      const buttons=Array.from(form.querySelectorAll('button,[role="button"],[role="tab"]'));
      const directions=buttons.filter(n=>/^(Up|Down)\b/i.test(text(n)));
      const reviews=buttons.filter(n=>text(n)==='Review order');
      if(directions.length!==2||reviews.length!==1||reviews[0].tagName!=='BUTTON'||!splitTextMatches(form,reviews[0],'Review order')
        ||buttons.some(n=>!directions.includes(n)&&(n.matches('[aria-pressed="true"],[aria-selected="true"]')
          ||n!==reviews[0]&&!n.matches('[role="combobox"]')&&n.getAttribute('aria-label')!=='bid and ask limit price detail'))
        ||form.querySelectorAll('input').length!==2||form.querySelectorAll('select,[role="combobox"]').length!==2)return null;
      if((text(form).match(/\bTarget price\b/gi)||[]).length!==1||(text(form).match(/\bPayout if\b/gi)||[]).length!==1
        ||/\b(?:Yes|No|Sell|Close|Buy more)\b/i.test(text(form)))return null;
      const labels=Array.from(form.querySelectorAll('*')).filter(n=>/^(Target price: \$[\d,.]+|Payout if (Up|Down) is correct)$/i.test(text(n)));
      const leaves=labels.filter(n=>!labels.some(other=>other!==n&&n.contains(other)));
      const targets=leaves.filter(n=>/^Target price:/i.test(text(n)));
      const target=/^Target price: \$([\d,.]+)$/.exec(text(targets[0]));
      if(leaves.length!==2||targets.length!==1||!target||M.normalizeThreshold(target[1])!==o.terms.threshold
        ||!splitTextMatches(form,targets[0],target[0]))return null;
      const controls={};
      let selected=null;
      for(const button of directions){
        const label=/^(Up|Down) · (\d+(?:\.\d+)?¢)$/.exec(text(button));
        if(!label||!splitButton(button,form)||button.matches('[role]:not([role="tab"],[role="button"])')||!enabledControl(button)
          ||!splitTextMatches(form,button,label[0]))return null;
        const side=label[1]==='Up'?'YES':'NO';
        if(controls[side]||cents(label[2])!==o.pairs.find(row=>row.side===side)?.ask)return null;
        controls[side]=button;
        const states=['aria-pressed','aria-selected'].filter(key=>button.hasAttribute(key)).map(key=>button.getAttribute(key));
        if(states.some(s=>s!=='true'&&s!=='false')||new Set(states).size>1)return null;
        if(states[0]==='true'){
          if(selected)return null;
          selected=side;
        }
      }
      const payout=leaves.find(n=>n!==targets[0]);
      const adjacent=!selected&&adjacentEntry(form,directions,reviews[0],payout);
      if(adjacent)selected=text(payout)==='Payout if Up is correct'?'YES':text(payout)==='Payout if Down is correct'?'NO':null;
      if(!selected||o.selectedSide&&o.selectedSide!==selected
        ||!splitTextMatches(form,payout,'Payout if '+directionName(selected)+' is correct'))return null;
      return {side:selected,controls,adjacent};
    }
    function splitTicketProblem(o,witness=null){
      const forms=all(document,'form, section[aria-label="Order ticket"], [role="dialog"]'),form=forms[0];
      if(forms.length!==1||form.tagName!=='FORM'||!shown(form))return 'split_form';
      const identity=ticketIdentity(form,o);
      const actions=all(form,'button,[role="button"],[role="tab"]');
      let direction=null;
      if(actions.some(n=>/^(?:Up|Down)\b/i.test(text(n)))){
        if(identity||actions.some(n=>/^(?:Buy (?:Yes|No)|Close)$/i.test(text(n))))return 'split_action';
        direction=splitDirection(form,o);
        if(!direction)return 'split_direction_only';
      }else{
        if(!identity)return 'split_target';
        const targets=all(form,'*').filter(node=>text(node)===identity[0]);
        if(!targets.length||!targets.every(node=>splitTextMatches(form,node,identity[0])))return 'split_target';
      }
      const review=reviewButton(form,false),adjacent=direction?.adjacent;
      if(!review||(!splitButton(review,form)&&adjacent?.review!==review)||!splitTextMatches(form,review,'Review order'))return 'split_action';
      if(witness){
        const pair=o.pairs.find(row=>row.side===direction?.side);
        const {bid,ask}=adjacent?.quote||{};
        if(!adjacent||!pair||bid!==pair.bid||ask!==pair.ask
          ||!splitSelection(form,selectorControl(form,'Buy in'),'Contracts')
          ||!splitSelection(form,selectorControl(form,'Time in force'),'Good till date')
          ||!splitNameMatches(form,adjacent.quantity,'Contracts')
          ||!splitNameMatches(form,adjacent.price,'Limit Price',adjacent.detail))return 'split_quote';
        witness.quote={side:pair.side,bid,ask};
        return null;
      }
      const entry=entryFields(form,identity,direction);
      if(!entry||entry.stage!=='ENTRY'||!shown(entry.quantity)||!shown(entry.price)
        ||adjacent&&(entry.quantity!==adjacent.quantity||entry.price!==adjacent.price)
        ||![entry.quantity,entry.price].every(node=>splitOwned(form,node)
          &&splitNameMatches(form,node,label(node),node===adjacent?.price?adjacent.detail:null)))return 'split_fields';
      if(entry.reason)return entry.reason==='selected_side_or_action'?'split_action':'split_units';
      const units=all(form,'select,[role="combobox"]').filter(node=>/^(Buy|Sell|Close) in$/i.test(label(node)));
      if(units.some(node=>!splitSelection(form,node,'Contracts'))
        ||!splitSelection(form,selectorControl(form,'Time in force'),'Good till date'))return 'split_units';
      const pair=o.pairs.find(row=>row.side===entry.side);
      const quote=adjacent?.quote||entryTicketQuote(entry.price,form);
      if(!quote||quote!==awaitingQuote&&(quote.bid!==pair.bid||quote.ask!==pair.ask))return 'split_quote';
      if(direction){
        const limit=cents(entry.price.value,'cents');
        if(quote===awaitingQuote||entry.unit!=='cents'
          ||!(adjacent&&entry.quantity.value==='')&&!Number.isSafeInteger(count(entry.quantity.value))
          ||!(adjacent&&entry.price.value==='')&&(limit===null||limit>=100))return 'split_fields';
        return null;
      }
      const selected=all(form,'[role="tab"][aria-selected="true"],button[aria-pressed="true"],[role="button"][aria-pressed="true"]');
      if(selected.length!==1||selected[0].matches('[aria-selected]:not([aria-selected="true"]),[aria-pressed]:not([aria-pressed="true"])')
        ||!splitTextMatches(form,selected[0],entry.mode==='CLOSE'?'Close':'Buy '+identity[1]))return 'split_action';
      return null;
    }
    // Only the worker can attest an already armed Auto run. The scenario's
    // threshold is not that attestation, and the Manual score is advisory.
    function splitMinimum(book){
      const run=book?.activeRun,proof=book?.autoEntry;
      if(run?.mode==='manual'&&proof==null)return 1;
      if(run?.mode==='auto'&&proof?.mode==='auto'&&proof.runId===run.runId
        &&Number.isInteger(proof.minRating)&&proof.minRating>=1&&proof.minRating<=10)return proof.minRating;
      return null;
    }
    function currentSplitBuy(p,env,tabId,time,book=readExecutionBook(),retained=null){
      const o=env.observation,pair=o?.pairs?.find(row=>row.side===p.side),minRating=splitMinimum(book);
      const proof=p.initialBuyQuoteProof;
      const quoteVerified=hasInactiveBook(o)
        ?proof?.side===p.side&&A.matchesEntryQuoteProof(o,proof,time)
          &&(retained?.side===p.side&&A.matchesEntryQuoteProof(o,retained,time)||!!A.initialBuyQuoteProof(o,p.side,time))
        :!proof;
      return env.enabled===true&&env.jevRunning===true&&env.safetyState==='healthy'
        &&book?.scope==='app-owned-entry'&&minRating!==null&&book.activeRun.closedAt===null
        &&typeof book.activeRun.runId==='string'&&!!book.activeRun.runId.trim()&&book.currentRound?.roundKey===p.roundKey
        &&book.currentRound?.contractFingerprint===p.contractFingerprint&&A.publicEligible(p,{minRating},time)
        &&(!p.sessionDeadline||time<Date.parse(p.sessionDeadline))
        &&p.action==='BUY'&&p.mode==='BUY'&&p.eligibilityScope==='app-owned-entry'&&p.eligible===true
        &&p.quoteStateVerified===true&&p.publicInputsReady===true&&quoteVerified&&!p.reviewOnlyId
        &&typeof p.id==='string'&&!!p.id&&directionName(p.side)&&pair&&targetMarket(o)
        &&Number.isSafeInteger(tabId)&&tabId===p.tabId&&typeof documentId==='string'&&!!documentId
        &&Number.isSafeInteger(p.collectorCommandId)&&p.collectorCommandId>0&&p.collectorCommandId===env.collectorCommandId
        &&p.roundKey===o.roundKey&&p.sourceUrl===o.sourceUrl&&p.contractFingerprint===P.contractFingerprint(o)
        &&Number.isFinite(p.validFrom)&&Number.isFinite(p.validUntil)&&p.validFrom<=time&&time<p.validUntil
        &&p.validUntil<=p.validFrom+5000&&time<Date.parse(p.expiresAt)&&time<Date.parse(o.window.end)
        &&p.bidCents===pair.bid&&p.askCents===pair.ask&&p.limits?.recommendedCents===Math.ceil(pair.ask)
        &&Number.isSafeInteger(p.quantity)&&p.quantity>0&&!S.validateProposal(p,env.orderSizing);
    }
    function splitExpiration(value,window,time){
      // Compare the displayed Eastern deadline with the dated market cutoff.
      // Never ask Date.parse to guess the venue timezone or a relative date.
      const end=Date.parse(window.end);
      if(!(Date.parse(window.start)<=time&&time<end))return false;
      const format=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'long',day:'numeric',
        hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
      const p=Object.fromEntries(format.formatToParts(end).map(part=>[part.type,part.value]));
      return value===p.month+' '+p.day+', '+p.year+' '+p.hour+':'+p.minute+' '+p.dayPeriod+' '+p.timeZoneName;
    }
    // This shape can sustain a synchronous post-click account check only.
    // ownedFacts still has to prove the broker ID, side, status, fill and time.
    function splitReceiptShape(form,o,side){
      const [heading,target,list]=form.children;
      if(form.childElementCount!==3||heading.tagName!=='H2'||text(heading)!=='Order submitted'
        ||target.tagName!=='H3'||list.tagName!=='DL'||!shown(list)
        ||form.querySelector('[aria-label],[aria-labelledby],[role],[contenteditable]')
        ||[form,list].some(n=>Array.from(n.childNodes).some(c=>c.nodeType===3&&normalized(c.textContent)))
        ||[heading,target,...list.children].some(n=>!shown(n)||n.childElementCount))return false;
      const match=/^(Yes|No) · \$([\d,.]+) or above$/.exec(text(target));
      if(!match||match[1].toUpperCase()!==side||M.normalizeThreshold(match[2])!==o.terms.threshold)return false;
      const allowed=['Contract','Order ID','Order number','Action','Side','Contracts','Quantity','Limit price','Limit Price',
        'Status','Order status','Filled contracts','Filled quantity','Remaining contracts','Remaining quantity',
        'Total fees','Fees paid','Commission and fees','Updated at'];
      const rows=Array.from(list.children),seen=new Set();
      for(let i=0;i<rows.length;i+=2){
        const key=text(rows[i]);
        if(rows[i].tagName!=='DT'||rows[i+1]?.tagName!=='DD'||!text(rows[i+1])||!allowed.includes(key)||seen.has(key)
          ||key==='Contract'&&text(rows[i+1])!==o.title)return false;
        seen.add(key);
      }
      return true;
    }
    // Only a successful Review click on this same, freshly checked app-owned
    // entry can replace its editable fields as evidence of ticket identity.
    function splitReviewProblem(origin,env,tabId,time){
      const {form,binding,split}=origin,{proposal:p}=split,o=env.observation,book=readExecutionBook();
      if(split.revoked||!currentSplitBuy(p,env,tabId,time,book,split.proof)||binding.documentId!==documentId
        ||book.activeRun.runId!==split.runId||book.ledgerId!==split.ledgerId
        ||book.activeRun.mode!==split.mode||splitMinimum(book)!==split.minRating
        ||binding.tabId!==tabId||binding.collectorCommandId!==env.collectorCommandId
        ||binding.contractFingerprint!==p.contractFingerprint||binding.sourceUrl!==p.sourceUrl||binding.roundKey!==p.roundKey
        ||o.exchangeContractId!==split.instrumentId||o.pairs[0].quoteEvidence.eventId!==split.eventId)return 'split_book';
      // A controlled entry can remain on screen for a render after the click.
      // It may sustain the existing wait, but cannot itself verify Review.
      if(!split.button&&split.price.isConnected&&form.contains(split.price)){
        const entry=entryFields(form,ticketIdentity(form,o),split.direction?splitDirection(form,o):null);
        if(!entry||entry.reason||entry.quantity!==split.quantity||entry.price!==split.price
          ||entry.side!==p.side||entry.mode!=='BUY'||count(entry.quantity.value)!==p.quantity
          ||cents(entry.price.value,entry.unit)!==p.limits.recommendedCents)return 'split_fields';
        return splitTicketProblem(o);
      }
      const forms=document.querySelectorAll('form,section[aria-label="Order ticket"],[role="dialog"]');
      const [heading,target,list,button]=form.children;
      if(forms.length!==1||forms[0]!==form||!shown(form))return 'split_form';
      if(split.dispatched){
        if(!split.receiptRead)return 'split_form';
        if(text(heading)==='Order submitted')return splitReceiptShape(form,o,p.side)?null:'split_form';
      }
      if(form.childElementCount!==4
        ||heading.tagName!=='H2'||text(heading)!=='Review order'||target.tagName!=='H3'||list.tagName!=='DL'
        ||!splitButton(button,form)||text(button)!=='Submit order'||!enabledControl(button)
        ||form.querySelector('[aria-label],[aria-labelledby],[aria-pressed],[aria-selected],[role],[contenteditable]')
        ||[form,list].some(n=>Array.from(n.childNodes).some(c=>c.nodeType===3&&normalized(c.textContent)))
        ||[heading,target,button,...list.children].some(n=>!shown(n)||n.childElementCount)||!shown(list))return 'split_form';
      const fields=['Contract','Side','Action','Contracts','Limit price','Fees','Time in force','Expiration'];
      const rows=Array.from(list.children);
      if(rows.length!==fields.length*2||fields.some((key,i)=>rows[i*2].tagName!=='DT'||text(rows[i*2])!==key
        ||rows[i*2+1].tagName!=='DD'||!text(rows[i*2+1])))return 'split_fields';
      const [title,side,action,quantity,price,fees,tif,expiration]=fields.map((_,i)=>text(rows[i*2+1]));
      const label=p.side==='YES'?'Yes':'No';
      if(title!==o.title||action!=='Buy'||side!==label&&(!split.direction||side!==directionName(p.side)))return 'split_action';
      const match=/^(Yes|No|Up|Down) · \$([\d,.]+) or above$/.exec(text(target));
      if(!match||match[1]!==side||M.normalizeThreshold(match[2])!==o.terms.threshold)return 'split_target';
      if(quantity!==String(p.quantity)||price!==p.limits.recommendedCents+'¢'||tif!=='Good till date'||!splitExpiration(expiration,o.window,time)
        ||!Number.isSafeInteger(cents(fees))||p.feeCents!=null&&p.feeCents!==cents(fees))return 'split_fields';
      const facts=JSON.stringify([text(target),...rows.map(text)]);
      if(split.button&&(split.button!==button||split.facts!==facts))return 'split_form';
      split.button=button;split.facts=facts;split.sideLabel=side;
      return null;
    }
    function splitTitleProblem(o,heading,env,time,tabId,witness=null){
      if(typeof splitSummaryConflict!=='function'||typeof closingSlug!=='function'||text(heading)!=='BTC 15 min'
        ||![o.title,o.title+' | Robinhood'].includes(document.title)
        ||Array.from(document.querySelectorAll('[role="heading"][aria-level="1"]')).some(node=>node!==heading))return 'split_heading';
      if(!Array.isArray(o.pairs)||o.pairs.length!==2||o.pairs.some(pair=>!pair?.quoteEvidence))return 'split_book';
      const split=(!witness&&summaryOrigin?.split&&!summaryOrigin.split.revoked)?summaryOrigin.split:null;
      const problem=split?splitReviewProblem(summaryOrigin,env,tabId,time):splitTicketProblem(o,witness);
      if(problem!==null)return problem;
      if(!splitBook(o,env?.spot,time,{passive:!!witness,retained:split?.proof}))return 'split_book';
      const nodes=Array.from(document.querySelectorAll('body *')).filter(shown);
      if(!shown(heading)||!heading.closest('main')||heading.closest('form')
        ||nodes.some(node=>node!==heading&&node.matches('h2,h3,[role="heading"]')&&text(node)==='BTC 15 min'))return 'split_heading';
      if(splitSummaryConflict(nodes,heading,o.title,o.terms,null)!==null)return 'split_summary';
      const headings=nodes.filter(n=>n.matches('h2,h3,[role="heading"]')&&/^About\b/.test(text(n)));
      const about=headings[0],section=about?.closest('section');
      if(headings.length!==1||!section||section.closest('form')||section.closest('main')!==heading.closest('main')
        ||!text(section).startsWith(text(about)+' Will BTC be at or above '))return 'split_about';
      const buttons=about.querySelectorAll('button,[role="button"]');
      if(buttons.length||text(about)!=='About'){
        const button=buttons[0];
        if(buttons.length!==1||!shown(button)||button.getAttribute('aria-label')!=='Event contracts FAQ'
          ||!['','ⓘ','Event contracts FAQ'].includes(text(button))||text(about).slice(5).trim()!==text(button))return 'split_about';
      }
      const terms=M.parseAbout('About'+text(section).slice(text(about).length),o.title,o.window);
      if(!terms||P.contractFingerprint({...o,terms})!==P.contractFingerprint(o))return 'split_about';
      for(const node of nodes){
        if(!node.matches('[data-instrument-id],[data-event-contract-id],[data-contract-id],[data-event-id]')
          ||!node.closest('form, main'))continue;
        for(const key of ['data-instrument-id','data-event-contract-id','data-contract-id','data-event-id']){
          if(node.hasAttribute(key)&&node.getAttribute(key)!==(key==='data-event-id'?o.pairs[0].quoteEvidence.eventId:o.exchangeContractId))return 'split_venue';
        }
      }
      return null;
    }
    function readPublicQuote(observation){
      const heading=marketHeading(),time=now(),witness={};
      if(heading?.tagName!=='H2'||!observation?.terms||observation.sourceUrl!==location.origin+location.pathname
        ||!(Date.parse(observation.window?.start)<=time&&time<Date.parse(observation.window?.end)))return null;
      return splitTitleProblem(observation,heading,null,time,null,witness)===null?witness.quote??null:null;
    }
    function marketIdentityProblem(env,o,url,time,tabId){
      if(!env.enabled)return 'market_disabled';
      if(!o?.terms)return 'market_terms';
      if(url!==o.sourceUrl)return 'market_route';
      if(!(Date.parse(o.window?.start)<=time&&time<Date.parse(o.window?.end)))return 'market_window';
      const heading=marketHeading();
      if(!heading)return 'market_heading';
      return !summaryOrigin?.split&&heading.tagName==='H1'&&text(heading)===o.title?null:splitTitleProblem(o,heading,env,time,tabId);
    }
    function readAccount(tabId){
      const env=readPublic(),o=env.observation,time=now(),url=location.origin+location.pathname;
      if(summaryOrigin?.split&&summaryOrigin.binding.roundKey!==o?.roundKey)summaryOrigin=null;
      const identityReason=marketIdentityProblem(env,o,url,time,tabId);
      if(identityReason!==null&&summaryOrigin?.split)summaryOrigin.split.revoked=true;
      const history=()=>Array.from(accountHistory.values()).filter(item=>item.roundKey!==o?.roundKey)
        .map(item=>({...item,verification:'unobserved',state:'UNKNOWN'}));
      const base={observedAt:new Date(time).toISOString(),position:{state:'unknown'},orders:{state:'unknown'},orderSizing:S.normalize(env.orderSizing),
        ticket:identityReason===null?{verified:false,reason:'ticket_not_open'}:
          {verified:false,reason:'current_market_not_verified',identityReason},previousRounds:history()};
      if(identityReason!==null)return base;
      const receiptRead=summaryOrigin?.split?.receiptRead;
      if(receiptRead)receiptRead.verified=true;
      const contractFingerprint=P.contractFingerprint?P.contractFingerprint(o):JSON.stringify([o.roundKey,o.terms]);
      const binding={tabId,documentId,collectorCommandId:env.collectorCommandId,roundKey:o.roundKey,sourceUrl:o.sourceUrl,contractFingerprint};
      const parsed=privateState(o,null);
      if(parsed.position.state==='held'&&parsed.position.availableCloseQuantity===null){
        const quantities=[];
        for(const scope of all(document,'form, section[aria-label="Order ticket"], [role="dialog"]')){
          const identity=ticketIdentity(scope,o);
          if(!identity||identity[1].toUpperCase()!==parsed.position.side)continue;
          const input=field(scope,/^Contracts(?: \d+ available)?$/i),m=input&&/\b(\d+) available\b/.exec(text(input.closest('label')||input.parentElement));
          if(m)quantities.push(Number(m[1]));
        }
        if(quantities.length&&new Set(quantities).size===1)parsed.position={...parsed.position,availableCloseQuantity:quantities[0]};
      }
      const result={...base,binding,contractFingerprint,...parsed,quotes:P.quoteStatuses(o,time,5000),window:o.window,
        liveUsable:P.snapshot(o,env.spot,false,'unknown',time).liveUsable===true};
      // A rerender can hide a position or History before the next read. Record
      // only that an entry was seen in this market, without inferring a fill.
      if(S.currentEntrySeen(result)||eventEntrySeen(o,time))observedEntryMarket=contractFingerprint;
      if(observedEntryMarket===contractFingerprint)result.entryObservedFor=contractFingerprint;
      if(parsed.position.state==='held'||parsed.orders.state==='known'&&(parsed.orders.submissionPendingQuantity+parsed.orders.pendingEntryQuantity+parsed.orders.pendingCloseQuantity)>0){
        accountHistory.set(o.roundKey,{roundKey:o.roundKey,sourceUrl:o.sourceUrl,...parsed,observedAt:result.observedAt});
      }else if(parsed.position.state==='none'&&parsed.orders.state==='known')accountHistory.delete(o.roundKey);
      return result;
    }
    function read(tabId) {
      if(reviewOwnership)readReview(reviewOwnership.tabId,reviewOwnership.action);
      fields=null;const env=readPublic(),o=env.observation,time=now();
      const empty=readAccount(tabId);
      if(guardedReview?.scope&&reviewOwnership?.scope===guardedReview.scope&&tabId===guardedReview.tabId)
        empty.preparedEntryQuote={proposalId:guardedReview.proposalId,proof:guardedReview.proof};
      const url=location.origin+location.pathname;
      if(!empty.binding||!env.enabled||!o?.terms||url!==o.sourceUrl
        ||!(Date.parse(o.window?.start)<=time&&time<Date.parse(o.window?.end)))return empty;
      const candidates=[];let mappingReason='contracts_or_limit_price_label',reviewVisible=false;
      for(const scope of all(document,'form, section[aria-label="Order ticket"], [role="dialog"]')){
        if(all(scope,'h2, h3, [role="heading"]').some(node=>/^(Review order|Confirm order)$/.test(text(node)))
          ||all(scope,'span').some(node=>!node.children.length&&text(node)==='Order Summary')
            &&all(scope,'button').some(node=>text(node)==='Buy'))reviewVisible=true;
        // A disabled or temporarily absent input must not mask a conflicting contract.
        const headings=ticketHeadings(scope);
        if(headings.some(label=>label[2]==='TBD'))return {...empty,ticket:{verified:false,reason:'ticket_target_pending'}};
        // A verified Review can repeat its own target in the header and summary.
        // Keep it on the scoped Edit path, never treat it as an editable entry.
        if(headings.length===2&&headings[0][0]===headings[1][0]
          &&!all(scope,'input, select, textarea').length&&summaryReview(scope,o))continue;
        const identity=headings.length===1&&ticketIdentity(scope,o,headings[0]);
        if(headings.length&&!identity)return {...empty,ticket:{verified:false,reason:'ticket_contract_identity'}};
        const direction=!identity&&splitHeading()?splitDirection(scope,o):null;
        const candidate=entryFields(scope,identity,direction);
        if(!candidate)continue;
        mappingReason='ticket_contract_identity';
        if(identity||direction)candidates.push(candidate);
      }
      const unique=[...new Map(candidates.map(c=>[id(c.quantity)+'|'+id(c.price),c])).values()];
      if(unique.length!==1)return {...empty,ticket:{verified:false,reason:unique.length?'ambiguous_ticket':mappingReason,
        ...(reviewVisible?{stage:'REVIEW'}:{})}};
      const c=unique[0],q=normalized(c.quantity.value),priceValue=normalized(c.price.value);
      const ticket={verified:!c.reason,reason:c.reason,stage:c.stage,quantity:q===''?null:count(q),
        limitCents:priceValue===''?null:cents(priceValue,c.unit),available:c.available,
        feesCents:cents(value(c.scope,['Fees','Estimated fees']))};
      const binding={tabId,documentId,collectorCommandId:env.collectorCommandId,roundKey:o.roundKey,sourceUrl:o.sourceUrl,
        side:c.side,mode:c.mode,threshold:env.strengthThreshold||7,contractFingerprint:empty.contractFingerprint,mappingId:[id(c.quantity),id(c.price),c.unit,selected(c.scope,'Buy in'),selected(c.scope,'Time in force')].join('|')};
      const parsed=privateState(o,ticket);fields={...c,split:splitHeading()};
      const currentPair=o.pairs?.find(pair=>pair.side===c.side);
      return {...empty,binding,threshold:binding.threshold,observedAt:new Date(time).toISOString(),ticket,...parsed,
        currentQuoteObservedAt:currentPair?currentPair.observedAt||o.observedAt:null,inputFingerprint:P.marketFingerprint(o,env.spot)};
    }
    function write(values,before,canContinue) {
      return writeFields(values,before,canContinue,null);
    }
    function stillOwned(f){
      return !f.split||splitOwned(f.scope,f.quantity)&&splitOwned(f.scope,f.price)
        &&(f.mode!=='BUY'||splitOwned(f.scope,selectorControl(f.scope,'Buy in')))
        &&splitOwned(f.scope,selectorControl(f.scope,'Time in force'));
    }
    function writeFields(values,before,canContinue,only) {
      const f=fields;if(!f||!before.ticket.verified||!canContinue())return false;
      const decorated=/[¢$]/.test(String(f.price.value));
      const price=f.unit==='dollars'?(decorated?'$':'')+(values.limitCents/100).toFixed(2):String(values.limitCents)+(decorated?'¢':'');
      for(const [input,value] of [[f.quantity,String(values.quantity)],[f.price,price]]){
        if(only&&input!==only)continue;
        if(!canContinue()||!input.isConnected||!enabledControl(input)||input.readOnly||!stillOwned(f))return false;
        if(!only&&input===f.price){
          const current=read(before.binding.tabId);
          if(!current.ticket.verified||current.ticket.stage!=='ENTRY'||fields?.scope!==f.scope
            ||JSON.stringify(current.binding)!==JSON.stringify(before.binding))return false;
        }
        const number=Number(value.replace(/[¢$]/g,''));
        if(input.min!==''&&Number.isFinite(Number(input.min))&&number<Number(input.min)
          ||input.max!==''&&Number.isFinite(Number(input.max))&&number>Number(input.max))return false;
        if(normalized(input.value)===value)continue;
        writing=true;
        try {
          const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),'value')?.set;
          if(!setter)return false;
          setter.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));
          if(!stillOwned(f))return false;
          input.dispatchEvent(new Event('change',{bubbles:true}));
        }finally{writing=false;}
      }
      return canContinue();
    }
    function quantityError(scope){
      return !!scope&&all(scope,'[role="alert"],p,span,div').some(node=>
        /^Enter a quantity greater than 0\.?$/i.test(text(node)));
    }
    // A controlled form may display a keystroke before committing it to its model.
    // Keep the live-sync writer synchronous. Only explicit BUY preparation waits.
    async function prepareBuyFields(proposal,tabId,before,proof,check){
      const original=fields,binding=JSON.stringify(before.binding);
      const values={quantity:proposal.quantity,limitCents:proposal.limits.recommendedCents};
      const initialPrice=original.price.value;
      if(before.binding.side!==proposal.side||before.binding.mode!=='BUY')return 'ticket_write_unverified';
      for(const input of [original.quantity,original.price]){
        if(!writeFields(values,before,check,input))return 'ticket_write_unverified';
        // User edits and Stop must remain observable during both waits.
        await new Promise(resolve=>setTimeout(resolve,40));
        if(!check())return 'ticket_write_unverified';
        const current=read(tabId);
        if(!current.ticket?.verified||current.ticket.stage!=='ENTRY'||fields?.scope!==original.scope
          ||fields.quantity!==original.quantity||fields.price!==original.price
          ||JSON.stringify(current.binding)!==binding)return 'ticket_write_unverified';
        if(proof&&!entryQuoteMatches(proposal,current,proof))return 'native_entry_quote_unverified';
        if(current.ticket.quantity!==values.quantity||original.quantity.matches(':disabled,[aria-invalid="true"],:invalid')
          ||quantityError(original.scope))return 'ticket_quantity_unverified';
        if(input===original.quantity?original.price.value!==initialPrice:
          current.ticket.limitCents!==values.limitCents||original.price.matches(':disabled,[aria-invalid="true"],:invalid'))return 'ticket_write_unverified';
      }
      return null;
    }
    function scopes(){
      const found=all(document,'form, section[aria-label="Order ticket"], [role="dialog"]');
      return found.filter(scope=>!found.some(other=>other!==scope&&scope.contains(other)));
    }
    function uniqueButton(scope,pattern){const buttons=all(scope,'button').filter(node=>pattern.test(text(node)));return buttons.length===1&&enabledControl(buttons[0])?buttons[0]:null;}
    function reviewButton(scope,forClick){
      const buttons=all(scope,'button').filter(node=>text(node)==='Review order');
      if(buttons.length!==1)return null;
      const button=buttons[0];
      return !forClick||!button.matches(':disabled')&&!button.closest('[disabled],[inert],[aria-disabled="true"]')?button:null;
    }
    function entryBuyButton(scope,pattern){
      const roles=all(scope,'div[role="button"]').filter(node=>pattern.test(text(node)));
      if(!roles.length)return uniqueButton(scope,pattern);
      if(roles.length!==1||all(scope,'button').some(node=>pattern.test(text(node))))return null;
      const node=roles[0],header=node.closest('header');
      return scope.tagName==='FORM'&&node.closest('form')===scope&&header&&scope.contains(header)&&header.closest('form')===scope
        &&/^Buy (Yes|No)$/.test(text(node))&&node.getAttribute('tabindex')==='0'&&node.getAttribute('aria-disabled')==='false'
        &&!node.closest('[disabled], [inert], [aria-disabled="true"]')?node:null;
    }
    const waitAttempts=25;
    async function waitFor(readValue,check){
      for(let attempt=0;attempt<waitAttempts;attempt++){
        if(!check())return null;const value=readValue(attempt);if(value)return value;
        await new Promise(resolve=>setTimeout(resolve,40));
      }
      return null;
    }
    function click(node,check){if(!node?.isConnected||!enabledControl(node)||!check())return false;writing=true;try{node.click();}finally{writing=false;}return true;}
    // The adjacent-label ticket uses a submit-type button for its first
    // Review. Cancel browser submission synchronously. Only the independently
    // verified same-form Review below can complete preparation.
    function openAdjacentReview(form,button,proposal,check){
      const view=document.defaultView;
      let seen=false,conflict=false;
      const current=()=>{
        if(!check())return false;
        const o=readPublic().observation,d=splitDirection(form,o),a=d?.adjacent;
        return a?.review===button&&d.side===proposal.side&&a.quantity===fields?.quantity&&a.price===fields.price
          &&count(a.quantity.value)===proposal.quantity&&cents(a.price.value,'cents')===proposal.limits.recommendedCents
          &&splitTicketProblem(o)===null;
      };
      function cancel(event){
        if(event.target!==form&&event.submitter!==button)return;
        event.preventDefault();
        if(seen||event.target!==form||event.submitter!==button||!event.defaultPrevented||!current()){
          conflict=true;
          event.stopImmediatePropagation();
        }
        seen=true;
      }
      view.addEventListener('submit',cancel,true);
      try{return click(button,current)&&!conflict;}
      finally{view.removeEventListener('submit',cancel,true);}
    }
    async function choose(scope,name,option,check){
      if(selected(scope,name)===option)return true;
      const control=selectorControl(scope,name);
      if(!control)return false;
      if(control.tagName==='SELECT'){
        const options=Array.from(control.options).filter(node=>text(node)===option&&enabledControl(node));
        if(options.length!==1||!check())return false;
        writing=true;try{control.value=options[0].value;control.dispatchEvent(new Event('input',{bubbles:true}));control.dispatchEvent(new Event('change',{bubbles:true}));}finally{writing=false;}
        return selected(scope,name)===option;
      }
      if(!click(control,check))return false;
      const choice=await waitFor(()=>{const options=all(document,'[role="option"]').filter(node=>text(node)===option&&node.getAttribute('aria-disabled')!=='true');return options.length===1?options[0]:null;},check);
      if(!click(choice,check))return false;
      return !!await waitFor(()=>selected(scope,name)===option,check);
    }
    function summaryReview(form,o){
      if(form?.tagName!=='FORM'||!form.isConnected||!visible(form))return null;
      const leaves=(scope,name)=>all(scope,'span').filter(node=>!node.children.length&&text(node)===name);
      const summaries=leaves(form,'Order Summary');if(summaries.length!==1)return null;
      const quoteCaption=/^Bid (?:\d+(?:\.\d+)?¢|[—–-]) · Ask (?:\d+(?:\.\d+)?¢|[—–-])$/;
      const quoteAuxiliary=aux=>{
        if(!aux||!visible(aux)||!quoteCaption.test(text(aux))
          ||aux.matches('[role],[contenteditable],[tabindex]')||aux.closest('[disabled],[inert],[aria-disabled="true"]'))return false;
        const buttons=Array.from(aux.querySelectorAll('button'));
        if(!buttons.length)return !aux.querySelector('input,select,textarea,a,[role],[contenteditable],[tabindex],button,[disabled],[inert],[aria-disabled="true"]');
        if(buttons.length!==1||aux.tagName!=='SPAN'||aux.children.length!==1||aux.firstElementChild.tagName!=='SPAN')return false;
        const parts=aux.firstElementChild.children,button=buttons[0];
        if(parts.length!==2||parts[0].tagName!=='SPAN'||parts[1].tagName!=='SPAN'||parts[0].children.length
          ||parts[1].children.length!==1||parts[1].firstElementChild!==button||button.form!==form||!visible(button)
          ||button.getAttribute('type')!=='button'||text(button)!==''||normalized(button.textContent)!=='')return false;
        const expected={'aria-label':'bid and ask limit price detail','aria-controls':'bid-ask-tooltip','aria-describedby':'bid-ask-tooltip',
          'aria-owns':'bid-ask-tooltip','aria-expanded':'false','aria-busy':'false'};
        if(Object.entries(expected).some(([name,value])=>button.getAttribute(name)!==value))return false;
        return [aux,...aux.querySelectorAll('*')].every(node=>{
          if(node.matches('[contenteditable],[tabindex],[autofocus],[disabled],[inert],[aria-disabled="true"]'))return false;
          if(node.hasAttribute('role')&&!(button.contains(node)&&node.localName==='svg'&&node.getAttribute('role')==='img'))return false;
          return node===button||node.localName==='span'||button.contains(node)&&['svg','path'].includes(node.localName);
        });
      };
      const paired=(scope,name)=>{
        const labels=leaves(scope,name);if(labels.length!==1)return null;
        const label=labels[0],wrapper=label.parentElement,next=wrapper.nextElementSibling;
        if(name==='Limit Price'){
          if(label.tagName==='SPAN'&&wrapper.children.length===2&&wrapper.firstElementChild===label&&label.nextElementSibling?.tagName==='SPAN'&&!label.nextElementSibling.children.length){
            const primaryText=text(label.nextElementSibling),primaryCents=cents(primaryText.replace(/^(\d+) cents?$/,'$1¢'));
            if(Number.isSafeInteger(primaryCents)&&primaryCents>=1&&primaryCents<=99){
              if(!visible(label.nextElementSibling)||next?.tagName!=='SPAN'||!visible(next)||next.nextElementSibling?.tagName==='SPAN'
                ||next.matches('[role],[contenteditable],[tabindex]')||next.querySelector('input,button,select,textarea,a,[role],[contenteditable],[tabindex]')
                ||!quoteCaption.test(text(next)))return null;
              return primaryText;
            }
            if(!quoteCaption.test(primaryText))return null;
          }
          const aux=wrapper.children[1];
          if(wrapper.firstElementChild!==label||!next||wrapper.parentElement.children.length!==2||next.tagName!=='SPAN'||next.children.length)return null;
          if(wrapper.children.length!==1&&(wrapper.children.length!==2||!quoteAuxiliary(aux)))return null;
          return text(next);
        }
        if(label.nextElementSibling&&wrapper.children.length===2)return text(label.nextElementSibling);
        return next&&text(wrapper)===name&&wrapper.parentElement.children.length===2?text(next):null;
      };
      const button=(scope,name)=>{const found=all(scope,'button').filter(node=>text(node)===name);return found.length===1&&!found[0].disabled&&found[0].getAttribute('aria-disabled')!=='true'?found[0]:null;};
      for(let scope=summaries[0].parentElement;scope&&scope!==form;scope=scope.parentElement){
        if(scope.tagName!=='DIV')continue;
        const controls=all(scope,'button').map(text);
        if(!controls.includes('Buy')||!controls.includes('Edit'))continue;
        if(all(scope,'input,select,textarea,dt').length)return null;
        const final=button(scope,'Buy'),edit=button(scope,'Edit'),summary=paired(scope,'Order Summary');
        if(!final||!edit||!summary||summary.length>2000)return null;
        const match=/^You['’]re placing a limit order to buy (\d+) contracts? of (Yes|No) [·•] \$([\d,.]+) (or above|or below) that expires (.+?)\. You agree\b/.exec(summary);
        if(!match||!/^tomorrow at (?:[1-9]|1[0-2]):[0-5]\d (?:AM|PM)$/.test(match[5]))return null;
        const targetLeaves=container=>{
          const found=all(container,'*').filter(node=>/^(Yes|No) · \$([\d,.]+) (or above|or below)$/.test(text(node)));
          return found.filter(node=>!found.some(other=>other!==node&&node.contains(other)));
        };
        const identityCard=targetLeaves(scope).length?scope:scope.parentElement;
        const identityScope=identityCard===scope?scope:scope.previousElementSibling;
        if(identityCard!==scope&&(identityCard?.tagName!=='DIV'||identityCard.parentElement!==form||identityScope?.tagName!=='HEADER'
          ||Array.from(identityCard.children).some(node=>node!==scope&&node!==identityScope&&node.tagName!=='FOOTER')
          ||all(identityCard,'button,input,select,textarea').some(node=>!scope.contains(node))||targetLeaves(identityCard).length!==1))return null;
        const identityLeaves=targetLeaves(identityScope);
        if(identityLeaves.length!==1||identityScope!==scope&&scope.contains(identityLeaves[0]))return null;
        const identityNode=identityLeaves[0];
        const target=ticketIdentity(identityScope,o),quantity=count(paired(scope,'Contracts')),limitText=paired(scope,'Limit Price');
        const limitCents=cents(normalized(limitText).replace(/^(\d+) cents?$/,'$1¢'));
        const timeInForce=paired(scope,'Time in Force'),costCents=cents(paired(scope,'Est. Cost'));
        const fees=all(scope,'span').filter(node=>!node.children.length&&/^\$\d+(?:\.\d{1,2})? commissions and fees$/.test(text(node)));
        if(fees.length!==1)return null;
        const feesCents=cents(text(fees[0]).replace(/ commissions and fees$/,''));
        if(!target||target[1]!==match[2]||target[3]!==match[4]||M.normalizeThreshold(match[3])!==o.terms.threshold
          ||!Number.isSafeInteger(quantity)||quantity<1||quantity!==Number(match[1])
          ||!Number.isSafeInteger(limitCents)||limitCents<1||limitCents>99||timeInForce!=='Good till date'
          ||!Number.isSafeInteger(feesCents)||feesCents<0||!Number.isSafeInteger(costCents)
          ||!Number.isSafeInteger(quantity*limitCents+feesCents)||quantity*limitCents+feesCents!==costCents)return null;
        return {scope,identityCard,identityScope,identityNode,final,edit,facts:{side:match[2].toUpperCase(),action:'BUY',quantity,limitCents,feesCents,timeInForce,expiration:match[5]}};
      }
      return null;
    }
    function readReviewFields(tabId,action){
      reviewOwnership=null;
      const account=readAccount(tabId),o=readPublic().observation;
      if(!account.binding)return {verified:false,reason:'current_market_not_verified'};
      if(summaryOrigin?.split&&(summaryOrigin.split.revoked||summaryOrigin.split.dispatched||!summaryOrigin.split.button))return {verified:false,reason:'review_mapping_unavailable'};
      const matching=scopes().filter(scope=>all(scope,'h2, h3, [role="heading"]').some(node=>action==='CANCEL'?/^(Cancel order|Confirm cancellation)$/.test(text(node)):/^(Review order|Confirm order)$/.test(text(node))));
      if(matching.length!==1||action==='BUY'&&summaryOrigin?.scope){
        const origin=summaryOrigin;
        const candidate=matching.length===0&&action==='BUY'&&origin&&JSON.stringify(origin.binding)===JSON.stringify(account.binding)?summaryReview(origin.form,o):null;
        if(!candidate||origin.scope&&origin.scope!==candidate.scope||origin.final&&origin.final!==candidate.final
          ||origin.identityCard&&origin.identityCard!==candidate.identityCard||origin.identityScope&&origin.identityScope!==candidate.identityScope
          ||origin.identityNode&&origin.identityNode!==candidate.identityNode)return {verified:false,reason:'review_mapping_unavailable'};
        origin.scope=candidate.scope;origin.final=candidate.final;origin.identityCard=candidate.identityCard;origin.identityScope=candidate.identityScope;origin.identityNode=candidate.identityNode;
        reviewOwnership={scope:candidate.scope,final:candidate.final,summary:true,tabId,action};
        return {verified:true,reason:null,binding:account.binding,...candidate.facts};
      }
      const scope=matching[0];
      const split=summaryOrigin?.split;
      if(split&&(action!=='BUY'||scope!==summaryOrigin.form
        ||JSON.stringify(account.binding)!==JSON.stringify(summaryOrigin.binding)))return {verified:false,reason:'review_mapping_unavailable'};
      if(action==='CANCEL'){
        const orderId=value(scope,['Order ID','Order number']),item=account.orders.items?.find(item=>item.id===orderId);
        const final=uniqueButton(scope,/^(Cancel order|Confirm cancellation)$/);
        if(!item||!final||!['PENDING','PARTIALLY_FILLED'].includes(item.status))return {verified:false,reason:'cancel_review_unavailable'};
        reviewOwnership={scope,tabId,action};
        return {verified:true,binding:account.binding,action:'CANCEL',orderId,side:item.side,quantity:item.remainingQuantity,
          limitCents:item.limitCents,feesCents:0,timeInForce:null,expiration:null};
      }
      const alias=split?.direction&&split.sideLabel===directionName(split.proposal.side);
      const headings=all(scope,'h2, h3, [role="heading"]').map(text).map(value=>(alias?/^(Up|Down) · \$([\d,.]+) (or above)$/:/^(Yes|No) · \$([\d,.]+) (or above|or below)$/).exec(value)).filter(Boolean);
      const side=alias?split.proposal.side:normalized(value(scope,['Side'])).toUpperCase()||(headings.length===1?headings[0][1].toUpperCase():null);
      const target=alias?headings.length===1&&M.normalizeThreshold(headings[0][2])===o.terms.threshold:targetMatches(scope,scope,o);
      const nativeAction=value(scope,['Action']),actualAction=['Close','Sell'].includes(nativeAction)?'CLOSE':['Buy','Buy more'].includes(nativeAction)?'BUY':null;
      const quantity=count(value(scope,['Contracts','Quantity'])),limit=cents(value(scope,['Limit price','Limit Price']));
      const fees=cents(value(scope,['Fees','Estimated fees'])),tif=value(scope,['Time in force']);
      const expiration=value(scope,['Expiration','Expires','Good until']);
      const final=uniqueButton(scope,/^(Submit|Submit order|Place order|Confirm order)$/);
      const title=value(scope,['Market','Contract']);
      const verified=target&&['YES','NO'].includes(side)&&headings.length===1&&(alias?headings[0][1]===directionName(side):headings[0][1].toUpperCase()===side)
        &&o.pairs?.some(pair=>pair.side===side&&pair.condition===headings[0][3])&&(!title||contractTitle(title)===o.title)
        &&actualAction=== (action==='CLOSE'?'CLOSE':'BUY')&&Number.isSafeInteger(quantity)&&quantity>0
        &&Number.isInteger(limit)&&limit>=1&&limit<=99&&Number.isFinite(fees)&&fees>=0&&tif==='Good till date'&&!!expiration&&!!final;
      if(verified)reviewOwnership={scope,tabId,action};
      return {verified:!!verified,reason:verified?null:'review_fields_unverified',binding:account.binding,action,side,quantity,
        limitCents:limit,feesCents:fees,timeInForce:tif,expiration};
    }
    function readReview(tabId,action){
      const actual=readReviewFields(tabId,action);
      if(action!=='BUY'||!guardedReview)return actual;
      const guard=guardedReview,owner=reviewOwnership,final=owner?.summary?owner.final:owner&&uniqueButton(owner.scope,/^(Submit|Submit order|Place order|Confirm order)$/);
      if(guard.revoked||!actual.verified||tabId!==guard.tabId||!final||actual.side!==guard.proof.side||actual.quantity!==guard.quantity||actual.limitCents!==guard.limit
        ||JSON.stringify(actual.binding)!==guard.binding||!guard.form.isConnected||!guard.form.contains(owner.scope)
        ||!owner.summary&&value(owner.scope,['Action'])!=='Buy'||guard.scope&&(owner.scope!==guard.scope||final!==guard.final)
        ||!A.matchesEntryQuoteProof(readPublic().observation,guard.proof,now())||!reviewQuoteMatches(owner.scope,guard.proof)){
        if(guard.scope)guard.revoked=true;
        reviewOwnership=null;
        return {verified:false,reason:'native_entry_quote_unverified'};
      }
      guard.scope=owner.scope;guard.final=final;return actual;
    }
    function readyForFinalClick(review,tabId,button){
      if(review.action!=='BUY')return true;
      if(review.eligibilityScope==='app-owned-entry'&&S.currentEntrySeen(readAccount(tabId)))return false;
      if(!guardedReview)return !hasInactiveBook(readPublic().observation);
      const fresh=readReview(tabId,review.action);
      return fresh.verified&&review.proposalId===guardedReview.proposalId&&button===guardedReview.final
        &&['action','side','quantity','limitCents','feesCents','timeInForce','expiration'].every(key=>fresh[key]===review[key])
        &&now()>=guardedReview.proof.validFrom&&now()<guardedReview.proof.validUntil;
    }
    async function prepare(proposal,tabId,check=()=>true){
      guardedReview=null;
      if(summaryOrigin?.split)summaryOrigin=null;
      const account=readAccount(tabId);
      if(!account.binding||account.binding.roundKey!==proposal.roundKey||!check())return {verified:false,reason:'contract_changed'};
      const o=readPublic().observation,conditional=proposal.action==='BUY'&&hasInactiveBook(o)||proposal.initialBuyQuoteProof||proposal.reviewOnlyId;
      let proof=null;
      if(conditional){
        const fresh=A?.initialBuyQuoteProof(o,proposal.side,now()),supplied=proposal.initialBuyQuoteProof;
        if(proposal.action!=='BUY'||proposal.mode!=='BUY'||proposal.reviewOnlyId||!fresh||!supplied||supplied.side!==proposal.side||
          !A.matchesEntryQuoteProof(o,supplied,now())||fresh.ask!==supplied.ask||fresh.bid!==supplied.bid||
          proposal.sourceUrl!==o.sourceUrl||proposal.contractFingerprint!==fresh.contractFingerprint||!proposal.id||
          proposal.limits?.recommendedCents!==Math.ceil(fresh.ask)||proposal.askCents!==fresh.ask)return {verified:false,reason:'native_entry_quote_unverified'};
        const validUntil=Math.min(supplied.validUntil,fresh.validUntil,proposal.validUntil,Date.parse(proposal.expiresAt));
        if(!Number.isFinite(validUntil)||now()>=validUntil)return {verified:false,reason:'native_entry_quote_unverified'};
        proof={...fresh,validUntil};
      }
      summaryOrigin=null;
      const conflictingTarget=snapshot=>proposal.action==='BUY'
        &&['ticket_target_pending','ticket_contract_identity','ambiguous_ticket'].includes(snapshot.ticket?.reason);
      let snapshot=read(tabId);
      if(conflictingTarget(snapshot))return snapshot.ticket;
      const reviews=scopes().filter(scope=>all(scope,'h2, h3, [role="heading"]').some(node=>/^(Review order|Confirm order)$/.test(text(node))));
      if(reviews.length){
        const edit=reviews.length===1?uniqueButton(reviews[0],/^Edit order$/):null;
        if(!click(edit,check)||!await waitFor(()=>read(tabId).ticket?.stage==='ENTRY',check))return {verified:false,reason:'edit_review_control_unavailable'};
        snapshot=read(tabId);
        if(conflictingTarget(snapshot))return snapshot.ticket;
      }
      let scope=fields?.scope;
      const splitBuy=proposal.action==='BUY'&&splitHeading();
      if(fields?.direction&&!splitBuy)return {verified:false,reason:'selected_action_unverified'};
      if(splitBuy){
        const consent=check,book=readExecutionBook(),ledgerId=book?.ledgerId,runId=book?.activeRun?.runId;
        const mode=book?.activeRun?.mode,minRating=splitMinimum(book);
        const instrumentId=o.exchangeContractId,eventId=o.pairs[0].quoteEvidence.eventId;
        check=()=>{
          const env=readPublic(),live=readExecutionBook();
          const retained=summaryOrigin?.split?.proof;
          return currentSplitBuy(proposal,env,tabId,now(),live,retained)&&live.ledgerId===ledgerId
            &&live.activeRun.mode===mode&&splitMinimum(live)===minRating
            &&live?.activeRun?.runId===runId&&env.observation.exchangeContractId===instrumentId
            &&env.observation.pairs[0]?.quoteEvidence?.eventId===eventId&&splitHeading()&&consent();
        };
        if(!check())return {verified:false,reason:'selected_action_unverified'};
      }
      if(proposal.action==='BUY'&&!snapshot.ticket?.verified){
        const summaries=scopes().map(form=>({form,review:summaryReview(form,readPublic().observation)})).filter(item=>item.review);
        if(summaries.length){
          const item=summaries.length===1?summaries[0]:null;
          if(!item||!click(item.review.edit,check)||!await waitFor(()=>{const v=read(tabId);return v.ticket?.verified&&v.ticket.stage==='ENTRY'&&fields?.scope===item.form;},check))return {verified:false,reason:'edit_review_control_unavailable'};
          snapshot=read(tabId);scope=fields?.scope;
        }
      }
      if(!scope){const found=scopes();if(found.length!==1)return {verified:false,reason:'ticket_mapping_unavailable'};scope=found[0];}
      if(proof&&!firstBuyTicket(scope))return {verified:false,reason:'native_entry_quote_unverified'};
      if(fields?.direction&&snapshot.binding?.side!==proposal.side){
        const opposite=fields.direction.controls[proposal.side];
        if(proof&&(proof.rows.length!==2||proof.rows[0].side!==snapshot.binding.side))
          return {verified:false,reason:'native_entry_quote_unverified'};
        if(!click(opposite,()=>check()&&splitButton(opposite,scope)))return {verified:false,reason:'side_control_unavailable'};
        snapshot=await waitFor(()=>{
          const current=read(tabId);
          return fields?.scope===scope&&fields.direction?.controls[proposal.side]===opposite
            &&current.ticket?.verified&&current.binding?.side===proposal.side&&current.binding.mode==='BUY'
            &&currentSplitBuy(proposal,readPublic(),tabId,now())?current:null;
        },check);
        if(!snapshot)return {verified:false,reason:'selected_action_unverified'};
      }else if(snapshot.binding?.side!==proposal.side||snapshot.binding?.mode!==proposal.mode){
        const label=proposal.side==='YES'?'Yes':'No';
        let selectedBuy=false;
        if(snapshot.binding?.side!==proposal.side){
          const sideButton=(proposal.action==='BUY'?entryBuyButton:uniqueButton)(scope,new RegExp(`^(?:Buy )?${label}$`));
          selectedBuy=proposal.action==='BUY'&&text(sideButton)==='Buy '+label;
          if(!click(sideButton,()=>check()&&(!splitBuy||splitButton(sideButton,scope))))return {verified:false,reason:'side_control_unavailable'};
        }
        if(proof&&!firstBuyTicket(scope))return {verified:false,reason:'native_entry_quote_unverified'};
        const actionButton=(proposal.action==='BUY'?entryBuyButton:uniqueButton)(scope,proposal.mode==='CLOSE'?/^Close$/
          :proof?new RegExp(`^Buy ${label}$`):new RegExp(`^(Buy ${label}|Buy more)$`));
        if(!selectedBuy&&actionButton&&actionButton.getAttribute('aria-selected')!=='true'&&actionButton.getAttribute('aria-pressed')!=='true'){
          if(!click(actionButton,()=>check()&&(!splitBuy||splitButton(actionButton,scope))))return {verified:false,reason:'action_control_unavailable'};
        }
        snapshot=await waitFor(()=>{const v=read(tabId);return v.binding?.side===proposal.side&&v.binding?.mode===proposal.mode?v:null;},check);
        if(!snapshot)return {verified:false,reason:'selected_action_unverified'};scope=fields.scope;
      }
      if(proposal.mode==='BUY'&&!await choose(scope,'Buy in','Contracts',check))return {verified:false,reason:'buy_in_contracts'};
      if(!await choose(scope,'Time in force','Good till date',check))return {verified:false,reason:'time_in_force'};
      snapshot=read(tabId);
      if(proof){
        const denied={verified:false,reason:'native_entry_quote_unverified'};
        let quote=entryTicketQuote(fields?.price);
        if(quote===awaitingQuote){
          if(!snapshot.ticket?.verified||snapshot.ticket.stage!=='ENTRY'||snapshot.binding.side!==proposal.side
            ||snapshot.binding.mode!=='BUY'||!firstBuyTicket(fields.scope))return denied;
          const original=fields,binding=JSON.stringify(snapshot.binding);
          const quantity=original.quantity.value,price=original.price.value,until=Math.min(now()+400,proof.validUntil);
          for(let i=0;i<8&&quote===awaitingQuote;i++){
            if(!check()||now()>=until)return denied;
            await new Promise(resolve=>setTimeout(resolve,40));
            if(!check()||now()>=until||!A.matchesEntryQuoteProof(readPublic().observation,proof,now()))return denied;
            snapshot=read(tabId);
            if(!snapshot.ticket?.verified||snapshot.ticket.stage!=='ENTRY'||JSON.stringify(snapshot.binding)!==binding
              ||fields.scope!==original.scope||fields.quantity.value!==quantity||fields.price.value!==price
              ||!firstBuyTicket(fields.scope))return denied;
            quote=entryTicketQuote(fields.price);
          }
        }
        if(!entryQuoteMatches(proposal,snapshot,proof,quote))return denied;
      }
      if(!snapshot.ticket?.verified||snapshot.ticket.stage!=='ENTRY'||snapshot.binding.side!==proposal.side
        ||snapshot.binding.mode!==proposal.mode)return {verified:false,reason:'ticket_write_unverified'};
      if(proposal.action==='BUY'){
        const problem=await prepareBuyFields(proposal,tabId,snapshot,proof,check);
        if(problem)return {verified:false,reason:problem};
      }else if(!write({quantity:proposal.quantity,limitCents:proposal.limits.recommendedCents},snapshot,check))return {verified:false,reason:'ticket_write_unverified'};
      const after=read(tabId);
      if(proof&&(!entryQuoteMatches(proposal,after,proof)||JSON.stringify(after.binding)!==JSON.stringify(snapshot.binding)))return {verified:false,reason:'native_entry_quote_unverified'};
      if(!after.ticket.verified||after.ticket.stage!=='ENTRY'||after.binding?.side!==proposal.side||after.binding.mode!==proposal.mode
        ||JSON.stringify(after.binding)!==JSON.stringify(snapshot.binding)||after.ticket.quantity!==proposal.quantity
        ||after.ticket.limitCents!==proposal.limits.recommendedCents)return {verified:false,reason:'ticket_write_unverified'};
      const review=reviewButton(fields.scope,true);
      let split=null;
      if(splitBuy){
        const env=readPublic(),market=env.observation;
        if(!currentSplitBuy(proposal,env,tabId,now())||fields.scope!==scope||!firstBuyTicket(scope)
          ||!splitHeading()||!review||!splitTextMatches(scope,review,'Review order')
          ||!Object.keys(account.binding).every(key=>account.binding[key]===after.binding[key]))return {verified:false,reason:'contract_changed'};
        const book=readExecutionBook();
        split={proposal:structuredClone(proposal),proof,direction:!!fields.direction,price:fields.price,quantity:fields.quantity,instrumentId:market.exchangeContractId,
          runId:book.activeRun.runId,ledgerId:book.ledgerId,mode:book.activeRun.mode,minRating:splitMinimum(book),
          eventId:market.pairs[0].quoteEvidence.eventId};
      }
      if(proposal.action==='BUY')summaryOrigin={form:fields.scope,binding:account.binding,scope:null,final:null};
      if(proof)guardedReview={proof,proposalId:proposal.id,tabId,quantity:proposal.quantity,limit:proposal.limits.recommendedCents,
        form:fields.scope,binding:JSON.stringify(account.binding),scope:null,final:null};
      const opened=split&&fields.direction?.adjacent
        ?openAdjacentReview(scope,review,proposal,check)
        :click(review,()=>check()&&(!split||splitButton(review,scope)));
      if(!opened)return {verified:false,reason:'review_control_unavailable'};
      if(split)summaryOrigin.split=split;
      let reason='review_fields_unverified',result;
      try{
        result=await waitFor(()=>{
          const value=readReview(tabId,proposal.action);
          if(value.verified)return value;
          reason=value.reason||'review_fields_unverified';
          return null;
        },check);
        return result||{verified:false,reason};
      }finally{
        if(!result&&split)split.revoked=true;
      }
    }
    async function prepareCancel(orderId,tabId,check=()=>true){
      const account=readAccount(tabId),o=readPublic().observation,orderSection=section('Your orders');
      if(!account.binding||!orderSection||!account.orders.items?.some(item=>item.id===orderId&&['PENDING','PARTIALLY_FILLED'].includes(item.status)))return {verified:false,reason:'cancel_order_unavailable'};
      const matches=rows(orderSection,o.sourceUrl).filter(row=>value(row,['Order ID','Order number'])===orderId&&targetMatches(row,orderSection,o));
      const button=matches.length===1?uniqueButton(matches[0],/^Cancel order$/):null;
      if(!click(button,check))return {verified:false,reason:'cancel_control_unavailable'};
      return await waitFor(()=>{const review=readReview(tabId,'CANCEL');return review.verified?review:null;},check)||{verified:false,reason:'cancel_review_unavailable'};
    }
    function submit(review,tabId){
      if(summaryOrigin?.split)return {clicked:false,reason:'own_permit_unverified'};
      if(review.action==='BUY'&&!guardedReview&&hasInactiveBook(readPublic().observation))return {clicked:false,reason:'native_entry_quote_unverified'};
      const actual=readReview(tabId,review.action),fingerprint=r=>JSON.stringify([r.binding,r.action,r.side,r.quantity,r.limitCents,r.feesCents,r.timeInForce,r.expiration,r.orderId]);
      if(!actual.verified||fingerprint(actual)!==fingerprint(review))return {clicked:false,reason:'review_changed'};
      const found=scopes().filter(scope=>all(scope,'h2, h3, [role="heading"]').some(node=>review.action==='CANCEL'?/^(Cancel order|Confirm cancellation)$/.test(text(node)):/^(Review order|Confirm order)$/.test(text(node))));
      const button=reviewOwnership?.summary?reviewOwnership.final:found.length===1?uniqueButton(found[0],review.action==='CANCEL'?/^(Cancel order|Confirm cancellation)$/:/^(Submit|Submit order|Place order|Confirm order)$/):null;
      if(!button)return {clicked:false,reason:'submit_control_unavailable'};
      return {clicked:click(button,()=>readyForFinalClick(review,tabId,button))};
    }
    function ownedFacts(scope,review,startedAt){
      const env=readPublic(),o=env.observation;
      if(!scope?.isConnected||!visible(scope)||!o||o.roundKey!==review.binding.roundKey||o.sourceUrl!==review.binding.sourceUrl
        ||!targetMatches(scope,scope,o))return {diagnostic:'receipt_fields_unverified'};
      const orderId=value(scope,['Order ID','Order number']),nativeStatus=value(scope,['Status','Order status']);
      if(!/^[A-Za-z0-9_:-]{1,120}$/.test(orderId||''))return {diagnostic:'receipt_id_unverified'};
      const status=({Pending:'PENDING','Partially filled':'PARTIALLY_FILLED',Filled:'FILLED',Canceled:'CANCELED',Rejected:'REJECTED',Expired:'EXPIRED',Settled:'SETTLED'})[nativeStatus];
      const side=value(scope,['Side'])?.toUpperCase(),quantity=count(value(scope,['Contracts','Quantity']));
      const filled=value(scope,['Filled contracts','Filled quantity']),fraction=/^(\d{1,7}) of (\d{1,7})$/.exec(filled);
      const remaining=['Remaining contracts','Remaining quantity'],fees=['Total fees','Fees paid','Commission and fees'];
      const terms=all(scope,'dt').map(text);
      const filledQuantity=fraction?Number(fraction[1]):count(filled);
      const remainingQuantity=fraction&&!terms.some(name=>remaining.includes(name))?quantity-filledQuantity:count(value(scope,remaining));
      const limitCents=cents(value(scope,['Limit price','Limit Price'])),feeText=value(scope,fees);
      const feeCents=feeText===null?null:cents(feeText),sourceUpdatedAt=Date.parse(value(scope,['Updated at']));
      const observedAt=now();
      const quantitiesValid=status==='PENDING'?filledQuantity===0&&remainingQuantity===quantity
        :status==='PARTIALLY_FILLED'?filledQuantity>0&&filledQuantity<quantity&&remainingQuantity===quantity-filledQuantity
        :['FILLED','SETTLED'].includes(status)?filledQuantity===quantity&&remainingQuantity===0
        :status==='REJECTED'?filledQuantity===0&&remainingQuantity===0
        :['CANCELED','EXPIRED'].includes(status)&&filledQuantity<quantity&&remainingQuantity===0;
      const matches=side===review.side&&value(scope,['Action'])==='Buy'&&quantity===review.quantity&&limitCents===review.limitCents;
      const currentUpdate=Number.isFinite(sourceUpdatedAt)&&sourceUpdatedAt>=startedAt&&sourceUpdatedAt<=observedAt;
      // Only the original owned component can establish this provisional ID after the click.
      // It is not a receipt or permission to retry.
      const reference=matches&&status&&currentUpdate?{orderId,sourceUpdatedAt}:null;
      if(!reference||!Number.isSafeInteger(filledQuantity)||!Number.isSafeInteger(remainingQuantity)
        ||fraction&&(Number(fraction[2])!==quantity||!['PARTIALLY_FILLED','FILLED','SETTLED'].includes(status))
        ||feeText===null&&terms.some(name=>fees.includes(name))
        ||!quantitiesValid
        ||feeText!==null&&(!Number.isSafeInteger(feeCents)||feeCents<0))return {diagnostic:'receipt_fields_unverified',reference};
      return {receipt:{brokerOrderId:orderId,status,side,quantity,limitCents,filledQuantity,remainingQuantity,feeCents,feeUnit:feeCents===null?null:'cents',
        observedAt,receivedAt:observedAt,sourceUpdatedAt}};
    }
    const completionHeading=/^\$([\d,.]+) (or above|or below) order is complete[.!]?$/;
    function completionDetails(result,review,o){
      const nodes=all(result,'*'),one=pattern=>{
        const found=nodes.filter(node=>pattern.test(text(node)));
        const leaves=found.filter(node=>!found.some(other=>other!==node&&node.contains(other)));
        return leaves.length===1?leaves[0]:null;
      };
      const done=all(result,'button, [role="button"]');
      const title=completionHeading.exec(text(one(completionHeading)));
      if(done.length!==1||text(done[0])!=='Done'||!title||quantityError(result)||all(result,'[role="alert"]').length
        ||all(result,'input, select, textarea, form, article, [role="row"], [contenteditable], a[href]').length
        ||text(result).match(/Your order to buy\b/g)?.length!==1)return null;
      const sentence=/^Your order to buy (\d+) contracts? of (Yes|No) · \$([\d,.]+) (or above|or below) at (\$\d+(?:\.\d+)?|\d+(?:\.\d+)?¢) is complete[.!]?$/;
      const match=sentence.exec(text(one(sentence)));
      const priceCents=match&&cents(match[5]),quantity=review.quantity;
      if(!match||count(match[1])!==quantity||match[2].toUpperCase()!==review.side||M.normalizeThreshold(match[3])!==o.terms.threshold
        ||M.normalizeThreshold(title[1])!==o.terms.threshold||title[2]!==match[4]
        ||!o.pairs?.some(p=>p.side===review.side&&p.condition===match[4])||!(priceCents>0&&priceCents<=review.limitCents))return null;
      const label=one(/^Filled quantity$/),filled=label?.nextElementSibling||label?.parentElement.nextElementSibling;
      if(!visible(filled)||!result.contains(filled)||text(filled)!==quantity+' of '+quantity)return null;
      const fields=[...result.querySelectorAll('dt')],ids=fields.filter(node=>['Order ID','Order number'].includes(text(node)));
      const definitions=[...result.querySelectorAll('dd')];
      if(definitions.length!==fields.length||fields.some((node,i)=>node.nextElementSibling!==definitions[i]
        ||!visible(node)||!visible(definitions[i])||['Status','Order status','Side','Action','Remaining quantity'].includes(text(node))))return null;
      // Match the whole compact result, including text outside definition lists.
      // An extra status, second ID or unrelated message invalidates the evidence.
      const headers=result.tagName==='FORM'?all(result,'header'):[];
      if(headers.length>1||headers.length&&ticketIdentity(headers[0],o)?.[1].toUpperCase()!==review.side)return null;
      const payout=one(/^Payout if correct$/),amount=payout?.nextElementSibling||payout?.parentElement.nextElementSibling;
      if(payout&&(!visible(amount)||!result.contains(amount)||cents(text(amount))!==quantity*100))return null;
      // Both rows may be definition pairs, with the visible labels inside spans.
      // Count the payout only once and require the exact term/value association.
      const filledTerm=label.closest('dt'),payoutTerm=payout?.closest('dt');
      if(fields.length&&(!fields.includes(filledTerm)||text(filledTerm)!=='Filled quantity'||filledTerm.nextElementSibling!==filled)
        ||payoutTerm&&(!fields.includes(payoutTerm)||text(payoutTerm)!=='Payout if correct'||payoutTerm.nextElementSibling!==amount)
        ||fields.some(node=>text(node)==='Payout if correct'&&node!==payoutTerm))return null;
      const expected=[...headers.map(text),title[0],match[0],
        ...(fields.length?fields.flatMap((node,i)=>[text(node),text(definitions[i])]):[text(label),text(filled)]),
        ...(payout&&!payoutTerm?[text(payout),text(amount)]:[]),'Done'];
      if(text(result).replace(/\s/g,'')!==expected.join('').replace(/\s/g,''))return null;
      // An ID-less result has no trusted status or fee fields. Never echo
      // additional definition pairs as evidence that the order completed.
      const times=fields.filter(node=>text(node)==='Updated at');
      if(!ids.length&&!times.length)return fields.every(node=>node===filledTerm||node===payoutTerm)?{priceCents,payout,amount}:null;
      const details=(ids[0]||times[0]).closest('dl'),brokerOrderId=value(result,['Order ID','Order number']),updated=value(result,['Updated at']);
      const sourceUpdatedAt=Date.parse(updated),feeNames=['Commission and fees','Fees paid','Total fees'];
      const fees=fields.filter(node=>feeNames.includes(text(node))),feeCents=cents(value(result,feeNames));
      if(ids.length>1||times.length>1||!details||label.closest('dl')!==details
        ||fields.some(node=>node.closest('dl')!==details
          ||!['Order ID','Order number','Updated at','Filled quantity','Payout if correct',...feeNames].includes(text(node)))
        ||ids.length&&!/^[A-Za-z0-9_:-]{1,120}$/.test(brokerOrderId||'')
        ||ids.length&&all(document,'dt').filter(node=>['Order ID','Order number'].includes(text(node))&&text(node.nextElementSibling)===brokerOrderId).length!==1
        ||fees.length&&(!Number.isSafeInteger(feeCents)||feeCents<0))return null;
      if(!times.length)return {priceCents,pendingId:brokerOrderId};
      if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(updated)
        ||!Number.isSafeInteger(sourceUpdatedAt))return null;
      return {brokerOrderId,sourceUpdatedAt,feeCents,priceCents,timeNode:times[0].nextElementSibling};
    }
    function doneControl(result){
      const controls=result.querySelectorAll('button, [role="button"]'),node=controls[0];
      if(controls.length!==1||node.tagName!=='BUTTON'||node.type!=='button'||!visible(node)||text(node)!=='Done'
        ||node.matches(':disabled,[form],[formaction],[formmethod],[aria-labelledby],[aria-haspopup],[popovertarget],[commandfor]')
        ||node.closest('a, [hidden], [inert], [disabled], [contenteditable], [aria-disabled="true"], [aria-hidden="true"]')
        ||node.getAttribute('role')&&node.getAttribute('role')!=='button'
        ||node.getAttribute('aria-label')&&node.getAttribute('aria-label')!=='Done'
        ||node.querySelector('a, input, [role], [tabindex]'))return null;
      const style=document.defaultView.getComputedStyle(node);
      if(style.visibility!=='visible'||style.pointerEvents==='none'||Number(style.opacity)===0
        ||all(document,'button, [role="button"]').some(other=>other!==node&&text(other)==='Done'))return null;
      return node;
    }
    async function dismissCompletion(proof,check=()=>false,reportPosition){
      const pending=pendingDone;
      if(!pending)return false;
      pendingDone=null;
      try{return await pending.dismiss(proof,check,reportPosition);}
      finally{pending.close();}
    }
    function watchCompletion(slot,scope,button,review,permit,startedAt,existingIds){
      if(!slot||typeof MutationObserver!=='function'||permit.reviewId!==review.id||permit.reviewFingerprint!==review.fingerprint
        ||!permit.attemptId||!permit.submitRequestId||!Number.isSafeInteger(permit.binding?.generation))return null;
      const {form,parent,left,right}=slot,identity=summaryOrigin?.identityNode;
      if([...form.querySelectorAll('*')].some(node=>completionHeading.test(normalized(node.textContent))))return null;
      const previousControls=new WeakSet(document.querySelectorAll('button, [role="button"]'));
      let clickedAt=null,submitted=false,conflict=false,changed=false,removed=false,successor,pendingId;
      let panel,done,observedPrice,expiry,pendingTime,compactPayout,doneChanged=false;
      let deadline=permit.expiresAt,observationTimer,closed=false;
      const events=['click','input','change','submit'];
      function interaction(event){
        if(writing&&event.type==='click'&&event.target===button&&clickedAt===null)clickedAt=now();
        else if(writing&&clickedAt!==null&&event.type==='submit'&&event.submitter===button&&!submitted)submitted=true;
        else conflict=true;
      }
      function mutations(records){
        for(const record of records){
          if(done&&(done.contains(record.target)||record.type==='attributes'&&record.target.contains(done)
            ||[...record.removedNodes].some(node=>node.contains(done))))doneChanged=true;
          if(compactPayout&&[...record.removedNodes].some(node=>node.contains(compactPayout.label)||node.contains(compactPayout.amount)))compactPayout=null;
          if(expiry!==undefined&&(record.target===parent||parent.contains(record.target)))conflict=true;
          if(record.type!=='childList')continue;
          if(permit.observeUntil&&[...record.removedNodes].some(node=>node.contains(parent)
            ||left?.tagName==='HEADER'&&node.contains(identity)))conflict=true;
          if(record.target===scope)changed=true;
          if(record.target!==parent)continue;
          for(const node of record.removedNodes){
            if(node!==scope||removed)conflict=true;
            removed=true;
          }
          for(const node of record.addedNodes){
            if(!removed||successor)conflict=true;
            successor=node;
          }
        }
      }
      const observer=new MutationObserver(mutations);
      observer.observe(parent,{childList:true,subtree:true});
      if(permit.observeUntil)for(let ancestor=parent.parentNode;ancestor;ancestor=ancestor.parentNode)
        observer.observe(ancestor,{childList:true});
      for(const event of events)document.addEventListener(event,interaction,true);
      // A changed control loses its dismissal permission permanently. The
      // purchase facts and any later ID or timestamp remain independently readable.
      function pinControl(result){
        if(panel||![...result.querySelectorAll('button, [role="button"]')].some(node=>normalized(node.textContent)==='Done'))return;
        panel=result;
        done=doneControl(result);
        if(!text(result).includes('Payout if correct'))compactPayout=null;
        if(!done)return;
        observer.observe(parent,{childList:true,subtree:true,attributes:true,characterData:true});
        for(let ancestor=parent.parentNode;ancestor;ancestor=ancestor.parentNode)
          observer.observe(ancestor,{childList:true,attributes:true});
      }
      function read(result,expectedPrice){
        mutations(observer.takeRecords());
        if(conflict||clickedAt===null||clickedAt<startedAt||button.isConnected||!result.isConnected||result.closest('form')!==form||result.parentElement!==parent
          ||result.previousElementSibling!==left||result.nextElementSibling!==right||parent.childElementCount!==slot.count)return null;
        if(result===scope?removed||!changed:result!==successor||!removed||left?.tagName!=='HEADER')return null;
        const env=readPublic(),o=env.observation;
        if(!env.enabled||!o?.terms||o.roundKey!==review.binding.roundKey||o.sourceUrl!==review.binding.sourceUrl
          ||P.contractFingerprint(o)!==review.binding.contractFingerprint||env.collectorCommandId!==review.binding.collectorCommandId
          ||documentId!==review.binding.documentId||location.origin+location.pathname!==o.sourceUrl)return null;
        if(left?.tagName==='HEADER'&&(!left.contains(identity)||ticketIdentity(left,o)?.[1].toUpperCase()!==review.side))return null;
        if(all(result,'button, [role="button"]').some(control=>previousControls.has(control)))return null;
        pinControl(result);
        const details=completionDetails(result,review,o),observedAt=now();
        if(!details||expectedPrice!==undefined&&details.priceCents!==expectedPrice||observedAt<clickedAt||observedAt>=deadline)return null;
        const {priceCents,brokerOrderId,feeCents,sourceUpdatedAt}=details,quantity=review.quantity;
        const candidateId=details.pendingId??brokerOrderId;
        if(pendingId&&pendingId!==candidateId||existingIds.has(candidateId)){conflict=true;return null;}
        if(pendingTime&&(pendingTime.timeNode!==details.timeNode||pendingTime.sourceUpdatedAt!==sourceUpdatedAt)
          ||sourceUpdatedAt!==undefined&&(sourceUpdatedAt<clickedAt||sourceUpdatedAt>observedAt)){
          conflict=true;return null;
        }
        if(!brokerOrderId&&details.timeNode)pendingTime=details;
        if(!brokerOrderId){
          if(compactPayout===undefined)compactPayout=details.payout?{label:details.payout,amount:details.amount}:null;
          if(compactPayout&&(compactPayout.label!==details.payout||compactPayout.amount!==details.amount))compactPayout=null;
        }
        pendingId=candidateId;
        observedPrice=priceCents;
        // A missing ID or timestamp leaves only a diagnostic. Keep the full reservation.
        if(!brokerOrderId)return {completion:{attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId:review.id,
          generation:permit.binding.generation,observedAt,priceCents}};
        return {receipt:{brokerOrderId,status:'FILLED',side:review.side,quantity,limitCents:review.limitCents,filledQuantity:quantity,
          remainingQuantity:0,feeCents,feeUnit:feeCents===null?null:'cents',observedAt,receivedAt:observedAt,sourceUpdatedAt}};
      }
      // The compact confirmation can paint before its ID and timestamp. Only
      // observe the very same result and Done control, never dispatch again.
      async function follow(result,first,check,attempt){
        const done=all(result,'button, [role="button"]')[0];
        for(let poll=attempt+1;poll<waitAttempts&&deadline-now()>200;poll++){
          await new Promise(resolve=>setTimeout(resolve,40));
          if(!check()||!result.contains(done)||all(result,'button, [role="button"]')[0]!==done)return null;
          const next=read(result,first.completion.priceCents);
          if(!next||next.receipt)return next;
        }
        return pendingTime?null:first;
      }
      function close(){
        closed=true;clearTimeout(observationTimer);clearTimeout(expiry);observer.disconnect();
        for(const event of events)document.removeEventListener(event,interaction,true);
      }
      // Keep the original control and interaction monitor only through the
      // immediate journal readback. An ordinary ticket read cannot recreate it.
      function hold(outcome,current){
        mutations(observer.takeRecords());
        if(!done||doneChanged||!outcome||conflict||!current()||now()>=deadline)return false;
        if(!outcome.receipt&&(!compactPayout||pendingId||pendingTime))return false;
        const {observedAt}=outcome.receipt||outcome.completion;
        const expected={attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId:review.id,
          generation:permit.binding.generation,observedAt,...(outcome.receipt?
            {brokerOrderId:outcome.receipt.brokerOrderId,sourceUpdatedAt:outcome.receipt.sourceUpdatedAt}:{})};
        const original=done,body=panel;
        const held={close,async dismiss(proof,check,reportPosition){
          if(!outcome.receipt&&(proof?.brokerOrderId!==undefined||proof?.sourceUpdatedAt!==undefined))return false;
          if(Object.keys(expected).some(key=>proof?.[key]!==expected[key])||!current()||!check()
            ||now()<observedAt||now()>=deadline||doneControl(body)!==original
            ||conflict||doneChanged)return false;
          const confirmed=read(body,observedPrice);
          if(!confirmed||conflict||doneChanged)return false;
          if(outcome.receipt){
            if(!confirmed.receipt||!['brokerOrderId','sourceUpdatedAt','feeCents'].every(key=>confirmed.receipt[key]===outcome.receipt[key]))return false;
          }else if(!confirmed.completion||!compactPayout||pendingId||pendingTime)return false;
          if(!click(original,()=>{
            if(!current()||!check()||now()>=deadline)return false;
            mutations(observer.takeRecords());
            if(conflict||doneChanged)return false;
            close();return true;
          }))return false;
          let absent=false,matched=false;
          for(let i=0;i<7;i++){
            if(!check())return false;
            const gone=!original.isConnected&&!all(document,'button, [role="button"]').some(node=>text(node)==='Done')
              &&!text(document.body).includes('order is complete');
            if(absent&&gone){
              const {binding,position}=readAccount(review.binding.tabId);
              if(!check()||!['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint']
                .every(key=>binding?.[key]===review.binding[key]))return false;
              // Disappearance and a matching visible position are independent of the journal receipt.
              const exact=position.state==='held'&&position.side===review.side&&position.quantity===review.quantity
                &&position.averageEntryCents===observedPrice;
              if(!reportPosition)return true;
              if(matched&&exact||position.state==='held'&&!exact||i===6){
                reportPosition(matched&&exact);
                return true;
              }
              matched=exact;
            }
            if(absent&&!gone)return false;
            absent=gone;
            await new Promise(resolve=>setTimeout(resolve,40));
          }
          return false;
        }};
        pendingDone=held;
        expiry=setTimeout(()=>{if(pendingDone===held)pendingDone=null;close();},Math.min(1000,deadline-now()));
        return true;
      }
      function defer(initial){
        mutations(observer.takeRecords());
        const until=permit.observeUntil;
        if(!Number.isSafeInteger(until)||until<=permit.expiresAt||until>startedAt+60000||now()>=until
          ||conflict||panel||clickedAt===null||clickedAt<startedAt||clickedAt>=permit.expiresAt)return false;
        deadline=until;
        let claimed=false;
        const watch={close,attemptId:permit.attemptId,async observe(request,check){
          if(claimed||request.observeUntil!==until||request.attemptId!==permit.attemptId
            ||request.submitRequestId!==permit.submitRequestId||request.reviewId!==review.id
            ||request.generation!==permit.binding.generation)return null;
          claimed=true;
          let held=false;
          try{
            const valid=()=>!closed&&check()&&now()>=clickedAt&&now()<until;
            while(valid()){
              mutations(observer.takeRecords());
              const result=removed?successor:scope;
              if(conflict||doneChanged||!form.isConnected||!form.contains(parent)||left&&!parent.contains(left)
                ||left?.tagName==='HEADER'&&!left.contains(identity)||!result?.isConnected||result.parentElement!==parent
                ||result.previousElementSibling!==left||result.nextElementSibling!==right||parent.childElementCount!==slot.count)return null;
              const {binding}=readAccount(review.binding.tabId);
              if(!['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint']
                .every(key=>binding?.[key]===review.binding[key]))return null;
              if(visible(result)&&!button.isConnected){
                if(all(document,'button, [role="button"]').some(node=>text(node)==='Done'&&!result.contains(node)))return null;
                const first=read(result);
                if(conflict||doneChanged||panel&&!first)return null;
                if(first){
                  const outcome=first.completion?await follow(result,first,valid,0):first;
                  if(!outcome||!valid()||conflict||doneChanged||initial&&(outcome.receipt?.brokerOrderId!==initial.orderId
                    ||outcome.receipt.sourceUpdatedAt<initial.sourceUpdatedAt))return null;
                  held=hold(outcome,valid);
                  return {binding,...outcome,donePending:held};
                }
                const id=value(result,['Order ID','Order number']);
                if(id&&(id!==initial?.orderId||existingIds.has(id)))return null;
              }
              await new Promise(resolve=>setTimeout(resolve,200));
            }
            return null;
          }finally{
            if(pendingObservation===watch)pendingObservation=null;
            if(!held)close();
          }
        }};
        pendingObservation=watch;
        observationTimer=setTimeout(()=>{if(pendingObservation===watch){pendingObservation=null;close();}},until-now());
        return true;
      }
      return {read,follow,hold,close,defer};
    }
    async function submitOwned(review,tabId,permit,check=()=>false){
      cancelObservation();
      const startedAt=now(),noClick=reason=>({clicked:false,reason,observedAt:now(),receivedAt:now()});
      if(!guardedReview&&hasInactiveBook(readPublic().observation))return noClick('native_entry_quote_unverified');
      const actual=readReview(tabId,review.action),scope=reviewOwnership?.scope,summary=reviewOwnership?.summary;
      const key=r=>JSON.stringify([r.binding,r.action,r.side,r.quantity,r.limitCents,r.feesCents,r.timeInForce,r.expiration]);
      if(review.action!=='BUY'||!actual.verified||key(actual)!==key(review)||!scope||!check())return noClick('review_changed');
      if(value(scope,['Order ID','Order number'])!==null)return noClick('owned_review_lineage_unverified');
      const existingIds=new Set([...document.querySelectorAll('dt')].filter(node=>['Order ID','Order number'].includes(text(node))).map(node=>text(node.nextElementSibling)).filter(Boolean));
      const button=reviewOwnership.summary?reviewOwnership.final:uniqueButton(scope,/^(Submit|Submit order|Place order|Confirm order)$/);
      const form=scope.closest('form'),parent=scope.parentElement;
      const origin=summaryOrigin,split=origin?.split;
      const permitKey=split?JSON.stringify(permit):null;
      if(split&&(origin.form!==scope||split.button!==button||split.dispatched||split.revoked
        ||review.proposalId!==split.proposal.id||review.eligibilityScope!=='app-owned-entry'
        ||permit?.scope!=='app-owned-entry'||permit.ledgerId!==split.ledgerId||permit.revision!==readExecutionBook()?.revision
        ||typeof permit.attemptId!=='string'||!permit.attemptId||typeof permit.submitRequestId!=='string'||!permit.submitRequestId
        ||!Number.isSafeInteger(permit.binding?.generation)||permit.binding.generation<1
        ||permit.reviewId!==review.id||permit.reviewFingerprint!==review.fingerprint
        ||!['action','side','quantity','limitCents','feesCents'].every(key=>permit[key]===review[key])
        ||!Object.keys(origin.binding).every(key=>permit.binding[key]===origin.binding[key])
        ||!Number.isSafeInteger(permit.issuedAt)||!Number.isSafeInteger(permit.expiresAt)
        ||!(permit.issuedAt<=startedAt&&startedAt<permit.expiresAt)))return noClick('own_permit_unverified');
      function postClickCurrent(){
        if(!split)return check()&&now()<permit.expiresAt;
        if(!split.dispatched||split.revoked||origin!==summaryOrigin||!form.isConnected
          ||JSON.stringify(permit)!==permitKey||now()<startedAt||now()>=permit.expiresAt)return false;
        // Only the controller's synchronous generation/permit check may read
        // the replacement as this dispatch's account context. No Review reuse.
        const read={verified:false};
        split.receiptRead=read;
        try{return check()&&read.verified&&origin===summaryOrigin&&!split.revoked&&now()<permit.expiresAt;}
        finally{split.receiptRead=null;}
      }
      const slot=form&&form!==scope&&parent&&form.contains(parent)
        ?{form,parent,left:scope.previousElementSibling,right:scope.nextElementSibling,count:parent.childElementCount}:null;
      if(quantityError(scope))return noClick('ticket_quantity_unverified');
      const watch=summary&&button?watchCompletion(slot,scope,button,review,permit,startedAt,existingIds):null;
      let held=false;
      try{
        if(!button||!click(button,()=>check()&&readyForFinalClick(review,tabId,button)
          &&(!split||splitButton(button,form))))return noClick('submission_not_started');
        if(split)split.dispatched=true;
        let receiptDiagnostic,reference=null,conflict=false;
        const outcome=await waitFor(attempt=>{
          if(now()>=permit.expiresAt)return null;
          let result=scope;
          if(!scope.isConnected){
            if(!reference&&!watch||conflict||!slot?.form.isConnected||!slot.form.contains(slot.parent)
              ||slot.parent.childElementCount!==slot.count){receiptDiagnostic='review_gone';return null;}
            result=slot.left?slot.left.nextElementSibling:slot.parent.firstElementChild;
            if(!result||result.parentElement!==slot.parent||result.closest('form')!==slot.form
              ||result.previousElementSibling!==slot.left||result.nextElementSibling!==slot.right){receiptDiagnostic='review_gone';return null;}
          }
          if(!visible(result)){receiptDiagnostic='review_gone';return null;}
          const stillReview=all(result,'h2, h3, [role="heading"]').some(node=>/^(Review order|Confirm order)$/.test(text(node)))
            ||summary&&all(result,'span').some(node=>!node.children.length&&text(node)==='Order Summary');
          if(stillReview){
            if(result===scope&&quantityError(scope))receiptDiagnostic='review_quantity_error';
            else receiptDiagnostic??='review_still_visible';
            return null;
          }
          if(watch&&!reference&&!conflict){
            const completed=watch.read(result);
            if(completed?.completion){
              receiptDiagnostic='receipt_fields_unverified';
              return watch.follow(result,completed,check,attempt);
            }
            if(completed)return completed;
          }
          if(result!==scope&&!reference){receiptDiagnostic='review_gone';return null;}
          const facts=ownedFacts(result,review,startedAt),receipt=facts.receipt;
          const observed=receipt?{orderId:receipt.brokerOrderId,sourceUpdatedAt:receipt.sourceUpdatedAt}:facts.reference;
          if(observed){
            if(existingIds.has(observed.orderId)||reference&&(observed.orderId!==reference.orderId
              ||observed.sourceUpdatedAt<reference.sourceUpdatedAt))conflict=true;
            if(!conflict&&result===scope)reference=observed;
            if(!conflict&&receipt&&reference?.orderId===observed.orderId)return {receipt};
          }
          receiptDiagnostic=conflict?'receipt_id_unverified':facts.diagnostic||'receipt_id_unverified';return null;
        },postClickCurrent);
        if(watch&&!conflict&&!outcome?.completion&&(!outcome||['PENDING','PARTIALLY_FILLED'].includes(outcome.receipt?.status))
          &&receiptDiagnostic!=='review_quantity_error'&&watch.defer(reference)){
          held=true;
          return {clicked:true,...outcome,observationPending:true,observedAt:now(),receivedAt:now()};
        }
        held=watch?.hold(outcome,check)===true;
        return {clicked:true,...(outcome??(receiptDiagnostic?{receiptDiagnostic}:{})),...(held?{donePending:true}:{}),observedAt:now(),receivedAt:now()};
      }finally{
        if(split?.dispatched)split.revoked=true;
        if(!held)watch?.close();
      }
    }
    function readOwned(target){
      const o=readPublic().observation;
      if(!o||target?.roundKey!==o.roundKey||target.sourceUrl!==o.sourceUrl||target.contractFingerprint!==P.contractFingerprint(o)
        ||!Number.isFinite(target.lastReceipt?.sourceUpdatedAt))return {kind:'unobserved'};
      // The durable owner supplies this exact ID. Absence is not proof of cancellation or settlement.
      const ids=all(document,'dt').filter(node=>['Order ID','Order number'].includes(text(node))&&text(node.nextElementSibling)===target.brokerOrderId);
      if(!ids.length)return {kind:'unobserved'};
      if(ids.length!==1)return {kind:'conflict'};
      const scope=ids[0].closest('article, li, [role="row"], form');
      if(!scope)return {kind:'unobserved'};
      if(scope.tagName==='FORM'&&(target.lastReceipt.status==='FILLED'||pendingObservation?.attemptId===target.attemptId)){
        const same=completionDetails(scope,target,o);
        if(same?.brokerOrderId===target.brokerOrderId&&(pendingObservation?.attemptId===target.attemptId
          ||same.sourceUpdatedAt===target.lastReceipt.sourceUpdatedAt&&same.feeCents===target.lastReceipt.feeCents))return {kind:'unobserved'};
      }
      const {receipt}=ownedFacts(scope,{binding:{roundKey:o.roundKey,sourceUrl:o.sourceUrl},side:target.side,quantity:target.quantity,limitCents:target.limitCents},target.lastReceipt?.sourceUpdatedAt);
      return receipt?.brokerOrderId===target.brokerOrderId?{kind:'receipt',receipt}:{kind:'conflict'};
    }
    function owns(node){
      if(fields?.scope?.isConnected&&fields.scope.contains(node))return true;
      if(reviewOwnership)readReview(reviewOwnership.tabId,reviewOwnership.action);
      return !!(reviewOwnership?.scope?.isConnected&&reviewOwnership.scope.contains(node));
    }
    return {read,readAccount,write,prepare,prepareCancel,readReview,submit,submitOwned,observeCompletion,cancelObservation,dismissCompletion,readOwned,isWriting:()=>writing,owns,readPublicQuote};
  }
  const api={create};if(typeof module!=='undefined')module.exports=api;root.Ticket=api;
})(globalThis);
