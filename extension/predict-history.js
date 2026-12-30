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
  const preciseDate=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/;
  function whole(value){
    return typeof value==='string'&&/^\d{1,7}$/.test(value)?Number(value):null;
  }
  function cents(value){
    const match=/^(?:(\d{1,9})(?:\.0+)?¢|\$(\d{1,7})(?:\.(\d{1,2}))?)$/.exec(value??'');
    return !match?null:match[1]!==undefined?Number(match[1]):Number(match[2])*100+Number((match[3]??'').padEnd(2,'0'));
  }
  function readSubmissionTime(cell,scope,fields){
    if(!cell)return null;
    const nodes=Array.from(cell.querySelectorAll('time[datetime]'));
    const [clock,...otherClocks]=nodes.filter(visible);
    if(nodes.length&&(!clock||otherClocks.length||clock.closest('dl')!==fields||clock.closest(orderScope)!==scope))return null;
    const value=clock?clock.getAttribute('datetime'):readText(cell);
    const exact=preciseDate.exec(value??'');
    if(exact){
      const wall=new Date(exact[1]+'Z');
      // Reject calendar rollover even when Date.parse accepts the input.
      return Number.isFinite(wall.getTime())&&wall.toISOString().slice(0,19)===exact[1]?Date.parse(value):null;
    }
    const stamp=fillStamp.exec(value??'');
    return stamp?.[4]&&stamp[6]?historicalTime(stamp):null;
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
    const sourceUpdatedAt=preciseDate.test(datetime??'')?Date.parse(datetime):NaN;
    if(!['YES','NO'].includes(side)||!status||!quantity||!limitCents||limitCents>=100||filledQuantity===null||remainingQuantity===null
      ||feeField!==undefined&&feeCents===null||!Number.isSafeInteger(sourceUpdatedAt)||sourceUpdatedAt>observedAt)return null;
    const row={brokerOrderId,sourceUrl,side,status,quantity,limitCents,filledQuantity,remainingQuantity,
      feeCents,feeUnit:feeCents===null?null:'cents',sourceUpdatedAt};
    const submittedAt=readSubmissionTime(field('Submitted at','Submitted'),scope,fields);
    if(Number.isSafeInteger(submittedAt)&&submittedAt<=sourceUpdatedAt)row.submittedAt=submittedAt;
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
  const eastern=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',
    year:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
  function windowTerms(start,end){
    const parts=stamp=>Object.fromEntries(eastern.formatToParts(stamp).map(p=>[p.type,p.value]));
    const clock=p=>p.hour+':'+p.minute+p.dayPeriod+' '+p.timeZoneName;
    const from=parts(start),to=parts(end),date=from.month+' '+from.day;
    return {date:date+', '+from.year,window:date+' - '+clock(from)+' to '+clock(to)};
  }
  function confirmationHints(observations){
    if(!Array.isArray(observations)||!observations.length)return [];
    return observations.slice(-256).flatMap(o=>{
      if(typeof o?.roundKey!=='string')return [];
      const start=Date.parse(o.marketWindow?.start),end=Date.parse(o.marketWindow?.end);
      const amount=o.roundKey.split('|').at(-1);
      const value=targetCents(amount);
      if(!value||end-start!==900000||start%900000||!['YES','NO'].includes(o.side)
        ||o.createdAt!==undefined&&(!Number.isSafeInteger(o.createdAt)||o.createdAt<start||o.createdAt>=end))return [];
      const target=(value/100).toFixed(2);
      return [{target,...windowTerms(start,end),
        side:o.side,quantity:o.quantity,limit:o.limitCents,price:o.priceCents??null,
        ...(o.createdAt===undefined?{}:{createdAt:o.createdAt})}];
    });
  }
  const compact=value=>value?.trim().replace(/\s+/g,' ');
  function hundredths(value){
    const match=/^(?:(\d{1,9})(?:\.(\d{1,2}))?¢|\$(\d{1,7})(?:\.(\d{1,4}))?)$/.exec(value);
    if(!match)return null;
    return match[1]!==undefined?Number(match[1])*100+Number((match[2]??'').padEnd(2,'0')):
      Number(match[3])*10000+Number((match[4]??'').padEnd(4,'0'));
  }
  function headerTerms(text,historical=false){
    const header=/^\$([\d,.]+) or above Limit (Buy|Sell) (Yes|No|YES|NO) · (?:\d+[smhdw]|Today|Yesterday|[A-Z][a-z]{2} \d{1,2}(?:, \d{4})?) ([+-])(\$[\d.]+) ([1-9]\d{0,6}) (contracts?) @(\d{1,2}(?:\.\d{1,2})?¢)$/.exec(text);
    if(!header)return null;
    const [,amount,action,side,sign,total,count,unit,average]=header;
    const target=targetCents(amount),cost=cents(total),quantity=Number(count),priceUnits=hundredths(average);
    if(!target||!priceUnits||!cost||unit!==('contract'+(quantity===1?'':'s')))return null;
    if(priceUnits%100&&(!historical||!/\.\d{2}¢$/.test(average)||!/\.\d{2}$/.test(total)))return null;
    if(action==='Buy'?sign!=='-'||cost*100<priceUnits*quantity:!historical||sign!=='+'||cost*100>priceUnits*quantity)return null;
    return {target,action:action.toUpperCase(),side:side.toUpperCase(),cost,quantity,price:priceUnits/100,priceUnits};
  }
  function dollars(value){
    return /^\$(?:0|[1-9]\d{0,6}|[1-9]\d{0,2}(?:,\d{3}){1,2})(?:\.\d{1,2})?$/.test(value)
      ?cents(value.replaceAll(',','')):null;
  }
  function payoutHeader(text){
    const header=/^\$([\d,.]+) or above Payout (Yes|No|YES|NO) · (?:\d+[smhdw]|Today|Yesterday|[A-Z][a-z]{2} \d{1,2}(?:, \d{4})?) (\+?)(\$[\d,.]+)$/.exec(text);
    if(!header)return null;
    const target=targetCents(header[1]),payoutCents=dollars(header[4]);
    if(!target||payoutCents===null||payoutCents%100||payoutCents&&!header[3])return null;
    return {target,action:'PAYOUT',side:header[2].toUpperCase(),payoutCents};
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
  const fillStamp=/^([A-Z][a-z]{2} \d{1,2}, \d{4})(?:, | at | · | )(\d{1,2}):(\d\d)(?::(\d\d))? ?([AP]M)(?: (UTC|[ECMP][DS]?T))?$/;
  function minuteMatcher([,date,hour,minute,,period,zone]){
    const format=new Intl.DateTimeFormat('en-US',{timeZone:zones[zone?.[0]],month:'short',day:'numeric',
      year:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
    return at=>{
      const p=Object.fromEntries(format.formatToParts(at).map(part=>[part.type,part.value]));
      return date===p.month+' '+p.day+', '+p.year&&hour===p.hour&&minute===p.minute&&period===p.dayPeriod
        &&(!zone||zone.length===2||zone===p.timeZoneName);
    };
  }
  function fillTimeMatches(value,createdAt,submitted,easternDate){
    const stamp=fillStamp.exec(compact(value));
    if(!stamp||!Number.isSafeInteger(createdAt)||submitted!==easternDate&&submitted!==stamp[1])return false;
    const matches=minuteMatcher(stamp),second=stamp[4];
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
  // A historical card has no dispatch time. A zone-less stamp must agree with
  // the local clock and the Eastern event window, including through fall-back.
  function historicalTime(stamp){
    if(!stamp)return null;
    const [,date,hour,minute,second='0',period,zone]=stamp;
    const [month,day,year]=date.split(/,? /);
    const monthIndex='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(month);
    if(monthIndex<0||Number(hour)<1||Number(hour)>12||Number(minute)>59||Number(second)>59)return null;
    const wall=Date.UTC(+year,monthIndex,+day,+hour%12+(period==='PM'?12:0),+minute,+second);
    const west={E:5,C:6,M:7,P:8}[zone?.[0]];
    const offsets=!zone?new Set([-1,1].map(day=>new Date(wall+day*86400000).getTimezoneOffset()/60)):
      zone==='UTC'?[0]:[west-1,west];
    const valid=Array.from(offsets,offset=>wall+offset*3600000).filter(minuteMatcher(stamp));
    return valid.length===1?valid[0]:null;
  }
  function eventLink(row){
    let eventHref=null;
    for(const link of row.querySelectorAll('a[href]')){
      if(!visible(link))continue;
      const href=link.getAttribute('href');
      if(readText(link)==='View Event'){
        if(eventHref||!eventUrl(href))return null;
        eventHref=href;
        continue;
      }
      try{
        const url=new URL(href);
        if(url.protocol!=='https:'||url.username||url.password||url.port
          ||!/(^|\.)(cftc\.gov|nfa\.futures\.org)$/.test(url.hostname))return null;
      }catch{return null;}
    }
    return eventHref;
  }
  function historicalSource(href,action){
    const match=/^(?:https:\/\/robinhood\.com)?(\/events\/[A-Za-z0-9-]+)(?:\?source=event_contract_(order|payout)&contract=([0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}))?$/.exec(href);
    if(!match||match[2]&&match[2]!== (action==='PAYOUT'?'payout':'order'))return null;
    return {sourceUrl:origin+match[1],...(match[3]?{contractId:match[3].toLowerCase()}:{})};
  }
  function settlementWindow(label,settledAt){
    const window=/^([A-Z][a-z]{2} \d{1,2}) - (\d{1,2}:\d\d[AP]M E[DS]T) to \d{1,2}:\d\d[AP]M E[DS]T$/.exec(label);
    if(!window)return null;
    const year=Number(eastern.formatToParts(settledAt).find(p=>p.type==='year').value);
    // Settlement may be on January 1 for the last quarter-hour of December 31.
    for(const candidate of [year,year-1]){
      const start=historicalTime(fillStamp.exec(window[1]+', '+candidate+' at '+window[2]));
      if(start===null||start%900000!==0)continue;
      const end=start+900000;
      if(end<=settledAt&&settledAt-end<=14*86400000&&windowTerms(start,end).window===label)
        return {start:new Date(start).toISOString(),end:new Date(end).toISOString()};
    }
    return null;
  }
  function payoutTerms({target,side,payoutCents},source,window,fields,observedAt){
    if(fields.size!==5)return null;
    const settledAt=historicalTime(fillStamp.exec(fields.get('Settlement time')));
    const settlementPriceCents=dollars(fields.get('Settlement price')),quantity=whole(fields.get('Quantity'));
    const loss=fields.has('Realized loss'),reported=fields.get(loss?'Realized loss':'Realized profit');
    if(settledAt===null||settledAt>observedAt||settlementPriceCents===null||!quantity
      ||String(quantity)!==fields.get('Quantity')||!reported)return null;
    const marketWindow=settlementWindow(window,settledAt);
    if(!marketWindow)return null;
    const record={...source,marketWindow,side,targetCents:target,quantity,settledAt,settlementPriceCents,payoutCents};
    const instrument=settlementPriceCents>100;
    if(!instrument&&settlementPriceCents!==0&&settlementPriceCents!==100)return null;
    const won=instrument?(settlementPriceCents>=target)===(side==='YES'):settlementPriceCents===100;
    // Earlier cards can show a signed loss under the generic profit label.
    const negative=loss||instrument&&/^[\u2212-]/.test(reported);
    const amount=dollars(instrument?reported.replace(/^[+\u2212-]/,''):reported);
    if(!amount||amount>100*quantity||negative===won||loss&&reported.startsWith('+')
      ||payoutCents!==(won?quantity*100:0))return null;
    // Legacy links omit the contract query. The realized amount still has
    // to agree with the matching fill before this can count as a result.
    record.reportedGrossCents=negative?-amount:amount;
    return record;
  }
  function historicalCard(button,header,observedAt){
    const row=button.parentElement;
    if(button.getAttribute('aria-expanded')!=='true'||row?.querySelectorAll('button').length!==1
      ||typeof row.innerText!=='string'||!row.innerText.startsWith(button.innerText))return null;
    return historicalTerms(header,row.innerText.slice(button.innerText.length),eventLink(row),observedAt);
  }
  function historicalHeader(value){
    const text=compact(value);
    return headerTerms(text,true)??payoutHeader(text);
  }
  function parseHistoricalEvidence(input,observedAt){
    if(!Number.isSafeInteger(observedAt)||observedAt<1||typeof input?.header!=='string'
      ||typeof input.body!=='string'||!Array.isArray(input.event)||input.event.length!==1)return null;
    const {header,body,event:[href]}=input;
    if(typeof href!=='string')return null;
    const terms=historicalHeader(header);
    if(!terms)return null;
    const text=body.startsWith(header)?body.slice(header.length):body;
    const record=historicalTerms(terms,text,href,observedAt);
    return record&&observedAt-(record.filledAt??record.settledAt)<=14*86400000?record:null;
  }
  const regulatoryFooter=[
    'Futures, options on futures, and cleared swaps trading is offered through Robinhood Derivatives, LLC, a registered futures commission merchant with the',
    'CFTC','and','NFA','Member.','View Event'
  ];
  function historicalTerms(header,body,href,observedAt){
    const source=historicalSource(href,header.action);
    if(!source)return null;
    const lines=body.split('\n').map(compact).filter(Boolean);
    const footer=lines.findIndex(line=>line.startsWith('Futures, options'));
    if(footer>=0){
      if(lines.length!==footer+regulatoryFooter.length||!regulatoryFooter.every((line,i)=>lines[footer+i]===line))return null;
      lines.length=footer;
    }
    if(lines.some(line=>/^\$[\d.,]+ or above (?:Limit (?:Buy|Sell)|Payout)\b/.test(line)))return null;
    const fields=new Map();
    for(let i=0;i<lines.length;i++){
      const key=lines[i];
      if(key==='View Event'||key==='CFTC'||key==='NFA'||/^Futures\b/.test(key))continue;
      if(fields.has(key)||i+1===lines.length)return null;
      fields.set(key,lines[++i]);
    }
    const get=(...labels)=>{
      const present=labels.filter(key=>fields.has(key));
      return !present.length?undefined:present.length===1?fields.get(present[0]):null;
    };
    const {target,action,side,quantity,price,priceUnits,cost}=header;
    const event=/^Will the price of bitcoin be above \$([\d.,]+) at the end of time period (.+)\?$/.exec(get('Event'));
    if(!event||targetCents(event[1])!==target)return null;
    if(action==='PAYOUT')return payoutTerms(header,source,event[2],fields,observedAt);
    const id=get('Order ID','Order number');
    if(id!==undefined&&!orderId(id))return null;
    const stamp=fillStamp.exec(get('Filled','Filled at'));
    const filledAt=historicalTime(stamp);
    if(filledAt===null||filledAt>observedAt)return null;
    const start=Math.floor(filledAt/900000)*900000,end=start+900000;
    const terms=windowTerms(start,end);
    if(event[2]!==terms.window||![terms.date,stamp[1]].includes(get('Submitted')))return null;
    const status=states.get(get('Order status','Status')),buy=action==='BUY';
    const fees=get('Commission and fees','Fees paid','Total fees'),average=get('Avg filled price');
    const feeUnits=hundredths(fees);
    const limitCents=cents(get('Limit price','Limit Price'));
    const total=buy?get('Total cost'):get('Total credit','Total proceeds');
    const opposite=buy?get('Total credit','Total proceeds'):get('Total cost');
    if(!['FILLED','SETTLED'].includes(status)||feeUnits===null||!limitCents||limitCents>=100
      ||(buy?price>limitCents:price<limitCents)||priceUnits!==hundredths(average)
      ||get('Filled quantity','Filled contracts')!==quantity+' of '+quantity
      ||opposite!==undefined||cents(total)!==cost||priceUnits*quantity+(buy?feeUnits:-feeUnits)!==cost*100)return null;
    if((priceUnits%100||feeUnits%100)&&(!fees.startsWith('$')||!average.startsWith('$')
      ||!fields.has('Commission and fees')||!/^\$\d+\.\d{2}$/.test(total)))return null;
    for(const [key,value] of [['Action',action],['Side',side],['Quantity',String(quantity)],['Contracts',String(quantity)],
      ['Remaining contracts','0'],['Remaining quantity','0']]){
      if(fields.has(key)&&fields.get(key).toUpperCase()!==value)return null;
    }
    const payout=get('Net payout'),netPayoutCents=cents(payout);
    if(status==='SETTLED'&&end>observedAt||payout!==undefined
      &&(!buy||status!=='SETTLED'||netPayoutCents===null||netPayoutCents>100*quantity))return null;
    return {brokerOrderId:id??null,...source,action,side,targetCents:target,
      marketWindow:{start:new Date(start).toISOString(),end:new Date(end).toISOString()},
      filledAt,...(stamp[4]==='00'?{exactMinute:true}:{}),
      quantity,filledQuantity:quantity,priceCents:price,limitCents,feeCents:feeUnits/100,
      debitCents:buy?cost:null,creditCents:buy?null:cost,status,netPayoutCents};
  }
  function historyCards(document){
    const cards=[];
    for(const button of document.querySelectorAll('main button[aria-expanded]')){
      if(!visible(button))continue;
      const text=compact(button.innerText),header=historicalHeader(text);
      if(header||/^\$[\d.,]+ or above (?:Limit (?:Buy|Sell)|Payout)\b/.test(text)
        &&!/\b(?:cancelled|canceled|transfer)\b/i.test(text))cards.push({button,header,row:button.parentElement,text});
    }
    return cards;
  }
  function scanHistory(cards,observedAt,selected=cards,includeOlder=false){
    const found=new Map(),ambiguous=new Set(),requested=new Set(selected);
    const settlementPrices=new Map();
    for(const card of cards){
      const {button,header}=card;
      if(button.getAttribute('aria-expanded')!=='true')continue;
      const record=header?historicalCard(button,header,observedAt):null;
      if(!record){
        const text=button.parentElement?.innerText??'';
        for(const match of text.matchAll(/^Order (?:ID|number)\s*\n\s*([A-Za-z0-9_:-]{1,120})\s*$/gm))ambiguous.add(match[1]);
        continue;
      }
      const settlement=record.settledAt===undefined?null:[record.sourceUrl,record.marketWindow.start,record.targetCents].join('|');
      if(settlement){
        const prior=settlementPrices.get(settlement);
        const instrument=record.settlementPriceCents>100?record.settlementPriceCents:null;
        const yes=instrument!==null?instrument>=record.targetCents:(record.settlementPriceCents===100)===(record.side==='YES');
        const conflict=prior===null||prior&&prior.yes!==yes||instrument&&prior?.instrument&&prior.instrument!==instrument;
        settlementPrices.set(settlement,conflict?null:{yes,instrument:instrument??prior?.instrument});
      }
      const key=settlement?settlement+'|'+record.side:record.brokerOrderId??
        [record.sourceUrl,record.filledAt,record.action,record.side,record.targetCents].join('|');
      const entry=found.get(key);
      if(!entry)found.set(key,{record,settlement,count:0});
      else if(!record.brokerOrderId||JSON.stringify(record)!==JSON.stringify(entry.record))ambiguous.add(key);
      if(requested.has(card))found.get(key).count++;
    }
    const historicalFills=[],historicalPayouts=[];
    const cutoff=observedAt-14*86400000;
    let unverified=selected.length,reachedCutoff=false,cutoffQuarter;
    for(const [key,{record,settlement,count}] of found){
      if(!count||ambiguous.has(key)||settlementPrices.get(settlement)===null)continue;
      unverified-=count;
      if((record.filledAt??record.settledAt)<cutoff){
        reachedCutoff=true;
        if(!includeOlder){
          if(!settlement&&Date.parse(record.marketWindow.end)>cutoff)cutoffQuarter=Date.parse(record.marketWindow.start);
          continue;
        }
      }
      if(settlement)historicalPayouts.push(record);
      else historicalFills.push(record);
    }
    return {historicalFills,historicalPayouts,unverified,reachedCutoff,...(cutoffQuarter===undefined?{}:{cutoffQuarter})};
  }
  function readHistoricalFills(document,url,observedAt){
    if(!isHistoryUrl(url)||!Number.isSafeInteger(observedAt)||observedAt<1)return [];
    return scanHistory(historyCards(document),observedAt).historicalFills;
  }
  function fillTerms(row,lines,header,h,index){
    if(!eventLink(row))return null;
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
  function disclosureLinks(button,expanded){
    const row=button.parentElement;
    if(!row.querySelector('a'))return true;
    // The site retains a collapsed zero-height sibling after the first read.
    // Only the original heading button is ever clicked, never a nested link.
    if(button.querySelector('a')||row.querySelector('a:not([href]), a[onclick], a[download]'))return false;
    const links=[...row.querySelectorAll('a[href]')];
    if(!links.length||links.length>3)return false;
    const details=button.nextElementSibling;
    if(!expanded&&(!details||details.getBoundingClientRect().height!==0
      ||getComputedStyle(details).overflowY!=='hidden'||!links.every(link=>details.contains(link))))return false;
    let views=0;
    for(const link of links){
      const href=link.getAttribute('href');
      if(readText(link)==='View Event'){
        if(!eventUrl(href)||++views>1)return false;
      }else{
        try{
          const url=new URL(href);
          if(url.protocol!=='https:'||url.username||url.password||url.port
            ||!(/^(?:www\.)?cftc\.gov$/.test(url.hostname)&&readText(link)==='CFTC'
            ||/^(?:www\.)?nfa\.futures\.org$/.test(url.hostname)&&readText(link)==='NFA'))return false;
        }catch{return false;}
      }
    }
    return views===1;
  }
  function disclosureOnly(button,expanded=false){
    const name=compact(button.innerText);
    return button.tagName==='BUTTON'&&button.isConnected&&!button.disabled&&!button.form
      &&button.getAttribute('aria-expanded')===String(expanded)&&[null,'button'].includes(button.getAttribute('type'))
      &&[null,'button'].includes(button.getAttribute('role'))
      &&['aria-label','title'].every(attr=>!button.getAttribute(attr)||compact(button.getAttribute(attr))===name)
      &&!button.closest('a, form, [href], [form], [formaction], [onclick], [command], [popovertarget], [role="link"], [aria-disabled="true"], [aria-hidden="true"], [aria-haspopup], [aria-labelledby], [inert]')
      &&button.parentElement.querySelectorAll('button').length===1
      &&!button.parentElement.querySelector('input, select, textarea, summary, [role="button"]:not(button), [role="link"]:not(a), [contenteditable]')
      &&disclosureLinks(button,expanded);
  }
  const api={isHistoryUrl,readRows,readHistoricalFills,parseHistoricalEvidence,confirmationHints,corroborate};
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
    const fromWorker=sender=>!sender.tab&&!sender.documentId&&sender.frameId===undefined
      &&(sender.url===undefined||sender.url===chrome.runtime.getURL('background.js'));
    async function disclose(button,read,settle){
      const row=button.parentElement,name=compact(button.innerText),focus=document.activeElement;
      const stillOpen=()=>untouched()&&focus===document.activeElement&&button.parentElement===row&&visible(button)
        &&compact(button.innerText)===name&&disclosureOnly(button,true);
      opened.add(button);
      opening=true;
      try{
        button.click();
        await Promise.resolve();
        if(settle)await settle(stillOpen);
        else{
          if(!/Total (?:cost|credit|proceeds)|Realized (?:profit|loss)/.test(button.parentElement?.innerText))
            await new Promise(resolve=>setTimeout(resolve,250));
          if(stillOpen())read();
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
    function pageBoundary(){
      const more=Array.from(document.querySelectorAll('main button, main a[href]')).some(node=>
        visible(node)&&/^(?:Load more|Show more|Next(?: page)?)$/i.test(compact(node.innerText)||node.getAttribute('aria-label')));
      if(more)return true;
      const end=Array.from(document.querySelectorAll('main [role="status"], main [aria-live]')).some(node=>
        visible(node)&&/^(?:No more transactions|End of history)\.?$/i.test(compact(node.innerText)));
      return end?false:null;
    }
    let continuation=null,missingHead=null;
    function samePrefix(before,after){
      return before.every(({button,row,text,header},i)=>button===after[i]?.button&&row===after[i].row
        &&(text===after[i].text||header&&JSON.stringify(header)===JSON.stringify(after[i].header)));
    }
    // Background tabs throttle timers. Observe DOM changes and use one
    // deadline per wait, including a final read when no mutation fires.
    async function waitForHistory(ready){
      if(ready())return;
      await new Promise(resolve=>{
        let observer;
        const timer=setTimeout(finish,900);
        function finish(){
          observer?.disconnect();
          clearTimeout(timer);
          resolve();
        }
        if(typeof MutationObserver==='function'){
          observer=new MutationObserver(()=>{if(ready())finish();});
          observer.observe(document,{childList:true,subtree:true,characterData:true,attributes:true});
        }
      });
    }
    async function appendHistory(cards,permitted){
      const scroll=document.scrollingElement;
      if(!scroll?.scrollTo||!permitted()||!scroll.clientHeight)return 'incomplete';
      const top=scroll.scrollTop,bottom=scroll.scrollHeight-scroll.clientHeight;
      if(!Number.isFinite(top)||!Number.isFinite(bottom)||bottom<top)return 'incomplete';
      let position;
      const ownsPosition=()=>permitted()&&document.scrollingElement===scroll&&scroll.scrollTop===position;
      opening=true;
      try{
        if(top!==bottom)scroll.scrollTo({top:bottom,behavior:'instant'});
        position=scroll.scrollTop;
        if(Math.abs(position-bottom)>=1)return 'incomplete';
        await waitForHistory(()=>!ownsPosition()||historyCards(document).length>cards.length||pageBoundary()===false);
        if(!ownsPosition())return 'blocked';
      }finally{
        try{if(top!==position&&ownsPosition())scroll.scrollTo({top,behavior:'instant'});}
        finally{opening=false;}
      }
      if(!permitted()||document.scrollingElement!==scroll||scroll.scrollTop!==top)return 'blocked';
      const after=historyCards(document);
      // A virtualized replacement or a prepended receipt invalidates the cursor.
      if(!samePrefix(cards,after))return 'changed';
      if(after.length>cards.length)return 'advanced';
      return pageBoundary()===false?'exhausted':'incomplete';
    }
    async function collectHistorical(message,sender){
      const {requestId,historyCursor:cursor,expandHistorical:expand}=message;
      const valid=fromWorker(sender)&&location.href===page&&!opening
        &&Array.isArray(message.orderIds)&&!message.orderIds.length
        &&(!expand||expand===true&&Number.isSafeInteger(cursor)&&cursor>=0);
      const focus=document.activeElement;
      const permitted=()=>page===origin+historyPath+'?type=eventContracts'&&document.readyState==='complete'
        &&untouched()&&focus===document.activeElement;
      let cards=valid?historyCards(document):[];
      if(valid&&expand&&cursor===0&&!cards.length&&permitted()){
        opening=true;
        try{await waitForHistory(()=>!permitted()||historyCards(document).length>0);}
        finally{opening=false;}
        cards=historyCards(document);
      }
      let changed=valid&&expand&&cursor>0&&(message.previousHistoryRequest!==undefined||message.includeOlder===true)
        &&(!continuation||message.previousHistoryRequest!==continuation.requestId||cursor!==continuation.cursor
          ||!samePrefix(continuation.cards,cards));
      if(valid&&expand&&!changed&&cursor>0&&cursor===cards.length&&continuation?.waiting&&permitted()){
        opening=true;
        try{await waitForHistory(()=>!permitted()||historyCards(document).length!==cursor||pageBoundary()===false);}
        finally{opening=false;}
        cards=historyCards(document);
        changed=!samePrefix(continuation.cards,cards);
      }
      const selected=expand?cards.slice(cursor,cursor+1):cards;
      const extended=valid&&expand===true&&message.includeOlder===true;
      if(extended&&missingHead&&cards.some(card=>samePrefix([missingHead],[card])))missingHead=null;
      const head=extended&&(cursor?continuation?.cards[0]:cards[0]);
      let result,observedAt=Date.now();
      const read=()=>{
        observedAt=Date.now();
        result=scanHistory(cards,observedAt,selected,expand===true&&message.includeOlder===true);
      };
      const button=selected[0]?.button;
      const settle=async stillOpen=>{
        await waitForHistory(()=>{
          if(!permitted()||!button.isConnected||button.parentElement!==selected[0].row
            ||compact(button.innerText)!==selected[0].text)return true;
          return stillOpen()&&!!historicalCard(button,selected[0].header,Date.now());
        });
        if(permitted()&&stillOpen())read();
      };
      if(!expand)read();
      else if(!changed&&!(extended&&missingHead)&&button&&selected[0].header&&permitted()){
        if(button.getAttribute('aria-expanded')==='true'){
          opening=true;
          try{await settle(()=>button.getAttribute('aria-expanded')==='true'&&visible(button)
            &&button.parentElement===selected[0].row&&compact(button.innerText)===selected[0].text);}
          finally{opening=false;}
        }
        else if(!opened.has(button)&&disclosureOnly(button)&&compact(button.parentElement.innerText)===compact(button.innerText))
          await disclose(button,read,settle);
      }
      let pagination='incomplete',hasMore=null,retryCursor=false;
      if(!valid||location.href!==page||expand&&!permitted())pagination='blocked';
      else if(extended&&missingHead)pagination='incomplete';
      else if(changed)pagination='changed';
      else{
        const current=expand?historyCards(document):cards;
        hasMore=pageBoundary();
        if(expand&&!samePrefix(cards,current))pagination='changed';
        else if(expand&&button&&cursor+1<current.length)pagination='rendered';
        else if(hasMore===false)pagination='exhausted';
        else if(expand&&button&&selected[0].header&&hasMore===null&&!opened.has(button)
          &&button.getAttribute('aria-expanded')==='false'&&disclosureOnly(button)
          &&!document.querySelectorAll('main button[aria-expanded="true"]').length){
          pagination=await appendHistory(current,permitted);
          hasMore=pagination==='advanced'?true:pagination==='exhausted'?false:null;
        }
        if(extended&&button&&pagination==='incomplete'&&result)pagination='waiting';
        if(expand&&['rendered','advanced','waiting'].includes(pagination)){
          const next=pagination==='advanced'?historyCards(document):current;
          continuation={requestId,cursor:cursor+1,cards:next,waiting:pagination==='waiting'};
        }else if(extended&&pagination==='incomplete'&&!button&&cursor===current.length
          &&continuation?.waiting&&!continuation.retried){
          // One later refresh may pick up a slow append without replaying the last disclosure.
          retryCursor=true;
          continuation={requestId,cursor,cards:current,waiting:true,retried:true};
        }else if(expand){
          continuation=null;
        }
      }
      // Losing the first card can leave only the virtualized tail visible.
      // Never restart there and mistake its end marker for full coverage.
      if(pagination==='changed'&&head&&!historyCards(document).some(card=>samePrefix([head],[card]))){
        missingHead=head;
        continuation=null;
        pagination='incomplete';
        hasMore=null;
      }
      if(pagination==='blocked')result=null;
      if(pagination==='changed')result={unverified:message.includeOlder===true?0:selected.length};
      const {historicalFills=[],historicalPayouts=[],unverified=selected.length,reachedCutoff=false}=result??{};
      const historyPage={nextCursor:['rendered','advanced','waiting'].includes(pagination)?cursor+1:null,hasMore,pagination,
        unverified,reachedCutoff,complete:false,...(retryCursor?{retryCursor}:{}),...(result?.cutoffQuarter!==undefined?{cutoffQuarter:result.cutoffQuarter}:{})};
      await chrome.runtime.sendMessage({type:'PREDICT_HISTORY_RESULT',requestId,rows:[],observedAt,historicalFills,historicalPayouts,historyPage});
    }
    async function collect(message,sender){
      if(message.readHistoricalFills===true)return collectHistorical(message,sender);
      const {confirmations,orderIds,requestId}=message;
      const known=message.knownHints??[];
      const valid=Array.isArray(known)&&known.length<=256
        &&(confirmations===undefined||Array.isArray(confirmations)&&confirmations.length<=256);
      const hints=valid?[...(confirmations??[]),...known]:[];
      let rows,observedAt;
      let {button,matches}=compare(document,location.href,hints,b=>!opened.has(b)&&disclosureOnly(b),previous);
      if(button&&message.expandMatching===true&&!opening&&!opened.has(button)
        &&Array.isArray(orderIds)&&orderIds.length<=256&&orderIds.every(orderId)
        &&fromWorker(sender)&&disclosureOnly(button)&&untouched()){
        previous=button;
        matches=[];
        await disclose(button,()=>{
          matches=compare(document,page,hints).matches;
          if(orderIds.length){
            observedAt=Date.now();
            rows=readRows(document,page,orderIds,observedAt);
          }
        });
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
