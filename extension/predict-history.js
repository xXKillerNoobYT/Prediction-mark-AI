(function(root){
  'use strict';
  const origin='https://robinhood.com',historyPath='/account/history';
  const states=new Map([
    ['Submitted','PENDING'],['Pending','PENDING'],['Partially filled','PARTIALLY_FILLED'],
    ['Filled','FILLED'],['Canceled','CANCELED'],['Rejected','REJECTED'],['Expired','EXPIRED'],['Settled','SETTLED']
  ]);
  function isHistoryUrl(value){
    try{
      const url=new URL(value);
      return url.origin===origin&&!url.username&&!url.password&&url.pathname===historyPath&&url.searchParams.getAll('type').join(',')==='eventContracts';
    }catch{return false;}
  }
  function eventUrl(value){
    try{
      const url=new URL(value,origin);
      return url.origin===origin&&!url.username&&!url.password&&/^\/events\/[A-Za-z0-9-]+$/.test(url.pathname)?origin+url.pathname:null;
    }catch{return null;}
  }
  const readText=node=>node?.textContent?.trim();
  const visible=node=>node?.getClientRects().length>0&&node.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true})!==false;
  const orderScope='article, li, [role="row"]';
  const orderId=value=>typeof value==='string'&&/^[A-Za-z0-9_:-]{1,120}$/.test(value);
  function whole(value){
    return typeof value==='string'&&/^\d{1,7}$/.test(value)?Number(value):null;
  }
  function cents(value){
    const match=/^(?:(\d{1,9})(?:\.0+)?¢|\$(\d{1,7})(?:\.(\d{1,2}))?)$/.exec(value??'');
    return !match?null:match[1]!==undefined?Number(match[1]):Number(match[2])*100+Number((match[3]??'').padEnd(2,'0'));
  }
  function readRow(scope,fields,brokerOrderId,observedAt){
    const field=(...names)=>{
      const matches=Array.from(fields.querySelectorAll('dt')).filter(node=>visible(node)
        &&node.closest('dl')===fields&&node.closest(orderScope)===scope&&names.includes(readText(node)));
      if(!matches.length)return undefined;
      const cell=matches.length===1?matches[0].nextElementSibling:null;
      return cell?.tagName==='DD'&&visible(cell)?cell:null;
    };
    const get=(...names)=>readText(field(...names));
    const links=new Set(Array.from(scope.querySelectorAll('a[href]')).filter(link=>visible(link)&&link.closest(orderScope)===scope).map(a=>eventUrl(a.getAttribute('href'))).filter(Boolean));
    if(links.size!==1||get('Order ID','Order number')!==brokerOrderId||get('Action')!=='Buy')return null;
    const [sourceUrl]=links;
    const side=get('Side')?.toUpperCase(),status=states.get(get('Status','Order status')),quantity=whole(get('Contracts','Quantity'));
    const limitCents=cents(get('Limit price','Limit Price')),filled=get('Filled contracts','Filled quantity');
    const fraction=/^(\d{1,7}) of (\d{1,7})$/.exec(filled);
    const filledQuantity=fraction?Number(fraction[1]):whole(filled),remaining=field('Remaining contracts','Remaining quantity');
    const remainingQuantity=fraction&&remaining===undefined?quantity-filledQuantity:whole(readText(remaining));
    if(fraction&&(Number(fraction[2])!==quantity||remainingQuantity!==quantity-filledQuantity
      ||!(status==='PARTIALLY_FILLED'&&filledQuantity>0&&filledQuantity<quantity
        ||['FILLED','SETTLED'].includes(status)&&filledQuantity===quantity)))return null;
    const feeField=field('Fees paid','Total fees','Commission and fees'),feeCents=cents(readText(feeField)),stamp=field('Updated at');
    const datetime=stamp?.querySelector('time[datetime]')?.getAttribute('datetime')??readText(stamp);
    const sourceUpdatedAt=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(datetime??'')?Date.parse(datetime):NaN;
    if(!['YES','NO'].includes(side)||!status||!quantity||!limitCents||limitCents>=100||filledQuantity===null||remainingQuantity===null
      ||feeField!==undefined&&feeCents===null||!Number.isSafeInteger(sourceUpdatedAt)||sourceUpdatedAt>observedAt)return null;
    const row={brokerOrderId,sourceUrl,side,status,quantity,limitCents,filledQuantity,remainingQuantity,
      feeCents,feeUnit:feeCents===null?null:'cents',sourceUpdatedAt};
    if(status==='SETTLED'&&feeCents!==null){
      const priceCents=cents(get('Avg filled price')),debitCents=cents(get('Total cost')),netPayoutCents=cents(get('Net payout'));
      if(priceCents>0&&priceCents<=limitCents&&debitCents===filledQuantity*priceCents+feeCents
        &&netPayoutCents!==null&&netPayoutCents<=100*filledQuantity)
        Object.assign(row,{priceCents,debitCents,netPayoutCents});
    }
    return row;
  }
  function readRows(document,url,ids,observedAt){
    if(!isHistoryUrl(url)||!Array.isArray(ids)||!ids.length||ids.length>256||!ids.every(orderId)||!Number.isSafeInteger(observedAt))return [];
    const allowed=new Set(ids), found=new Map();
    for(const node of document.querySelectorAll('main dt')){
      if(!visible(node)||!['Order ID','Order number'].includes(readText(node)))continue;
      const value=node.nextElementSibling;
      if(!visible(value)||value.tagName!=='DD')continue;
      const id=readText(value);
      if(!allowed.has(id))continue;
      if(found.has(id)){found.set(id,null);continue;}
      const scope=node.closest(orderScope),fields=node.closest('dl');
      found.set(id,scope&&fields?.closest(orderScope)===scope&&visible(scope)&&visible(fields)?readRow(scope,fields,id,observedAt):null);
    }
    return Array.from(found.values()).filter(Boolean);
  }
  function targetCents(value){
    if(typeof value!=='string'||!/^(?:[1-9]\d{0,6}|[1-9]\d{0,2}(?:,\d{3}){1,2})(?:\.\d{1,2})?$/.test(value))return null;
    return cents('$'+value.replaceAll(',',''));
  }
  function confirmationHints(observations){
    if(!Array.isArray(observations)||!observations.length)return [];
    const local=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',
      year:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
    const parts=stamp=>Object.fromEntries(local.formatToParts(stamp).map(p=>[p.type,p.value]));
    const clock=p=>p.hour+':'+p.minute+p.dayPeriod+' '+p.timeZoneName;
    return observations.slice(-256).flatMap(o=>{
      if(typeof o?.roundKey!=='string')return [];
      const start=Date.parse(o.marketWindow?.start),end=Date.parse(o.marketWindow?.end);
      const amount=o.roundKey.split('|').at(-1);
      const value=targetCents(amount);
      if(!value||end-start!==900000||start%900000||!['YES','NO'].includes(o.side)
        ||o.createdAt!==undefined&&(!Number.isSafeInteger(o.createdAt)||o.createdAt<start||o.createdAt>=end))return [];
      const target=(value/100).toFixed(2);
      const from=parts(start),to=parts(end),date=from.month+' '+from.day;
      return [{target,date:date+', '+from.year,window:date+' - '+clock(from)+' to '+clock(to),
        side:o.side,quantity:o.quantity,limit:o.limitCents,price:o.priceCents??null,
        ...(o.createdAt===undefined?{}:{createdAt:o.createdAt})}];
    });
  }
  const compact=value=>value?.trim().replace(/\s+/g,' ');
  function headerTerms(text){
    const header=/^\$([\d,.]+) or above Limit Buy (Yes|No|YES|NO) · (?:\d+[smhdw]|Today|Yesterday|[A-Z][a-z]{2} \d{1,2}(?:, \d{4})?) -(\$[\d.]+) ([1-9]\d{0,6}) (contracts?) @(\d{1,2}(?:\.0{1,2})?¢)$/.exec(text);
    if(!header)return null;
    const target=targetCents(header[1]),cost=cents(header[3]),quantity=Number(header[4]),price=cents(header[6]);
    if(!target||!price||!cost||cost<price*quantity||header[5]!==('contract'+(quantity===1?'':'s')))return null;
    return {target,side:header[2].toUpperCase(),cost,quantity,price};
  }
  function matchesHeader(h,header){
    return header.target===targetCents(h?.target)&&h.side===header.side&&h.quantity===header.quantity
      &&Number.isInteger(h.limit)&&h.limit>=header.price&&h.limit<100
      &&(h.price===null||h.price===h.limit||h.price===header.price)
      &&typeof h.date==='string'&&/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(h.date)
      &&typeof h.window==='string'&&h.window.startsWith(h.date.split(',')[0]+' - ')
      &&/^.+ - \d{1,2}:\d\d[AP]M E[DS]T to \d{1,2}:\d\d[AP]M E[DS]T$/.test(h.window);
  }
  const zones={E:'America/New_York',C:'America/Chicago',M:'America/Denver',P:'America/Los_Angeles',U:'UTC'};
  function fillTimeMatches(value,createdAt,submitted,easternDate){
    const stamp=/^([A-Z][a-z]{2} \d{1,2}, \d{4})(?:, | at | · | )(\d{1,2}):(\d\d)(?::(\d\d))? ?([AP]M)(?: (UTC|[ECMP][DS]?T))?$/.exec(compact(value));
    if(!stamp||!Number.isSafeInteger(createdAt)||submitted!==easternDate&&submitted!==stamp[1])return false;
    const [,date,hour,minute,second,period,zone]=stamp;
    const format=new Intl.DateTimeFormat('en-US',{timeZone:zones[zone?.[0]],month:'short',day:'numeric',
      year:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
    const matches=at=>{
      const p=Object.fromEntries(format.formatToParts(at).map(part=>[part.type,part.value]));
      return date===p.month+' '+p.day+', '+p.year&&hour===p.hour&&minute===p.minute&&period===p.dayPeriod
        &&(!zone||zone.length===2||zone===p.timeZoneName);
    };
    // A minute label can overlap the dispatch second. A repeated local hour
    // needs an explicit daylight or standard designation to disambiguate it.
    const end=Math.min(Date.now()+1,(Math.floor(createdAt/900000)+1)*900000);
    for(let at=Math.floor(createdAt/60000)*60000;at<end;at+=60000){
      if(!matches(at))continue;
      if(matches(at-3600000)||matches(at+3600000))return false;
      const exact=at+Number(second)*1000;
      return second===undefined||Number(second)<60&&exact+1000>createdAt&&exact<end;
    }
    return false;
  }
  function fillTerms(row,lines,header,h,index){
    const links=Array.from(row.querySelectorAll('a[href]')).filter(visible);
    if(links.length!==1||readText(links[0])!=='View Event'||!eventUrl(links[0].getAttribute('href')))return null;
    const field=k=>{const i=lines.indexOf(k);return i>=0&&i===lines.lastIndexOf(k)?lines[i+1]:null;};
    const event=/^Will the price of bitcoin be above \$([\d.,]+) at the end of time period (.+)\?$/.exec(field('Event'));
    if(header.target!==targetCents(event?.[1])||event[2]!==h.window
      ||field('Order status')!=='Filled'||field('Filled quantity')!==h.quantity+' of '+h.quantity)return null;
    const times=lines.flatMap((line,i)=>line==='Filled'&&lines[i-1]!=='Order status'?[lines[i+1]]:[]);
    const submitted=field('Submitted');
    if(times.length?times.length!==1||!fillTimeMatches(times[0],h.createdAt,submitted,h.date):submitted!==h.date)return null;
    const feeCents=cents(field('Commission and fees')),priceCents=cents(field('Avg filled price'));
    if(feeCents===null||priceCents!==header.price||cents(field('Limit price'))!==h.limit
      ||cents(field('Total cost'))!==header.cost||priceCents*h.quantity+feeCents!==header.cost)return null;
    return {index,priceCents,feeCents};
  }
  // A collapsed duplicate can hide a second matching fill. Require a unique
  // pairing in both directions before opening a disclosure or returning terms.
  function compare(document,url,hints,canOpen,previous){
    const result={matches:[],button:null};
    if(!isHistoryUrl(url)||!Array.isArray(hints)||!hints.length||hints.length>512)return result;
    const candidates=new Map();
    for(const button of document.querySelectorAll('main button[aria-expanded]')){
      if(!visible(button))continue;
      const row=button.parentElement;
      const header=headerTerms(compact(button.innerText??row?.innerText?.split('\n',4).join(' ')));
      if(!header)continue;
      const indices=hints.flatMap((hint,index)=>matchesHeader(hint,header)?[index]:[]);
      for(const index of indices){
        candidates.set(index,indices.length!==1||candidates.has(index)?null:{button,row,header});
      }
    }
    let afterPrevious=false;
    for(const [index,candidate] of [...candidates].sort(([a],[b])=>a-b)){
      if(!candidate)continue;
      const {button,row,header}=candidate;
      if(typeof row?.innerText!=='string'||row.querySelectorAll('button').length!==1)continue;
      const expanded=button.getAttribute('aria-expanded');
      if(expanded==='true'){
        const lines=row.innerText.split(/\n/).map(x=>x.trim()).filter(Boolean);
        const match=fillTerms(row,lines,header,hints[index],index);
        if(match)result.matches.push(match);
      }else if(expanded==='false'&&compact(row.innerText)===compact(button.innerText)&&canOpen?.(button)){
        if(!result.button||afterPrevious)result.button=button;
        afterPrevious=button===previous;
      }
    }
    return result;
  }
  function corroborate(document,url,hints){
    return hints?.length<=256?compare(document,url,hints).matches.length:0;
  }
  function disclosureOnly(button,expanded=false){
    const name=compact(button.innerText);
    return button.tagName==='BUTTON'&&button.isConnected&&!button.disabled&&!button.form
      &&button.getAttribute('aria-expanded')===String(expanded)&&[null,'button'].includes(button.getAttribute('type'))
      &&[null,'button'].includes(button.getAttribute('role'))
      &&['aria-label','title'].every(attr=>!button.getAttribute(attr)||compact(button.getAttribute(attr))===name)
      &&!button.closest('a, form, [href], [form], [formaction], [onclick], [command], [popovertarget], [role="link"], [aria-disabled="true"], [aria-hidden="true"], [aria-haspopup], [aria-labelledby], [inert]')
      &&button.parentElement.querySelectorAll('button').length===1
      &&!button.parentElement.querySelector('input, select, textarea, summary, [role="button"]:not(button), [role="link"], [contenteditable]')
      &&(expanded||!button.parentElement.querySelector('a'));
  }
  const api={isHistoryUrl,readRows,confirmationHints,corroborate};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  root.PredictHistory=api;
  if(typeof document!=='undefined'&&typeof chrome!=='undefined'&&isHistoryUrl(location.href)){
    const page=location.href,opened=new WeakSet();
    let touched=false,opening=false,previous=null;
    for(const type of ['pointerdown','keydown','click','input','wheel','touchstart','pagehide']){
      document.addEventListener(type,event=>{if(event.isTrusted)touched=true;},{capture:true,passive:true});
    }
    const untouched=()=>location.href===page&&document.visibilityState==='hidden'&&document.hasFocus()===false
      &&navigator.userActivation?.hasBeenActive===false&&!touched;
    async function collect(message,sender){
      const {confirmations,orderIds,requestId}=message;
      const known=message.knownHints??[];
      const valid=Array.isArray(known)&&known.length<=256
        &&(confirmations===undefined||Array.isArray(confirmations)&&confirmations.length<=256);
      const hints=valid?[...(confirmations??[]),...known]:[];
      let rows,observedAt;
      let {button,matches}=compare(document,location.href,hints,b=>!opened.has(b)&&disclosureOnly(b),previous);
      if(button&&message.expandMatching===true&&!opening&&!opened.has(button)
        &&Array.isArray(orderIds)&&orderIds.length<=256&&orderIds.every(orderId)
        &&!sender.tab&&!sender.documentId&&sender.frameId===undefined
        &&(sender.url===undefined||sender.url===chrome.runtime.getURL('background.js'))
        &&disclosureOnly(button)&&untouched()){
        const row=button.parentElement,name=compact(button.innerText),focus=document.activeElement;
        const stillOpen=()=>untouched()&&focus===document.activeElement&&button.parentElement===row&&visible(button)
          &&compact(button.innerText)===name&&disclosureOnly(button,true);
        previous=button;
        opened.add(button);
        opening=true;
        try{
          button.click();
          await Promise.resolve();
          if(!button.parentElement?.innerText.includes('Total cost'))await new Promise(resolve=>setTimeout(resolve,250));
          matches=stillOpen()?compare(document,page,hints).matches:[];
          if(stillOpen()&&orderIds.length){
            observedAt=Date.now();
            rows=readRows(document,page,orderIds,observedAt);
          }
        }finally{
          try{
            if(stillOpen()){
              button.click();
              await Promise.resolve();
              if(button.getAttribute('aria-expanded')==='false')opened.delete(button);
            }
          }finally{opening=false;}
        }
      }
      observedAt??=Date.now();
      matches=matches.filter(m=>m.index<(confirmations?.length??0));
      await chrome.runtime.sendMessage({type:'PREDICT_HISTORY_RESULT',requestId,observedAt,
        ...(message.checkRefresh===true&&!opening&&untouched()&&document.readyState==='complete'
          ?{readSafe:true,...(!document.querySelectorAll('main button[aria-expanded="true"]').length?{refreshSafe:true}:{})}:{}),
        ...(confirmations?{corroborated:matches.length,matches}:{}),
        rows:rows??readRows(document,location.href,orderIds,observedAt)});
    }
    chrome.runtime.onMessage.addListener((message,sender,reply)=>{
      if(sender.id!==chrome.runtime.id||message?.type!=='predictHistoryRead'||typeof message.requestId!=='string'||!message.requestId)return;
      void collect(message,sender).catch(()=>{});
      reply({acknowledged:true});
    });
  }
})(globalThis);
