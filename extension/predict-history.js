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
      return url.origin===origin&&url.pathname===historyPath&&url.searchParams.getAll('type').join(',')==='eventContracts';
    }catch{return false;}
  }
  function eventUrl(value){
    try{
      const url=new URL(value,origin);
      return url.origin===origin&&/^\/events\/[A-Za-z0-9-]+$/.test(url.pathname)?origin+url.pathname:null;
    }catch{return null;}
  }
  const readText=node=>node?.textContent?.trim();
  const visible=node=>node?.getClientRects().length>0;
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
    const side=get('Side')?.toUpperCase(),status=states.get(get('Status')),quantity=whole(get('Contracts','Quantity'));
    const limitCents=cents(get('Limit price','Limit Price')),filled=get('Filled contracts','Filled quantity');
    const complete=/^(\d{1,7}) of (\d{1,7})$/.exec(filled);
    if(complete&&(!['FILLED','SETTLED'].includes(status)||Number(complete[1])!==quantity||Number(complete[2])!==quantity))return null;
    const filledQuantity=complete?quantity:whole(filled),remaining=field('Remaining contracts','Remaining quantity');
    const remainingQuantity=complete&&remaining===undefined?0:whole(readText(remaining));
    const feeField=field('Fees paid','Total fees','Commission and fees'),feeCents=cents(readText(feeField)),stamp=field('Updated at');
    const datetime=stamp?.querySelector('time[datetime]')?.getAttribute('datetime')??readText(stamp);
    const sourceUpdatedAt=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(datetime??'')?Date.parse(datetime):NaN;
    if(!['YES','NO'].includes(side)||!status||!quantity||!limitCents||limitCents>=100||filledQuantity===null||remainingQuantity===null
      ||complete&&remainingQuantity!==0||feeField!==undefined&&feeCents===null||!Number.isSafeInteger(sourceUpdatedAt)||sourceUpdatedAt>observedAt)return null;
    return {brokerOrderId,sourceUrl,side,status,quantity,limitCents,filledQuantity,remainingQuantity,
      feeCents,feeUnit:feeCents===null?null:'cents',sourceUpdatedAt};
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
  // An expanded history row can confirm visible terms without identifying an
  // app order. Only a count crosses back to the worker. No ledger write uses it.
  function confirmationHints(observations){
    if(!Array.isArray(observations)||!observations.length)return [];
    const local=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',
      year:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
    const parts=stamp=>Object.fromEntries(local.formatToParts(stamp).map(p=>[p.type,p.value]));
    const clock=p=>p.hour+':'+p.minute+p.dayPeriod+' '+p.timeZoneName;
    return observations.slice(-256).flatMap(o=>{
      const start=Date.parse(o.marketWindow?.start),end=Date.parse(o.marketWindow?.end);
      const target=o.roundKey?.split('|').at(-1)?.replaceAll(',','');
      if(!/^\d+\.\d\d$/.test(target)||end-start!==900000||start%900000||!['YES','NO'].includes(o.side))return [];
      const from=parts(start),to=parts(end),date=from.month+' '+from.day;
      return [{target,date:date+', '+from.year,window:date+' - '+clock(from)+' to '+clock(to),
        side:o.side,quantity:o.quantity,limit:o.limitCents,price:o.priceCents}];
    });
  }
  function corroborate(document,url,hints){
    if(!isHistoryUrl(url)||!Array.isArray(hints)||!hints.length||hints.length>256)return 0;
    const buttons=Array.from(document.querySelectorAll('main button[aria-expanded]')).filter(visible);
    const matches=new Map();
    for(const b of buttons){
      if(b.getAttribute('aria-expanded')!=='true')continue;
      const row=b.parentElement;
      if(!row||row.querySelectorAll('button').length!==1)continue;
      const links=Array.from(row.querySelectorAll('a[href]')).filter(a=>visible(a)&&readText(a)==='View Event'&&eventUrl(a.getAttribute('href')));
      if(links.length!==1)continue;
      if(typeof row.innerText!=='string')continue;
      const lines=row.innerText.split(/\n/).map(x=>x.trim().replaceAll(',',''));
      const field=k=>{const i=lines.indexOf(k);return i>=0&&i===lines.lastIndexOf(k)?lines[i+1]:null;};
      if(field('Order status')!=='Filled')continue;
      const fee=cents(field('Commission and fees')),cost=cents(field('Total cost'));
      const avg=cents(field('Avg filled price')),limit=cents(field('Limit price'));
      if([fee,cost,avg,limit].includes(null)||!avg||avg>limit)continue;
      const candidates=hints.filter(h=>lines[0]==='$'+h.target+' or above Limit Buy'
        &&lines[1]?.split(' · ')[0].toUpperCase()===h.side
        &&field('Event')==='Will the price of bitcoin be above $'+h.target+' at the end of time period '+h.window+'?'
        &&field('Submitted')===h.date.replace(',','')&&field('Filled quantity')===h.quantity+' of '+h.quantity
        &&limit===h.limit&&(h.price===null||h.price===limit||h.price===avg)&&cost===avg*h.quantity+fee);
      if(candidates.length===1)matches.set(candidates[0],(matches.get(candidates[0])||0)+1);
    }
    return [...matches.values()].filter(n=>n===1).length;
  }
  const api={isHistoryUrl,readRows,confirmationHints,corroborate};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  root.PredictHistory=api;
  if(typeof document!=='undefined'&&typeof chrome!=='undefined'&&isHistoryUrl(location.href)){
    chrome.runtime.onMessage.addListener((message,sender,reply)=>{
      if(sender.id!==chrome.runtime.id||message?.type!=='predictHistoryRead'||typeof message.requestId!=='string')return;
      const observedAt=Date.now();
      void chrome.runtime.sendMessage({type:'PREDICT_HISTORY_RESULT',requestId:message.requestId,observedAt,
        ...(message.confirmations?{corroborated:corroborate(document,location.href,message.confirmations)}:{}),
        rows:readRows(document,location.href,message.orderIds,observedAt)}).catch(()=>{});
      reply({acknowledged:true});
    });
  }
})(globalThis);
