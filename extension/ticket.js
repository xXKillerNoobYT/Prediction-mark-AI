(function(root){
  'use strict';
  const P=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const M=typeof module!=='undefined'?require('./market.js'):root.Market;
  const normalized=value=>String(value||'').trim().replace(/\s+/g,' ');
  const text=node=>normalized(typeof node?.innerText==='string'?node.innerText:node?.textContent);
  const visible=node=>!!node?.getClientRects?.().length;
  const all=(node,selector)=>Array.from(node.querySelectorAll(selector)).filter(visible);
  const count=value=>/^\d+$/.test(normalized(value))?Number(value):null;
  const contractTitle=value=>normalized(value).replace(/^BTC 15 min(?: ·)? /,'BTC 15 min · ');
  function cents(value){const m=/^(\$)?(\d+(?:\.\d+)?)(¢)?$/.exec(normalized(value));return m&&(m[1]||m[3])?Number(m[2])*(m[1]?100:1):null;}
  function create({document,location,documentId,readPublic,now=Date.now}) {
    let nodeId=0,writing=false,fields=null;const nodes=new WeakMap();
    const id=node=>{if(!nodes.has(node))nodes.set(node,++nodeId);return nodes.get(node);};
    function label(input){
      const aria=input.getAttribute('aria-label');if(aria)return normalized(aria);
      const ids=normalized(input.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
      if(ids.length){const names=ids.map(value=>document.getElementById(value));if(names.every(Boolean))return normalized(names.map(text).join(' '));}
      const labels=Array.from(input.labels||[]);
      if(!labels.length&&input.id)labels.push(...Array.from(document.querySelectorAll('label')).filter(node=>node.htmlFor===input.id));
      return normalized(labels.map(node=>{
        const copy=node.cloneNode(true);for(const control of copy.querySelectorAll('input, select, textarea, button, [role="combobox"]'))control.remove();
        return copy.textContent;
      }).join(' '));
    }
    function field(scope,pattern){const found=all(scope,'input').filter(input=>pattern.test(label(input))&&!input.disabled&&!input.readOnly);return found.length===1?found[0]:null;}
    function selected(scope,name){
      const found=all(scope,'select').filter(input=>label(input).toLowerCase()===name.toLowerCase());
      if(found.length===1)return text(found[0].selectedOptions?.[0]);
      const combos=all(scope,'[role="combobox"]').filter(input=>label(input).toLowerCase()===name.toLowerCase());
      return combos.length===1?normalized(combos[0].getAttribute('aria-valuetext')||text(combos[0])):null;
    }
    function section(name){
      const found=all(document,'h2, h3').filter(node=>text(node)===name).map(node=>node.closest('section, [role="region"]')).filter(Boolean);
      return found.length===1?found[0]:null;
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
          return targets.size===1&&targets.has(JSON.stringify([o.terms.threshold,'or above']));
        }
        if(container===scope)break;
      }
      return false;
    }
    function privateState(o,ticket) {
      let position={state:'unknown'},orders={state:'unknown'};
      const positions=section('Your positions');
      if(positions){
        const matches=rows(positions,o.sourceUrl);
        if(matches.length===0&&/^Your positions No positions(?: in this market)?\.?$/i.test(text(positions)))position={state:'none'};
        if(matches.length===1){
          const row=matches[0],compact=/^(\d+) (Yes|No) · (BTC 15 min(?: ·)? .+?) @ (\d+(?:\.\d+)?)¢$/.exec(text(row));
          const thresholdMatches=targetMatches(row,positions,o);
          const validCompact=compact&&contractTitle(compact[3])===o.title&&thresholdMatches;
          const structuredTitle=value(row,['Market','Contract']);
          const identityMatched=thresholdMatches&&(validCompact||contractTitle(structuredTitle)===o.title);
          const side=value(row,['Side'])||(validCompact?compact[2]:null),quantity=count(value(row,['Contracts','Quantity']))??(validCompact?Number(compact[1]):null);
          const available=count(value(row,['Available contracts','Available to close']));
          const average=cents(value(row,['Average price','Average entry']))??(validCompact?Number(compact[4]):null);
          if(identityMatched&&['YES','NO'].includes(side?.toUpperCase())&&Number.isSafeInteger(quantity)&&quantity>0)
            position={state:'held',side:side.toUpperCase(),quantity,availableCloseQuantity:available,averageEntryCents:average,observedAt:new Date(now()).toISOString()};
        }
      }
      const orderSection=section('Your orders');
      if(orderSection){
        const zero={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
        const matches=rows(orderSection,o.sourceUrl);
        if(matches.length===0&&/^Your orders No orders(?: in this market)?\.?$/i.test(text(orderSection)))orders=zero;
        if(matches.length>0&&!all(orderSection,'button, a').some(node=>/^(Load more|Next)$/i.test(text(node)))){
          let valid=true;const result={...zero};
          for(const row of matches){
            if(!targetMatches(row,orderSection,o)||contractTitle(value(row,['Market','Contract']))!==o.title){valid=false;break;}
            const action=value(row,['Action']),status=value(row,['Status']),quantity=count(value(row,['Contracts','Quantity']));
            if(!['Buy','Close','Sell'].includes(action)||!['Submitting','Pending','Open','Placed','Filled'].includes(status)||!Number.isSafeInteger(quantity)||quantity<1){valid=false;break;}
            if(status==='Submitting')result.submissionPendingQuantity+=quantity;
            else result[(status==='Filled'?'filled':'pending')+(action==='Buy'?'EntryQuantity':'CloseQuantity')]+=quantity;
          }
          if(valid)orders=result;
        }
      }
      if(position.state==='held'&&position.availableCloseQuantity===null&&Number.isInteger(ticket.available))position={...position,availableCloseQuantity:ticket.available};
      return {position,orders};
    }
    function read(tabId) {
      fields=null;const env=readPublic(),o=env.observation,time=now();
      const empty={observedAt:new Date(time).toISOString(),position:{state:'unknown'},orders:{state:'unknown'},ticket:{verified:false,reason:'current_market_not_verified'}};
      const url=location.origin+location.pathname;
      if(!env.enabled||!o?.terms||url!==o.sourceUrl||text(document.querySelector('h1'))!==o.title
        ||!(Date.parse(o.window?.start)<=time&&time<Date.parse(o.window?.end)))return empty;
      const candidates=[];
      for(const scope of all(document,'form, section[aria-label="Order ticket"], [role="dialog"]')){
        const quantity=field(scope,/^Contracts(?: \d+ available)?$/i),price=field(scope,/^Limit [Pp]rice(?: \([¢$]\))?$/);
        if(!quantity||!price)continue;
        const headings=all(scope,'h2, h3, [role="heading"]').map(text).filter(value=>/^(Yes|No) · \$/.test(value));
        const matches=headings.map(value=>/^(Yes|No) · \$([\d,.]+) (or above|or below)$/.exec(value))
          .filter(match=>match&&M.normalizeThreshold(match[2])===o.terms.threshold);
        if(matches.length!==1)continue;
        const modes=all(scope,'[role="tab"][aria-selected="true"], button[aria-pressed="true"]').map(text);
        const side=matches[0][1].toUpperCase();
        const mode=modes.length===1&&modes[0]==='Close'?'CLOSE':modes.length===1&&['Buy '+(side==='YES'?'Yes':'No'),'Buy more'].includes(modes[0])?'BUY':null;
        const priceText=normalized(price.value),adornment=text(price.closest('label')||price.parentElement);
        const unit=label(price).includes('¢')||/^\d+(?:\.\d+)?¢$/.test(priceText)||/^Limit [Pp]rice\s*¢$/.test(adornment)?'cents'
          :label(price).includes('$')||/^\$\d+(?:\.\d+)?$/.test(priceText)||/^Limit [Pp]rice\s*\$$/.test(adornment)?'dollars':null;
        const quantityMode=selected(scope,'Buy in');
        const tif=selected(scope,'Time in force');
        const stage=all(scope,'h2, h3, [role="heading"]').some(node=>/^(Review order|Order submitted|Confirm order)$/i.test(text(node)))?'REVIEW':'ENTRY';
        const reason=!mode?'selected_side_or_action':!unit?'limit_price_unit':mode==='BUY'&&quantityMode!=='Contracts'?'buy_in_contracts':tif!=='Good till date'?'time_in_force':null;
        const availableMatch=/\b(\d+) available\b/.exec(text(quantity.closest('label')||quantity.parentElement));
        candidates.push({scope,quantity,price,side,mode,unit,stage,reason,available:availableMatch?Number(availableMatch[1]):null});
      }
      const unique=[...new Map(candidates.map(c=>[id(c.quantity)+'|'+id(c.price),c])).values()];
      if(unique.length!==1)return {...empty,ticket:{verified:false,reason:unique.length?'ambiguous_ticket':'contracts_or_limit_price_label'}};
      const c=unique[0],q=normalized(c.quantity.value),priceValue=normalized(c.price.value);
      const ticket={verified:!c.reason,reason:c.reason,stage:c.stage,quantity:q===''?null:count(q),
        limitCents:priceValue===''?null:/[¢$]/.test(priceValue)?cents(priceValue):Number(priceValue)*(c.unit==='dollars'?100:1),available:c.available};
      const binding={tabId,documentId,collectorCommandId:env.collectorCommandId,roundKey:o.roundKey,sourceUrl:o.sourceUrl,
        side:c.side,mode:c.mode,threshold:env.strengthThreshold||7,mappingId:[id(c.quantity),id(c.price),c.unit,selected(c.scope,'Buy in'),selected(c.scope,'Time in force')].join('|')};
      const parsed=privateState(o,ticket);fields=c;
      const currentPair=o.pairs?.find(pair=>pair.side===c.side);
      return {binding,threshold:binding.threshold,observedAt:new Date(time).toISOString(),ticket,...parsed,
        currentQuoteObservedAt:currentPair?currentPair.observedAt||o.observedAt:null,inputFingerprint:P.marketFingerprint(o,env.spot)};
    }
    function write(values,before,canContinue) {
      const f=fields;if(!f||!before.ticket.verified||!canContinue())return false;
      const decorated=/[¢$]/.test(String(f.price.value));
      const price=f.unit==='dollars'?(decorated?'$':'')+(values.limitCents/100).toFixed(2):String(values.limitCents)+(decorated?'¢':'');
      for(const [input,value] of [[f.quantity,String(values.quantity)],[f.price,price]]){
        if(!canContinue()||!input.isConnected)return false;
        const number=Number(value.replace(/[¢$]/g,''));
        if(input.min!==''&&Number.isFinite(Number(input.min))&&number<Number(input.min)
          ||input.max!==''&&Number.isFinite(Number(input.max))&&number>Number(input.max))return false;
        if(normalized(input.value)===value)continue;
        writing=true;
        try {
          const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),'value')?.set;
          if(!setter)return false;
          setter.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
        }finally{writing=false;}
      }
      return canContinue();
    }
    return {read,write,isWriting:()=>writing,owns:node=>!!fields?.scope?.contains(node)};
  }
  const api={create};if(typeof module!=='undefined')module.exports=api;root.Ticket=api;
})(globalThis);
