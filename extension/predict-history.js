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
      const cell=matches.length===1?matches[0].nextElementSibling:null;
      return cell?.tagName==='DD'&&visible(cell)?cell:null;
    };
    const get=(...names)=>readText(field(...names));
    const links=new Set(Array.from(scope.querySelectorAll('a[href]')).filter(link=>visible(link)&&link.closest(orderScope)===scope).map(a=>eventUrl(a.getAttribute('href'))).filter(Boolean));
    if(links.size!==1||get('Order ID','Order number')!==brokerOrderId||get('Action')!=='Buy')return null;
    const [sourceUrl]=links;
    const side=get('Side')?.toUpperCase(),status=states.get(get('Status')),quantity=whole(get('Contracts','Quantity'));
    const limitCents=cents(get('Limit price','Limit Price')),filledQuantity=whole(get('Filled contracts','Filled quantity'));
    const remainingQuantity=whole(get('Remaining contracts','Remaining quantity')),feeField=get('Fees paid','Total fees');
    const feeCents=cents(feeField),stamp=field('Updated at');
    const datetime=stamp?.querySelector('time[datetime]')?.getAttribute('datetime')??readText(stamp);
    const sourceUpdatedAt=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(datetime??'')?Date.parse(datetime):NaN;
    if(!['YES','NO'].includes(side)||!status||!quantity||!limitCents||limitCents>=100||filledQuantity===null||remainingQuantity===null
      ||feeField!==undefined&&feeCents===null||!Number.isSafeInteger(sourceUpdatedAt)||sourceUpdatedAt>observedAt)return null;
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
  const api={isHistoryUrl,readRows};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  root.PredictHistory=api;
  if(typeof document!=='undefined'&&typeof chrome!=='undefined'&&isHistoryUrl(location.href)){
    chrome.runtime.onMessage.addListener((message,sender,reply)=>{
      if(sender.id!==chrome.runtime.id||message?.type!=='predictHistoryRead'||typeof message.requestId!=='string')return;
      const observedAt=Date.now();
      void chrome.runtime.sendMessage({type:'PREDICT_HISTORY_RESULT',requestId:message.requestId,observedAt,
        rows:readRows(document,location.href,message.orderIds,observedAt)}).catch(()=>{});
      reply({acknowledged:true});
    });
  }
})(globalThis);
