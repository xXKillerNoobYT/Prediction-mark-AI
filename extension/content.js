'use strict';

const visible = element => !!element.getClientRects().length;
const text = element => (element?.innerText || '').trim().replace(/\s+/g, ' ');
const exact = (selector, value) => [...document.querySelectorAll(selector)]
  .filter(element => visible(element) && text(element) === value);
let hubTabClicked = false;
let attemptedDiscoveryKey=null;
let recoveryAttemptCount = 0;
const observerDocumentId=globalThis.crypto?.randomUUID?.()||String(Date.now());
const collectorRoute=()=>location.pathname+(location.search||'');
const discoveryKey=href=>[observerDocumentId,collectorRoute(),new URL(href,location.origin).href].join('|');
let navigationStartedAt=Date.now(),navigationPending=false,lastCollectorRoute=collectorRoute();
function beginCollectorNavigation(){navigationStartedAt=Date.now();navigationPending=true;}
let firstMarketRead=true;
function marketPageSettling(recovery){
  if(location.pathname==='/crypto/BTC')return false;
  const route=collectorRoute();
  if(route!==lastCollectorRoute){
    lastCollectorRoute=route;hubTabClicked=false;attemptedDiscoveryKey=null;beginCollectorNavigation();
  }else if(firstMarketRead&&recovery){
    // A replacement document has a new content script. Measure from its load,
    // even when the previous page already finished its own five-second wait.
    navigationPending=true;
  }
  firstMarketRead=false;
  return navigationPending&&Date.now()-navigationStartedAt<CollectorPolicy.pageWaitMs;
}
const trackSource=globalThis.Acquisition?.createSourceTracker()||((key,value,now)=>({lastReadAt:new Date(now).toISOString(),lastSourceUpdateAt:null,sourceStatus:value==null?'missing':'unknown'}));
let liveEnvironment={},liveTabId=null,liveSequence=0,liveExecutionBook=null;
let pendingOrderCommand=null;
const ticketAdapter=globalThis.Ticket?.create({document,location,documentId:globalThis.crypto?.randomUUID?.()||String(Date.now()),
  readPublic:()=>liveEnvironment,readExecutionBook:()=>liveExecutionBook});
const liveSync=ticketAdapter&&globalThis.LiveSync?.create({read:()=>ticketAdapter.read(liveTabId),write:ticketAdapter.write});
const orderController=ticketAdapter&&globalThis.OrderController?.create({adapter:ticketAdapter,readExecutionBook:()=>liveExecutionBook});
function privateReply(){
  const reconciled=orderController?.reconcile(liveTabId),snapshot=ticketAdapter.read(liveTabId);
  if(!reconciled)return {snapshot,status:liveSync.status()};
  const {snapshot:account,...order}=reconciled;
  return {snapshot:{...snapshot,...account,binding:{...snapshot.binding,...account.binding},ticket:snapshot.ticket},status:liveSync.status(),order};
}
if(liveSync){
  for(const event of ['input','change'])document.addEventListener(event,e=>{
    if(!ticketAdapter.isWriting()&&ticketAdapter.owns(e.target)){
      liveSync.pause('manual_edit');orderController?.pause('manual_edit');
      void chrome.runtime.sendMessage({type:'autoIntervention'}).catch(()=>{});
    }
  },true);
  document.addEventListener('click',e=>{
    const button=e.target.closest?.('button, [role="button"], [role="combobox"]');
    if(button&&!ticketAdapter.isWriting()&&ticketAdapter.owns(button)){
      orderController?.pause('manual_action');void chrome.runtime.sendMessage({type:'autoIntervention'}).catch(()=>{});
    }
    if(button&&ticketAdapter.owns(button)&&/^(Review order|Close all|Closeall|Submit|Place order|Confirm|Buy Yes|Buy No|Buy more|Close)$/i.test(text(button)))liveSync.pause('review_or_action_transition');
  },true);
  if(typeof MutationObserver==='function')new MutationObserver(()=>liveSync.inspect()).observe(document.documentElement,{subtree:true,childList:true,attributes:true});
}
function reportDiagnostics(value, plannedAction = 'NONE', attemptedAction = 'NONE') {
  if (!value) return;
  try {
    void chrome.runtime.sendMessage({type:'collectorDiagnostics',at:new Date().toISOString(),...value,
      plannedAction,attemptedAction,recoveryAttemptCount}).catch(()=>{});
  } catch {}
}

function btcCategoryDestination(link) {
  try {
    const url=new URL(link.href,location.origin),categories=url.searchParams.getAll('category');
    if(url.origin!==location.origin||url.pathname!=='/prediction-markets'||url.username||url.password||url.hash
      ||categories.length!==1||!categories[0].trim()||categories[0]!==categories[0].trim()
      ||[...url.searchParams.keys()].some(key=>key!=='category')
      ||categories[0]===new URL(location.href).searchParams.get('category'))return null;
    return url.href;
  } catch { return null; }
}

// Only inspect the editable buy form. A chart, order summary or history row can
// repeat the same side, strike and quote while referring to a different action.
function nativeEntryQuote(observation,at){
  const shown=node=>visible(node)&&!node.closest('[hidden],[inert],[aria-hidden="true"]')
    &&(!node.checkVisibility||node.checkVisibility({visibilityProperty:true,opacityProperty:true}));
  const controls=(node,selector)=>Array.from(node.querySelectorAll(selector)).filter(shown);
  const review=controls(document,'form button, form [role="button"]').filter(node=>text(node)==='Review order');
  if(review.length!==1)return null;
  const form=review[0].closest('form');
  if(!form||form.closest('[aria-disabled="true"],[disabled]'))return null;
  const section=form.closest('section, [role="region"]');
  const unrelated=/^(?:History|Your orders|Your positions|Order Summary|Review order|Chart)$/i;
  if(section&&unrelated.test(section.getAttribute('aria-label')||text(section.querySelector('h2, h3, [role="heading"]'))))return null;
  if(controls(form,'h2, h3, [role="heading"]').some(node=>unrelated.test(text(node))))return null;
  const buttons=controls(form,'button, [role="button"], [role="tab"]');
  if(buttons.some(node=>/^(Buy|Sell|Buy more|Close|Edit|Submit|Place order|Confirm|Done)$/i.test(text(node))))return null;
  const selectors=buttons.filter(node=>/^Buy (Yes|No)$/.test(text(node)));
  if(selectors.length!==2||new Set(selectors.map(text)).size!==2
    ||selectors.some(node=>node.closest('[disabled],[aria-disabled="true"]')))return null;
  const selected=selectors.filter(node=>['aria-selected','aria-pressed'].some(attr=>node.getAttribute(attr)==='true'));

  const titles=controls(form,'header, h2, h3, [role="heading"], span, div, p').filter(node=>
    /^(Yes|No) · \$[\d,.]+ (or above|or below)$/.test(text(node)));
  const nested=new Set(titles.map(node=>node.parentElement));
  const unique=titles.filter(node=>!nested.has(node));
  if(unique.length!==1)return null;
  const heading=text(unique[0]);
  if(selected.length>1||selected.length===1&&!heading.startsWith(text(selected[0]).slice(4)+' · '))return null;

  function fieldNames(input){
    if(input.form!==form)return null;
    const ids=(input.getAttribute('aria-labelledby')||'').trim().split(/\s+/).filter(Boolean);
    const referenced=ids.map(id=>document.getElementById(id)),labels=Array.from(input.labels||[]);
    if(new Set(ids).size!==ids.length||ids.some(id=>document.querySelectorAll('#'+CSS.escape(id)).length!==1)
      ||[...referenced,...labels].some(node=>!node||!form.contains(node)||!shown(node)))return null;
    const rendered=[referenced.map(text).join(' '),labels.map(text).join(' ')].filter(Boolean);
    return {rendered,all:[...rendered,(input.getAttribute('aria-label')||'').trim()].filter(Boolean)};
  }
  const inputs=controls(form,'input').filter(input=>!input.readOnly&&!input.closest('[disabled],[aria-disabled="true"]'));
  const fields=inputs.map(fieldNames);
  if(fields.some(names=>!names))return null;
  const contracts=/^Contracts(?: \d+ available)?$/i;
  const quantity=fields.filter(names=>names.all.some(name=>contracts.test(name)));
  if(quantity.length!==1||!quantity[0].all.every(name=>contracts.test(name)))return null;
  const prices=fields.filter(names=>names.all.some(name=>/^Limit Price/i.test(name)));
  if(prices.length!==1)return null;
  const quoted=/^Limit Price(?: \([¢$]\))?\s*Bid\s+(\d+(?:\.\d+)?)¢\s*·\s*Ask\s+(\d+(?:\.\d+)?)¢$/i;
  const match=prices[0].rendered.map(name=>quoted.exec(name)).find(Boolean);
  if(!match||!prices[0].all.every(name=>{
    if(/^Limit Price(?: \([¢$]\))?$/i.test(name))return true;
    const other=quoted.exec(name);
    return other&&Number(other[1])===Number(match[1])&&Number(other[2])===Number(match[2]);
  }))return null;
  const pair=Market.quoteValues(heading,Number(match[1]),Number(match[2]));
  if(!pair||pair.threshold!==observation.terms.threshold)return null;
  return {...pair,observedAt:new Date(at).toISOString(),provenance:'visible-dom'};
}

function sanitizeBook(observation,feed,selectedSide,witness=null,maxAgeMs=4999){
  const evidence={...feed.evidence,validatedAt:feed.sourceHealth.lastReadAt};
  return PublicRecords.sanitizeObservation({...observation,observedAt:feed.sourceHealth.lastReadAt,
    sourceHealth:feed.sourceHealth,exchangeContractId:feed.exchangeContractId,selectedSide,
    pairs:feed.pairs.map(pair=>({...pair,quoteEvidence:witness&&pair.side===witness.side?{...evidence,nativeTicketQuote:witness}:evidence}))},maxAgeMs);
}

function captureVerifiedBook(observation,feed,at,split=false,maxAgeMs=4999){
  if(feed.evidence.kind!=='companion-public-book'||feed.evidence.quoteState!=='inactive')
    return sanitizeBook(observation,feed,observation.selectedSide,null,maxAgeMs);
  const publicSplit=split?sanitizeBook(observation,feed,null,null,maxAgeMs):null;
  try{
    const proof=split?ticketAdapter?.readPublicQuote?.(publicSplit):null;
    const direct=split?(proof&&{...proof,threshold:observation.terms.threshold,condition:'or above',
      observedAt:new Date(at).toISOString(),provenance:'visible-dom'}):nativeEntryQuote(observation,at);
    const quoted=direct&&feed.pairs.find(pair=>pair.side===direct.side);
    if(quoted&&direct.condition===quoted.condition&&direct.bid===quoted.bid&&direct.ask===quoted.ask){
      const page=globalThis.PublicQuoteBridge?.read({...observation,pairs:[direct]},at,feed);
      let agrees=true;
      if(page?.status==='verified'){
        const candidate=page.evidence,network=feed.evidence;
        const same=['roundKey','sourceUrl','eventId','instrumentId','symbol'].every(key=>candidate[key]===network[key]);
        const nonconflicting=feed.pairs.every(pair=>page.pairs.some(other=>other.side===pair.side&&other.condition===pair.condition
          &&other.threshold===pair.threshold&&['bid','ask'].every(key=>pair[key]===null||other[key]===pair[key])));
        const current=page.pairs.some(pair=>pair.side===direct.side&&pair.bid===direct.bid&&pair.ask===direct.ask);
        agrees=same&&nonconflicting&&current&&candidate.kind==='public-marketdata'&&candidate.quoteState==='active'
          &&candidate.domCorroboratedSide===direct.side;
        const nonregressing=['sourceUpdatedAt','bidVenueTimestamp','askVenueTimestamp'].every(key=>
          network[key]==null||Date.parse(candidate[key])>=Date.parse(network[key]));
        if(split)agrees=agrees&&nonregressing;
        else if(agrees&&nonregressing){
          const record=sanitizeBook(observation,page,direct.side);
          if(!record.conflicts.length&&record.pairs.length===2&&record.pairs.every(pair=>pair.provenance==='page-public-feed'))return record;
          agrees=false;
        }
      }else agrees=!page||page.status==='unavailable'&&(['metadata_not_matched','quote_missing','quote_stale'].includes(page.reason)
        ||page.reason==='quote_identity_or_state'&&page.matchingInactiveBook===true);
      if(agrees){
        const witness={side:direct.side,bid:direct.bid,ask:direct.ask,observedAt:direct.observedAt,
          roundKey:feed.evidence.roundKey,instrumentId:feed.evidence.instrumentId};
        return sanitizeBook(observation,feed,split?null:direct.side,witness,maxAgeMs);
      }
    }
  }catch{ /* An unavailable native ticket or page cache still leaves both network quotes observable. */ }
  return publicSplit||sanitizeBook(observation,feed,observation.selectedSide,null,maxAgeMs);
}

// The range and the market heading are separated by a changing countdown.
// Validate the public summary independently of all direction buttons and prices.
function splitSummaryConflict(nodes,heading,title,terms,book){
  const publicNode=node=>!node.closest('form, [hidden], [inert], [aria-hidden="true"]');
  const visibleText=nodes.filter(node=>!node.children.length&&text(node)&&publicNode(node));
  const labels=visibleText.map(text);
  const ranges=labels.filter(value=>/^\d{1,2}:\d{2}(?: [AP]M)?[–-]\d{1,2}:\d{2} [AP]M (?:EST|EDT)$/.test(value));
  if(ranges.length!==1)return ranges.length?'range_multiple':'range_missing';
  if(title!=='BTC 15 min · '+ranges[0])return 'range_mismatch';
  if(nodes.indexOf(visibleText[labels.indexOf(ranges[0])])>=nodes.indexOf(heading))return 'range_order';
  const summary=labels.join(' ');
  const targets=[...summary.matchAll(/\bTarget price:?\s+\$([\d,.]+)/g)];
  const sources=[...summary.matchAll(/\bSource:\s*(\S+)/g)];
  // A raw text label beside a link isn't represented among element leaves.
  const linked=nodes.filter(node=>node.children.length&&Array.from(node.childNodes||[])
    .some(child=>child.nodeType===3&&/^\s*Source:/.test(child.textContent))&&publicNode(node));
  const sourceCount=sources.length+linked.length;
  if(sourceCount!==1)return sourceCount?'source_multiple':'source_missing';
  if(linked.length){
    const [parent]=linked,[link]=parent.children;
    if(parent.children.length!==1||link.tagName!=='A'||!/^Source:\s*BRTI$/.test(text(parent))
      ||text(link)!=='BRTI'||!visible(link)||!publicNode(link)
      ||link.checkVisibility&&!link.checkVisibility({visibilityProperty:true,opacityProperty:true}))return 'source_link';
  }
  const cards=[...summary.matchAll(/\$([\d,.]+) or (above|below)\b/g)];
  if(!targets.length)return 'target_missing';
  if(targets.some(match=>Market.normalizeThreshold(match[1])!==terms.threshold))return 'target_mismatch';
  if(sources.some(match=>match[1]!=='BRTI'))return 'source_mismatch';
  if(!cards.length)return 'card_missing';
  if(cards.length>1){
    // Two renderings can describe one instrument. Only defer to readNetwork
    // when the entire event has one contract and the public selector agrees.
    const event=book?.status==='fresh'&&Array.isArray(book.records)&&book.records.find(r=>r?.type==='event')?.value;
    const contract=event?.eventContracts?.length===1&&event.eventContracts[0];
    if(!contract||cards.length!==2||cards.some(c=>c[0]!==contract.displayShortName||c[2]!=='above'
      ||Market.normalizeThreshold(c[1])!==terms.threshold))return 'card_multiple';
    const leaves=visibleText.filter(node=>text(node)===contract.displayShortName);
    const main=heading.closest('main'),tabs=leaves.map(node=>node.closest('[role="tab"]'));
    if(!main||leaves.length!==2||tabs.some(tab=>!tab||tab.closest('main')!==main
      ||!(heading.compareDocumentPosition(tab)&Node.DOCUMENT_POSITION_FOLLOWING)
      ||tab.parentElement!==tabs[0].parentElement||text(tab)!==text(tabs[0])
      ||tab.closest('a, form, [role="tooltip"], [role="dialog"]')))return 'card_multiple';
    for(const leaf of leaves){
      for(let node=leaf;node&&node!==main;node=node.parentElement){
        if(node.checkVisibility&&!node.checkVisibility({visibilityProperty:true,opacityProperty:true}))return 'card_multiple';
        if(node.hasAttribute('aria-labelledby')||node.hasAttribute('aria-label')
          &&![contract.displayShortName,text(node)].includes(node.getAttribute('aria-label')))return 'card_multiple';
        for(const key of ['data-contract-id','data-event-contract-id','data-instrument-id','data-event-id']){
          if(node.hasAttribute(key)&&node.getAttribute(key)!==(key==='data-event-id'?event.id:contract.id))return 'card_multiple';
        }
      }
    }
    return 'book_required';
  }
  if(cards[0][2]!=='above')return 'card_condition';
  return Market.normalizeThreshold(cards[0][1])===terms.threshold?null:'card_target';
}

// An unlabeled value needs the entire heading, price, target, source sequence.
function displayedIndex(heading,terms,animatedOnly=false){
  const missing={status:'missing'},ambiguous={status:'ambiguous'};
  const main=heading.closest('main');
  if(!main)return missing;
  const shown=node=>node&&visible(node)&&!node.closest('form, button, [role="button"], [role="tooltip"], [role="tab"], [role="dialog"], [data-testid="PortfolioValue"], [hidden], [inert], [aria-hidden="true"]')
    &&node.checkVisibility?.({visibilityProperty:true,opacityProperty:true});
  const usd=/^\$(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2})\.\d{2}$/;
  const observed=value=>({status:'observed',usd:Number(value.slice(1).replaceAll(',',''))});
  const matchingSummary=(target,source)=>{
    if(!shown(target)||!shown(source)
      ||[target,source].some(node=>Array.from(node.querySelectorAll('*')).some(child=>child.textContent.trim()&&!shown(child)))
      ||!/^Source:\s*BRTI$/.test(text(source)))return false;
    const strike=/^Target price:?\s*\$([\d,.]+)$/.exec(text(target));
    return !!strike&&Market.normalizeThreshold(strike[1])===terms.threshold;
  };
  const labels=[...main.querySelectorAll('span,div,p,dt,strong')].filter(node=>!node.children.length
    &&/^Current (?:(?:BTC|BRTI) )?price:?$/.test(text(node))&&shown(node));
  if(labels.length>1)return ambiguous;
  const label=labels[0];
  let row,amount,target,source;
  if(label){
    if(animatedOnly)return ambiguous;
    row=label.parentElement;
    amount=label.nextElementSibling;
    target=row.nextElementSibling;
    source=target?.nextElementSibling;
    if(!shown(amount)||row.children.length!==2||amount.children.length||row.querySelector('input,button,a,select')
      ||text(row).replace(/\s/g,'')!==(text(label)+text(amount)).replace(/\s/g,''))return ambiguous;
  }else{
    const anchor=heading.closest('header')||heading;
    if(!main.contains(anchor)||!shown(heading)||!shown(anchor))return missing;
    const first=anchor.nextElementSibling;
    const animated=first?.firstElementChild;
    if(animated?.matches('span[aria-atomic],span[aria-live]')){
      if(anchor!==heading||heading.tagName!=='H2'||!first.matches('span')||first.children.length!==1
        ||!shown(first)||!shown(animated)||!animated.matches('[aria-atomic="true"][aria-live="off"][aria-label]')
        ||first.closest('[role],[tabindex],[contenteditable],[title],[aria-labelledby],[aria-describedby],[aria-label]')
        ||animated.children.length!==1)return ambiguous;
      const priceLabel=animated.getAttribute('aria-label');
      const display=animated.firstElementChild;
      const [layers,roll]=display.children;
      if(!usd.test(priceLabel)||!display.matches('div[aria-hidden="true"]')||display.children.length!==2
        ||!layers.matches('div:not([aria-hidden])')||layers.children.length!==2
        ||!roll.matches('div[aria-hidden="true"]')||roll.children.length!==1
        ||display.querySelector(':not(div,span),[aria-label],[role],[tabindex],[contenteditable],[title],[aria-labelledby],[aria-describedby],[data-testid="PortfolioValue"]'))return ambiguous;
      const [front,back]=layers.children;
      for(const layer of [front,back]){
        const digits=layer.firstElementChild;
        if(!layer.matches('div')||layer.children.length!==1||!digits.matches('div')
          ||digits.children.length!==priceLabel.length||layer.textContent.trim()!==priceLabel
          ||Array.from(digits.children).some((digit,i)=>!digit.matches('span:not([aria-hidden])')
            ||digit.children.length||digit.textContent!==priceLabel[i]
            ||layer===front&&!digit.checkVisibility?.({visibilityProperty:true,opacityProperty:true})))return ambiguous;
      }
      // The accessibility label supplies the value. Only the visible copy corroborates it.
      if(text(front).replace(/\s/g,'')!==priceLabel||text(back)!=='')return ambiguous;
      const summary=first.nextElementSibling;
      if(!summary?.matches('div')||summary.children.length!==2||summary.nextElementSibling)return ambiguous;
      const [target,source]=summary.children;
      if(!target.matches('div')||target.children.length!==2||!Array.from(target.children).every(node=>node.matches('span'))
        ||!source.matches('span')||source.children.length!==1
        ||!source.firstElementChild.matches('a[href="https://www.cfbenchmarks.com/data/indices/BRTI"]')
        ||!matchingSummary(target,source))return ambiguous;
      for(const node of [first,animated,display,layers,summary]){
        if(Array.from(node.childNodes).some(child=>child.nodeType===3&&child.textContent.trim()))return ambiguous;
      }
      for(const node of [first,summary]){
        for(let prev=node.previousSibling;prev&&prev.nodeType!==1;prev=prev.previousSibling){
          if(prev.nodeType===3&&prev.textContent.trim())return ambiguous;
        }
      }
      return observed(priceLabel);
    }
    if(animatedOnly)return missing;
    if(!shown(first)||!text(first).startsWith('$'))return missing;
    const neutral=node=>shown(node)&&node.matches('div,span,p,strong')
      &&!node.matches('[role]:not([role="group"]),[tabindex],[contenteditable],[title],[aria-labelledby],[aria-describedby]');
    // Unwrap only a contiguous chart summary. Never search past a competing row.
    const rows=[];
    const collect=(node,depth)=>{
      const contents=text(node);
      if(!contents.includes('Target price')||(!contents.startsWith('$')&&!contents.includes('Source:'))){
        rows.push(node);
        return rows.length<=3;
      }
      if(depth>=4||!neutral(node)||node.hasAttribute('aria-label')||!node.children.length||node.children.length>3
        ||Array.from(node.childNodes).some(child=>child.nodeType===3&&child.textContent.trim()))return false;
      return Array.from(node.children).every(child=>collect(child,depth+1));
    };
    for(let node=first;node&&rows.length<3;node=node.nextElementSibling){
      for(let prev=node.previousSibling;prev&&prev.nodeType!==1;prev=prev.previousSibling){
        if(prev.nodeType===3&&prev.textContent.trim())return ambiguous;
      }
      if(!collect(node,0))return ambiguous;
    }
    [row,target,source]=rows;
    const plain=node=>neutral(node)&&node.textContent.trim()===text(node)
      &&(!node.hasAttribute('aria-label')||(text(node)===text(row)&&node.getAttribute('aria-label').trim()===text(node)));
    if(!plain(row))return ambiguous;
    amount=row;
    // Transparent formatting may wrap one price. Never join numeric fragments.
    for(let depth=0;depth<6&&amount.children.length===1;depth++){
      amount=amount.firstElementChild;
      if(!plain(amount)||text(amount)!==text(row))return ambiguous;
    }
    if(amount.children.length){
      const [currency,value]=amount.children;
      if(amount.children.length!==2||currency.children.length||value.children.length
        ||!plain(currency)||!plain(value)||text(currency)!=='$'||text(amount)!=='$'+text(value))return ambiguous;
    }
  }
  if(!shown(row)||!(heading.compareDocumentPosition(row)&Node.DOCUMENT_POSITION_FOLLOWING)
    ||!matchingSummary(target,source))return ambiguous;
  const value=text(amount);
  if(!usd.test(value)
    ||label&&[row,label,amount].some(node=>node.hasAttribute('aria-label')||node.hasAttribute('aria-labelledby')))return ambiguous;
  return observed(value);
}

// Cold tab probes have no network response. Check the Eastern closing date
// including midnight. Warm observations still require exact published metadata.
function closingSlug(window){
  const format=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',
    year:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
  const parts=at=>Object.fromEntries(format.formatToParts(Date.parse(at)).map(p=>[p.type,p.value]));
  const start=parts(window.start),end=parts(window.end);
  return ['btc-15-min',start.hour,start.minute,start.dayPeriod,end.hour,end.minute,end.dayPeriod,
    end.timeZoneName,end.month,end.day,end.year].join('-').toLowerCase();
}

async function inspect(recovery=null,emitDiagnostics=true,network=null,probe=false) {
  const observationMaxAge=network?.intervalSeconds===undefined?4999:PublicRecords.observationFreshnessMs(network.intervalSeconds);
  const sourceScope=network?.generation||'local';
  const diagnostics={sourceUrl:location.origin+location.pathname,windowStart:null,windowEnd:null,
    titleRecognized:false,windowVerified:false,termsVerified:false,observedSideCount:null,
    pairedQuoteCount:null,currentControlCount:null,selectedSide:null,discoveryCandidateCount:null,
    publicFeedStatus:'not_checked',publicFeedReason:null};
  if (location.pathname === '/prediction-markets') {
    diagnostics.phase='hub';
    const tabs = exact('[role="tab"]', '15 min');
    if (tabs.length === 1 && tabs[0].getAttribute('aria-selected') !== 'true' && !hubTabClicked) {
      return {progress:true,discoveryControl:tabs[0],diagnostics};
    }
    const links = [...document.querySelectorAll('a[href]')]
      .filter(element => visible(element) && Market.discoveryCandidate(element.href, text(element)));
    const destinations = [...new Map(links.map(link => [new URL(link.href).pathname, link])).values()];
    diagnostics.discoveryCandidateCount=Math.min(1000,destinations.length);
    if (destinations.length === 1&&attemptedDiscoveryKey!==discoveryKey(destinations[0].href)) {
      return {progress:true,discoveryUrl:destinations[0].href,diagnostics};
    }
    if(tabs.length===0&&destinations.length===0&&!recovery?.hubCategoryAttempted){
      const btcLinks=exact('a[href]','BTC');
      const destination=btcLinks.length===1?btcCategoryDestination(btcLinks[0]):null;
      if(destination)return {progress:true,discoveryUrl:destination,discoveryCategory:true,diagnostics};
    }
    return {progress:false,diagnostics};
  }

  if (location.pathname === '/crypto/BTC') {
    if (text(document.querySelector('h1')) !== 'Bitcoin') return {spot:null};
    const readAt=new Date().toISOString();
    if(network?.publicSpot){
      const spot=PublicRecords.sanitizeSpot({...network.publicSpot,observedAt:readAt,lastReadAt:readAt},observationMaxAge);
      if(spot?.sourceEvidence&&PublicRecords.sourceFresh(spot,Date.now(),observationMaxAge))return {spot};
    }
    const values = [...document.querySelectorAll('[data-testid="PortfolioValue"] [aria-label]')]
      .filter(visible);
    const price = values[0]?.getAttribute('aria-label');
    if (values.length === 1 && /^\$[\d,]+(?:\.\d{2})?$/.test(price)) {
      const now=Date.now();
      return {spot:{price,observedAt:new Date(now).toISOString(),...trackSource(sourceScope+'|BTC',price,now,observationMaxAge)}};
    }
    return {spot:null,sourceHealth:trackSource(sourceScope+'|BTC',null,Date.now(),observationMaxAge)};
  }

  if (!Market.publicEventUrl(location.href)) return null;
  const heading = text(document.querySelector('h1'));
  const alternate=!/^BTC 15 min · /.test(heading);
  const title=alternate?document.title?.trim().replace(/ \| Robinhood$/,''):heading;
  const guard=(titleCheck,reason=null,headingReason=null)=>{
    diagnostics.phase='title_guard';
    diagnostics.titleCheck=titleCheck;
    if(headingReason)diagnostics.headingReason=headingReason;
    if(reason)Object.assign(diagnostics,{publicFeedStatus:'unavailable',publicFeedReason:reason});
    if(emitDiagnostics)reportDiagnostics(diagnostics);
    return {progress:false,diagnostics};
  };
  const headings=[...document.querySelectorAll('h1, [role="heading"][aria-level="1"]')];
  const splitTitles=alternate?[...new Set([...headings,...document.querySelectorAll('h2, h3, [role="heading"]')])]
    .filter(node=>visible(node)&&text(node)==='BTC 15 min'):[];
  const split=splitTitles.length===1;
  const conflict=reason=>guard('heading_conflict',null,reason);
  if(splitTitles.length>1)return guard('heading_ambiguous',null,'split_count');
  if(headings.length>1)return guard('heading_ambiguous',null,'heading_count');
  if(!/^BTC 15 min · /.test(title))return heading||title?conflict(title?'title_prefix':'title_missing'):guard('heading_missing',null,'title_missing');
  if(!alternate)diagnostics.titleCheck='heading';
  // A direction label carries no side or price information. This path still
  // requires the exact event UUID or published slug, rendered terms and a current book.
  const eventKey=location.pathname.slice(8);
  const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(eventKey);
  if(alternate){
    const label=text(headings[0]);
    if(heading&&heading!==label
      ||label&&label!==title&&!(split&&label==='BTC 15 min')&&!/^(?:(?:BTC|Bitcoin) )?Up(?:\s*\/\s*| or )Down$/i.test(label))return conflict('label');
    if(!uuid&&!/^btc-15-min-\d{1,2}-\d{2}-(am|pm)-\d{1,2}-\d{2}-(am|pm)-(est|edt)-[a-z]{3}-\d{1,2}-\d{4}$/.test(eventKey))return conflict('url_path');
    if(location.search&&!['?source=expired_settled_banner','?source=prediction_hub_card'].includes(location.search))return conflict('url_query');
    if(!split&&!network?.publicBook)return guard('book_unverified','reader_unavailable');
  }
  const nodes = [...document.querySelectorAll('body *')].filter(visible);
  const leaves = nodes.filter(element => element.children.length === 0).map(text).filter(Boolean);
  const datePattern = /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/;
  const dates = [...new Set(leaves.filter(value => datePattern.test(value)))];
  const dateWindow = dates.length === 1 ? Market.windowUtc(dates[0], title) : null;
  const headers = [...document.querySelectorAll(alternate?'h2, h3, [role="heading"]':'h2')]
    .filter(element => visible(element) && (alternate?/^About(?:\s*(?:Event contracts FAQ|ⓘ))?$/.test(text(element)):element.textContent.trim()==='About'));
  if(alternate&&headers.length===1){
    const header=headers[0],buttons=header.querySelectorAll?.('button, [role="button"]')||[];
    if(buttons.length||text(header).includes('ⓘ')){
      const button=buttons[0];
      if(buttons.length!==1||button.getAttribute('aria-label')!=='Event contracts FAQ'
        ||!visible(button)||button.closest('[hidden], [inert], [aria-hidden="true"]')
        ||!['','ⓘ','Event contracts FAQ'].includes(text(button))
        ||text(header).slice(5).trim()!==text(button))return guard('about_unverified','dom_binding_missing');
    }
  }
  const sections = headers.map(element => {
    const section=element.closest('section');
    if(section||!split)return section;
    // A non-semantic wrapper must contain the whole question and rule.
    let parent=element.parentElement;
    for(let depth=0;parent&&depth<4&&parent.tagName!=='BODY';depth++,parent=parent.parentElement){
      const block=text(parent);
      if(!block.startsWith('About'))break;
      if(block.includes('Contracts resolve based on'))return parent;
    }
    return null;
  }).filter(Boolean);
  const sectionText=sections.length===1?text(sections[0]):'';
  const about=alternate&&headers.length===1&&sectionText.startsWith(text(headers[0])+' ')
    ?'About'+sectionText.slice(text(headers[0]).length):sectionText;
  if(alternate&&(headers.length!==1||sections.length!==1||!visible(sections[0])
    ||headers[0].closest('[hidden], [inert], [aria-hidden="true"]')
    ||[headers[0],sections[0]].some(node=>node.checkVisibility&&!node.checkVisibility({visibilityProperty:true,opacityProperty:true}))
    ||!about.startsWith('About Will BTC be at or above ')))return guard('about_unverified','dom_binding_missing');
  const aboutTerms = sections.length === 1
    ? Market.parseAbout(about, title, null) : null;
  const boundaryDates=aboutTerms ? [...new Set([aboutTerms.window.start,aboutTerms.window.end].map(value=>
    new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'long',day:'numeric'}).format(Date.parse(value))))] : [];
  const dateConflict = aboutTerms ? dates.some(value=>!boundaryDates.includes(value))
    : dates.length > 1 || (dates.length === 1 && !dateWindow);
  const window = dateConflict ? null : aboutTerms?.window || dateWindow || null;
  const terms = dateConflict ? null : aboutTerms;
  if(alternate&&!terms)return guard('about_unverified','dom_binding_missing',dateConflict?'date_conflict':null);
  let repeatedCard=false;
  if(split){
    const failure=splitSummaryConflict(nodes,splitTitles[0],title,terms,probe?null:network?.publicBook);
    repeatedCard=failure==='book_required';
    if(failure&&!repeatedCard)return conflict(failure);
    if(!uuid&&eventKey!==closingSlug(window))return conflict('slug_mismatch');
    diagnostics.titleCheck='split_heading';
  }
  if(alternate&&(Date.now()<Date.parse(window.start)||!split&&Date.now()>=Date.parse(window.end)))return guard('about_unverified','round_not_current');
  Object.assign(diagnostics,{windowStart:window?.start||null,windowEnd:window?.end||null,
    titleRecognized:true,windowVerified:!!window,termsVerified:!!terms});
  const identityAt=new Date().toISOString();
  const identityObservation=window&&terms?{sourceUrl:location.origin+location.pathname,title,window,terms,observedAt:identityAt,
    roundKey:Market.roundKey(window,terms.threshold,location.origin+location.pathname),pairs:[],selectedSide:null,
    sourceHealth:{lastReadAt:identityAt,lastSourceUpdateAt:null,sourceStatus:'missing'}}:null;
  if(split&&probe)return {window,identityObservation,usableQuote:false,diagnostics};
  const buttons = exact('button, a', 'View current event')
    .filter(element => element.tagName === 'BUTTON' || Market.publicEventUrl(element.href));
  if (!repeatedCard && (!alternate||split) && window && Date.now() >= Date.parse(window.end) && buttons.length === 1) {
    return {window,identityObservation,usableQuote:false,currentControl:buttons[0],diagnostics:{...diagnostics,phase:'closed_window',
      titleRecognized:true,windowVerified:true,termsVerified:!!terms,observedSideCount:0,
      pairedQuoteCount:0,currentControlCount:1,selectedSide:null}};
  }
  // Keep the previous cutoff from redirecting a verified successor back to
  // discovery. A clock alone provides no quote, role identity or control.
  const waitForBook=reason=>{
    const result=guard('book_unverified',reason);
    if(split&&!repeatedCard&&(!uuid||reason==='quote_missing')&&Date.now()<Date.parse(window.end)){
      result.window=window;
    }
    return result;
  };
  if(split&&!network?.publicBook)return waitForBook('reader_unavailable');

  // A credential-free book already carries all four prices. Rebind it to the
  // current About identity before traversing the ticket's repeated quote text.
  if(identityObservation&&network?.publicBook&&globalThis.PublicQuoteFeed?.readNetwork&&globalThis.PublicRecords){
    try{
      const readAt=Date.now(),feed=PublicQuoteFeed.readNetwork(identityObservation,network.publicBook,readAt,Market,observationMaxAge);
      if(split&&!uuid&&feed?.reason==='quote_stale')return waitForBook('quote_stale');
      if(alternate&&feed?.status!=='verified')
        return guard('book_unverified',['quote_stale','quote_identity_or_state'].includes(feed?.reason)?feed.reason:'metadata_not_matched');
      if(feed?.status==='verified'&&feed.evidence?.kind==='companion-public-book'){
        // readNetwork matches the exact published alias. UUID routes additionally
        // require the actual event ID even if a UUID appears among the aliases.
        if(alternate&&(uuid&&feed.evidence.eventId!==eventKey||feed.evidence.eventState!=='ARSENAL_EVENT_STATE_ACTIVE'
          ||feed.evidence.contractTradability!=='EVENT_CONTRACT_TRADABILITY_TRADABLE'))return guard('book_unverified','quote_identity_or_state');
        if(alternate&&!feed.pairs.every(pair=>Number.isFinite(pair.bid)&&Number.isFinite(pair.ask))){
          const waiting=waitForBook('quote_missing');
          // An incomplete book can still timestamp the chart price. Keep it out
          // of the standard observation and retain the existing collector action.
          if(split&&!repeatedCard&&waiting.window&&feed.pairs.length===2
            &&new Set(feed.pairs.map(pair=>pair.side)).size===2
            &&feed.pairs.some(pair=>Number.isFinite(pair.bid)||Number.isFinite(pair.ask))){
            try{
              const eventIndex=displayedIndex(splitTitles[0],terms,true);
              if(eventIndex.status==='observed'){
                const chartObservation=sanitizeBook(identityObservation,feed,null);
                if(!chartObservation.conflicts.length&&chartObservation.pairs.length===2)
                  return {...waiting,chartObservation,eventIndex};
              }
            }catch{ /* Preserve the incomplete book result if chart evidence is unreadable. */ }
          }
          return waiting;
        }
        const candidate=alternate&&splitTitles[0]?.tagName!=='H2'?sanitizeBook(identityObservation,feed,null,null,observationMaxAge)
          :captureVerifiedBook(identityObservation,feed,readAt,split,observationMaxAge);
        if(!candidate.conflicts.length&&candidate.pairs.length===2&&candidate.pairs.every(pair=>['companion-public-book','page-public-feed'].includes(pair.provenance))){
          let eventIndex=null;
          if(split){
            try{eventIndex=displayedIndex(splitTitles[0],terms);}
            catch{eventIndex={status:'ambiguous'};}
          }
          return {window,identityObservation,observation:candidate,usableQuote:true,eventIndex,diagnostics:{...diagnostics,phase:'event',titleCheck:split?'split_heading':alternate?'tab_title':'heading',
            observedSideCount:candidate.selectedSide?1:0,pairedQuoteCount:2,currentControlCount:buttons.length,selectedSide:candidate.selectedSide,
            publicFeedStatus:'verified',publicFeedReason:null}};
        }
      }
    }catch{}
  }

  if(alternate)return guard('book_unverified','validation_failed');
  const labelPattern = /^(Yes|No) · \$(?:[\d,.]+|TBD) (?:or above|or below)$/;
  const quotePattern = /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/;
  const labels = [...new Set(nodes.map(text).filter(value => labelPattern.test(value)))];
  const quotes = [...new Set(nodes.map(text).filter(value => quotePattern.test(value)))];
  const pairs = [];
  const observedAt = new Date().toISOString();
  for (const label of labels) {
    const starts = nodes.filter(element => text(element) === label);
    const candidates = [];
    for (const node of starts) {
      let parent = node.parentElement;
      for (let depth = 0; parent && depth < 8; depth++, parent = parent.parentElement) {
        const inside = nodes.filter(element => parent.contains(element));
        const sideLabels = [...new Set(inside.map(text).filter(value => labelPattern.test(value)))];
        const sideQuotes = [...new Set(inside.map(text).filter(value => quotePattern.test(value)))];
        if (sideLabels.length > 1 || sideQuotes.length > 1) break;
        if (sideLabels.length === 1 && sideQuotes.length === 1) {
          candidates.push(sideQuotes[0]);
          break;
        }
      }
    }
    const unique = [...new Set(candidates)];
    if (unique.length !== 1) continue;
    const effective = terms ? label.replace('$TBD', '$' + terms.threshold) : label;
    const pair = Market.quotePair(effective, unique[0]);
    if (pair && (!terms || pair.threshold === terms.threshold)) {
      pairs.push({...pair, thresholdProvenance:label.includes('$TBD') ? 'About' : 'quote',
        observedAt,provenance:'visible-dom'});
    }
  }
  const healthAt=Date.now(),roundIdentity=Market.roundKey(window,terms?.threshold,location.origin+location.pathname);
  const quoteHealth=pairs.map(pair=>trackSource(sourceScope+'|'+roundIdentity+'|'+pair.side,JSON.stringify([pair.bid,pair.ask]),healthAt,observationMaxAge));
  const sourceUpdate=quoteHealth.map(health=>Date.parse(health.lastSourceUpdateAt)).filter(Number.isFinite).sort((a,b)=>b-a)[0];
  const sourceHealth={lastReadAt:new Date(healthAt).toISOString(),lastSourceUpdateAt:Number.isFinite(sourceUpdate)?new Date(sourceUpdate).toISOString():null,
    sourceStatus:quoteHealth.some(health=>health.sourceStatus==='fresh')?'fresh':Number.isFinite(sourceUpdate)?'stale':pairs.length?'unknown':'missing'};
  const observation = {
    sourceUrl:location.origin + location.pathname,
    observedAt,
    window,
    eventId:location.pathname.split('/').pop(),
    roundKey:Market.roundKey(window, terms?.threshold, location.origin + location.pathname),
    exchangeContractId:null,
    title,
    terms,
    labels:labels.slice(0, 2),
    quotes:quotes.slice(0, 2),
    pairs,
    selectedSide:pairs.length === 1 ? pairs[0].side : null,
    spotContext:null,
    sourceHealth,
    unknownGaps:[
      ...(!terms ? ['Settlement rules not verified'] : []),
      'Exchange contract identifier unknown',
      'Actual fees and outcome forecast unknown',
      ...(!window || Date.now() < Date.parse(window.start) || Date.now() >= Date.parse(window.end)
        ? ['Current window not verified'] : []),
    ],
  };
  const current = window && Date.now() >= Date.parse(window.start) && Date.now() < Date.parse(window.end);
  if(current&&terms){
    diagnostics.publicFeedStatus='unavailable';diagnostics.publicFeedReason='reader_unavailable';
  }
  if(current&&terms&&(globalThis.PublicQuoteBridge||globalThis.PublicQuoteFeed?.readNetwork)&&globalThis.PublicRecords){
    const reasons=['dom_binding_missing','round_not_current','event_url_invalid','ambiguous_contract','metadata_not_matched',
      'conflicting_quote','quote_missing','quote_identity_or_state','quote_stale','dom_quote_not_corroborated'];
    try{
      let feed=network?.publicBook&&globalThis.PublicQuoteFeed?.readNetwork
        ?PublicQuoteFeed.readNetwork(observation,network.publicBook,healthAt,Market,observationMaxAge):null;
      if(feed?.status!=='verified'&&globalThis.PublicQuoteBridge)feed=PublicQuoteBridge.read(observation,healthAt,null,observationMaxAge);
      feed||={status:'unavailable',reason:'reader_unavailable'};
      diagnostics.publicFeedReason=feed.status==='unavailable'&&reasons.includes(feed.reason)?feed.reason:'invalid_feed';
      if(feed.status==='verified'&&feed.sourceHealth?.sourceStatus==='fresh'&&feed.sourceHealth.lastReadAt===new Date(healthAt).toISOString()
        &&feed.sourceHealth.lastSourceUpdateAt===feed.evidence?.sourceUpdatedAt){
        diagnostics.publicFeedReason='validation_failed';
        const candidate=captureVerifiedBook(observation,feed,healthAt,false,observationMaxAge);
        if(!candidate.conflicts.length&&candidate.pairs.length===2&&candidate.pairs.every(pair=>['page-public-feed','companion-public-book'].includes(pair.provenance))){
          Object.assign(observation,candidate);diagnostics.publicFeedStatus='verified';diagnostics.publicFeedReason=null;
        }
      }
    }catch{
      diagnostics.publicFeedStatus='error';
      if(diagnostics.publicFeedReason!=='validation_failed')diagnostics.publicFeedReason='read_failed';
    }
  }
  return {window,identityObservation,observation:current && terms ? observation : null, usableQuote:current && observation.pairs.length >= 1 && !!terms,diagnostics:{...diagnostics,phase:'event',
    titleRecognized:true,windowVerified:!!window,termsVerified:!!terms,
    observedSideCount:Math.min(2,new Set(labels.map(value=>value.startsWith('Yes')?'YES':'NO')).size),
    pairedQuoteCount:Math.min(2,observation.pairs.length),currentControlCount:Math.min(10,buttons.length),
    selectedSide:observation.selectedSide},
    currentControl:buttons.length === 1 ? buttons[0] : null};
}

async function identifyObserverRole(request){
  const route=location.href;
  const state=await chrome.storage.local.get(['enabled','collectorCommandId','collectorRecovery']);
  if(state.enabled!==true)return {status:'inactive'};
  if(location.origin!=='https://robinhood.com'||location.href!==route)return {status:'unavailable'};
  if(marketPageSettling(state.collectorRecovery))return {status:'unavailable'};
  const info=await inspect(null,false,null,true);
  const current=await chrome.storage.local.get(['enabled','collectorCommandId']);
  if(current.enabled!==true||current.collectorCommandId!==state.collectorCommandId)return {status:'inactive'};
  if(!contextAlive||location.href!==route)return {status:'unavailable'};
  const kind=location.pathname==='/crypto/BTC'?'spot':'event';
  let value=kind==='spot'?info?.spot:info?.observation||info?.identityObservation;
  if(!value)return {status:'unavailable'};
  if(kind==='event'&&!(Date.parse(value.window?.start)<=Date.now()))return {status:'unavailable'};
  const recoveryOnly=kind==='event'&&Date.now()>=Date.parse(value.window.end);
  if(recoveryOnly)value=info.identityObservation;
  return {status:'identified',kind,generation:request.generation,cycleId:request.cycleId,documentId:observerDocumentId,
    sourceUrl:location.origin+location.pathname,readAt:value.sourceHealth?.lastReadAt||value.lastReadAt,
    ...(recoveryOnly?{recoveryOnly:true}:{}),
    ...(kind==='spot'?{spot:value}:{observation:value})};
}

function captureSuppliedSpot(request){
  if(location.pathname!=='/crypto/BTC'||!request.publicSpot)return null;
  if(location.origin!=='https://robinhood.com')return {status:'unavailable'};
  if(!enabled)return {status:'inactive'};
  const started=Date.now(),deadline=Math.min(started+4500,request.expiresAt),route=location.href;
  if(!Number.isFinite(request.expiresAt)||started>=deadline)return {status:'expired'};
  if(text(document.querySelector('h1'))!=='Bitcoin')return null;
  const readAt=new Date(started).toISOString();
  const observationMaxAge=request.intervalSeconds===undefined?4999:PublicRecords.observationFreshnessMs(request.intervalSeconds);
  const spot=PublicRecords.sanitizeSpot({...request.publicSpot,observedAt:readAt,lastReadAt:readAt},observationMaxAge);
  if(!spot?.sourceEvidence||!PublicRecords.sourceFresh(spot,started,observationMaxAge))return null;
  const title=text(document.querySelector('h1')),completed=Date.now();
  if(!contextAlive)return {status:'context_invalidated'};
  if(!enabled||location.href!==route||title!=='Bitcoin')return {status:'inactive'};
  if(completed<started||completed>=deadline)return {status:'expired'};
  if(!PublicRecords.sourceFresh(spot,completed,observationMaxAge))return null;
  spot.observedAt=spot.lastReadAt=new Date(completed).toISOString();
  // This authenticated, read-only reply does not publish. The background checks
  // ownership, command/session, navigation and deadline again before saving it.
  return {status:'captured',kind:'spot',generation:request.generation,cycleId:request.cycleId,
    documentId:observerDocumentId,sourceUrl:location.origin+location.pathname,readAt:spot.lastReadAt,spot};
}

let busy = false;
let activeCapture=null;
async function tick(request=null) {
  if (busy) return {status:'coalesced'};
  const captureStarted=Date.now(),operation={deadline:Math.min(captureStarted+4500,
    Number.isFinite(request?.expiresAt)?request.expiresAt:Infinity),cancelled:false};
  activeCapture=operation;
  const current=()=>{
    if(activeCapture!==operation||operation.cancelled||!contextAlive||Date.now()<captureStarted||Date.now()>=operation.deadline)
      throw Error('capture_expired');
  };
  // Only read-only awaits may be raced: an abandoned continuation cannot later
  // write storage, navigate, or publish. Issued writes are awaited to completion.
  const read=async promise=>{let timeout;current();try{
    const value=await Promise.race([promise,new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(Error('capture_expired')),Math.max(0,operation.deadline-Date.now()));
    })]);current();return value;
  }finally{clearTimeout(timeout);}};
  busy = true;
  try {
    current();
    const state = await read(chrome.storage.local.get(['enabled','eventTabId','spotTabId','collectorRecovery','collectorCommandId','intervalSeconds']));
    const savedInterval=state.intervalSeconds===undefined?1:state.intervalSeconds;
    if (state.enabled !== true||PublicRecords.observationFreshnessMs(savedInterval)===null
      ||request?.intervalSeconds!==undefined&&request.intervalSeconds!==savedInterval) return {status:'inactive'};
    if(!Number.isSafeInteger(state.collectorCommandId)||state.collectorCommandId<0)return {status:'inactive'};
    recoveryAttemptCount = Math.min(3,Math.max(0,Number.isInteger(state.collectorRecovery?.reloads)?state.collectorRecovery.reloads:0));
    const allowed = await read(chrome.runtime.sendMessage({type:'checkTab'}));
    if (allowed!==true) return;
    const inspectedRoute=collectorRoute();
    const settling=marketPageSettling(state.collectorRecovery);
    const checkedAt=Date.now();
    const info=settling?{diagnostics:{sourceUrl:location.origin+location.pathname,publicFeedStatus:'not_checked',
      phase:location.pathname==='/prediction-markets'?'hub':'title_guard'}}:await read(inspect(state.collectorRecovery,false,request));
    const capture=(kind,value,chartObservation=null)=>{current();return {status:value?'captured':'incomplete',kind,generation:request?.generation,cycleId:request?.cycleId,
      documentId:observerDocumentId,sourceUrl:location.origin+location.pathname,
      readAt:value?.sourceHealth?.lastReadAt||value?.lastReadAt||chartObservation?.sourceHealth.lastReadAt||new Date().toISOString(),
      ...(kind==='event'?{observation:value,...((value||chartObservation)&&info?.eventIndex?{eventIndex:info.eventIndex}:{}),
        ...(chartObservation?{chartObservation}:{})}:{spot:value})};};
    if(collectorRoute()!==inspectedRoute)return capture(location.pathname==='/crypto/BTC'?'spot':'event',null);
    if (location.pathname === '/crypto/BTC'){
      if(await read(chrome.runtime.sendMessage({type:'checkTab'}))!==true)return {status:'inactive'};
      const latest=await read(chrome.storage.local.get(['enabled','collectorCommandId']));
      if(latest.enabled!==true||latest.collectorCommandId!==state.collectorCommandId||collectorRoute()!==inspectedRoute
        ||text(document.querySelector('h1'))!=='Bitcoin')return {status:'inactive'};
      if(!request&&info?.spot)void chrome.runtime.sendMessage({type:'spot',...info.spot}).catch(()=>{});
      return capture('spot',info?.spot||null);
    }
    if(!info){current();await chrome.storage.local.set({collectorReadyCommandId:null});current();return;}
    if(!info.observation){current();await chrome.storage.local.set({collectorReadyCommandId:null});current();}
    const decision = CollectorPolicy.nextStep(state.collectorRecovery, {
      now:settling?checkedAt:Date.now(), enabled:true, intervalSeconds:interval,collectorCommandId:state.collectorCommandId,
      window:info.window, usableQuote:info.usableQuote,
      currentControlObserved:!!info.currentControl,roundKey:info.identityObservation?.roundKey,documentId:observerDocumentId,
      progress:info.progress,atHub:location.pathname==='/prediction-markets',
      discoveryObserved:!!(info.discoveryControl||info.discoveryUrl),
      navigationStartedAt,navigationPending,
    });
    const navigationAllowed=decision.navigationAllowed===undefined?['waiting','burst','catching_up','recovering'].includes(decision.status):decision.navigationAllowed===true;
    const categoryDiscovery=navigationAllowed&&info.discoveryCategory&&['waiting','burst','catching_up'].includes(decision.status);
    const discovery=navigationAllowed&&!!(info.discoveryControl||info.discoveryUrl&&(!info.discoveryCategory||categoryDiscovery));
    const plannedAction=discovery?'FIND_CURRENT':decision.action;
    current();reportDiagnostics(info.diagnostics,plannedAction);
    policyDelayMs = decision.delayMs;
    lastVerifiedWindow = info.window || lastVerifiedWindow;
    lastPolicyStatus = decision.status;
    if(categoryDiscovery)decision.state.hubCategoryAttempted=true;
    current();
    if(decision.resetDiscovery){hubTabClicked=false;attemptedDiscoveryKey=null;}
    await chrome.storage.local.set({collectorRecovery:decision.state, collectorStatus:decision.status});
    current();
    if (await read(chrome.runtime.sendMessage({type:'checkTab'}))!==true) return;
    const latest = await read(chrome.storage.local.get(['enabled','collectorCommandId']));
    if (latest.enabled !== true || latest.collectorCommandId !== state.collectorCommandId) return;
    if(collectorRoute()!==inspectedRoute)return capture('event',null);
    if(decision.action==='OBSERVE')navigationPending=false;
    if (info.observation&&!request) void chrome.runtime.sendMessage({type:'observation',observation:info.observation,collectorCommandId:state.collectorCommandId}).catch(()=>{});
    let attemptedAction='NONE';
    if(navigationAllowed){
      if (info.discoveryControl) {hubTabClicked=true;beginCollectorNavigation();info.discoveryControl.click();attemptedAction='FIND_CURRENT';}
      if (info.discoveryUrl&&(!info.discoveryCategory||categoryDiscovery)) {
        if(!info.discoveryCategory)attemptedDiscoveryKey=discoveryKey(info.discoveryUrl);
        beginCollectorNavigation();location.assign(info.discoveryUrl);attemptedAction='FIND_CURRENT';
      }
      if (decision.action === 'CLICK_CURRENT') {beginCollectorNavigation();info.currentControl.click();attemptedAction='CLICK_CURRENT';}
      if (decision.action === 'FIND_CURRENT'&&!discovery&&location.pathname!=='/prediction-markets') {beginCollectorNavigation();location.assign('https://robinhood.com/prediction-markets');attemptedAction='FIND_CURRENT';}
      if (decision.action === 'RELOAD') {beginCollectorNavigation();location.reload();attemptedAction='RELOAD';}
    }
    recoveryAttemptCount = Math.min(3,Math.max(0,decision.state?.reloads || 0));
    if (attemptedAction!=='NONE') reportDiagnostics(info.diagnostics,plannedAction,attemptedAction);
    void chrome.runtime.sendMessage({type:'collectorStatus', status:decision.status}).catch(()=>{});
    const chart=info.chartObservation,chartRead=Date.parse(chart?.sourceHealth?.lastReadAt),now=Date.now();
    const chartObservation=request&&attemptedAction==='NONE'&&decision.action==='WAIT'
      &&['waiting','burst'].includes(decision.status)&&now>=chartRead&&now-chartRead<5000
      &&now<Date.parse(chart.window.end)?chart:null;
    return capture('event',info.observation||null,chartObservation);
  } catch(error) {
    if(error?.message==='capture_expired')return {status:'expired'};
    throw error;
  } finally {
    if(activeCapture===operation)activeCapture=null;
    busy = false;
    if(lastCycleAt===-Infinity&&enabled&&contextAlive&&!running)schedule();
  }
}
let timer = null;
let running = false;
let interval = 1;
let enabled = false;
let policyDelayMs = null;
let lastVerifiedWindow = null;
let lastPolicyStatus = null;
let lastCycleAt = -Infinity;
let contextAlive = true;
let coordinatedUntil=0;
let pairedSourceGeneration=null;
function stopInvalidatedContext() {
  contextAlive = false; enabled = false;
  if (timer !== null) clearTimeout(timer);
  timer = null;
}
async function handleCollectionError(error) {
  if (!contextAlive || /extension context invalidated/i.test(String(error?.message || ''))) {
    stopInvalidatedContext(); return {status:'context_invalidated'};
  }
  try { await chrome.storage.local.set({collectorStatus:'Observation unavailable'}); }
  catch { stopInvalidatedContext(); }
  return {status:'unavailable'};
}
function replySafely(sendResponse,value) {
  try { return Promise.resolve(sendResponse(value)).catch(handleCollectionError); }
  catch (error) { return handleCollectionError(error); }
}
function schedule() {
  if (timer !== null) clearTimeout(timer);
  timer = enabled && contextAlive && interval!==null ? setTimeout(cycle,Math.max(lastCycleAt===-Infinity?0:policyDelayMs||interval*1000,coordinatedUntil-Date.now())) : null;
}
async function cycle(external = false) {
  if (!contextAlive) return {status:'context_invalidated'};
  if (interval===null) return {status:'inactive'};
  if (running) return;
  if(busy)return {status:'coalesced'};
  const remaining = (policyDelayMs || interval*1000) - (Date.now()-lastCycleAt);
  if (remaining > 0) {
    if (!external) {
      if (timer !== null) clearTimeout(timer);
      timer = enabled ? setTimeout(cycle,remaining) : null;
    }
    return {status:'coalesced'};
  }
  if (timer !== null) clearTimeout(timer);
  timer = null;
  running = true;
  lastCycleAt = Date.now();
  try {
    return await tick();
  } catch (error) {
    return await handleCollectionError(error);
  } finally {
    running = false;
    schedule();
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !contextAlive) return;
  for(const [key,value]of Object.entries(changes))liveEnvironment[key]=value.newValue;
  if(liveSync){
    if(changes.liveSyncEnabled)liveSync.setEnabled(changes.liveSyncEnabled.newValue===true);
    if(changes.jevRunning?.newValue===false||changes.safetyState?.newValue==='paused')liveSync.pause('jev_or_safety_paused');
    if(changes.enabled?.newValue===false||changes.collectorCommandId||changes.strengthThreshold)liveSync.pause('observation_or_settings_changed');
    liveSync.inspect();
  }
  if(orderController && (changes.enabled?.newValue===false||changes.collectorCommandId||changes.jevRunning?.newValue===false||changes.safetyState?.newValue==='paused'||changes.orderSizing
    ||changes.observation?.oldValue?.roundKey&&changes.observation.oldValue.roundKey!==changes.observation.newValue?.roundKey)){
    ticketAdapter.cancelObservation?.();
    orderController.pause('observation_or_session_changed');
  }
  if (changes.collectorRecovery && changes.collectorRecovery.newValue === undefined && enabled) {
    lastPolicyStatus = null; policyDelayMs = null; lastCycleAt = -Infinity;
    if (!running) void cycle(true);
  }
  if (changes.intervalSeconds) {
    const saved=changes.intervalSeconds.newValue===undefined?1:changes.intervalSeconds.newValue;
    interval=PublicRecords.observationFreshnessMs(saved)===null?null:saved;
    if(activeCapture)activeCapture.cancelled=true;
    const end = Date.parse(lastVerifiedWindow?.end);
    const burst = Number.isFinite(end) && Date.now() >= end-60000 && Date.now() <= end+60000;
    policyDelayMs = lastPolicyStatus === 'recovery_failed' ? Math.max(60000,interval*1000) : burst ? 1000 : interval*1000;
    if(interval===null)schedule();
    else if (!running) {
      if (enabled && Date.now()-lastCycleAt >= policyDelayMs) void cycle();
      else {
        if (timer !== null) clearTimeout(timer);
        timer = enabled ? setTimeout(cycle,Math.max(0,policyDelayMs-(Date.now()-lastCycleAt))) : null;
      }
    }
  }
  if(changes.collectorCommandId&&changes.collectorCommandId.newValue!==changes.collectorCommandId.oldValue){
    if(activeCapture)activeCapture.cancelled=true;
    if(Number.isSafeInteger(changes.collectorCommandId.newValue)&&changes.collectorCommandId.newValue>=0){
      hubTabClicked=false;attemptedDiscoveryKey=null;lastPolicyStatus=null;policyDelayMs=null;lastCycleAt=-Infinity;
      if(!changes.enabled){if(enabled&&!running&&!busy)void cycle(true);else schedule();}
    }
  }
  if (changes.enabled) {
    enabled = changes.enabled.newValue === true;
    if(!enabled&&activeCapture)activeCapture.cancelled=true;
    if (!running) {
      if(enabled){lastCycleAt=-Infinity;void cycle(true);}else schedule();
    }
  }
});
chrome.runtime.onMessage?.addListener((message,sender,sendResponse)=>{
  if(sender.id!==chrome.runtime.id)return false;
  if(message.type==='identifyObserverRole'){
    if(typeof message.generation!=='string'||!Number.isSafeInteger(message.cycleId)||message.cycleId<0)return false;
    const respond=value=>{try{void Promise.resolve(sendResponse(value)).catch(()=>{});}catch{}};
    if(!contextAlive){respond({status:'context_invalidated'});return false;}
    identifyObserverRole(message).then(respond,error=>respond({status:/extension context invalidated/i.test(String(error?.message||''))?'context_invalidated':'unavailable'}));
    return true;
  }
  const reply=value=>replySafely(sendResponse,value);
  if(!contextAlive){reply({status:'context_invalidated'});return false;}
  if(message.type==='observerStartupStatus'){
    const href=location.href,sourceUrl=location.origin+location.pathname,role=location.pathname==='/crypto/BTC'?'spot':'event',roleKey=role==='spot'?'spotTabId':'eventTabId';
    if(location.origin!=='https://robinhood.com'||role==='event'&&location.pathname!=='/prediction-markets'&&!Market.publicEventUrl(href)){
      reply({status:'inactive'});return false;
    }
    chrome.storage.local.get(['enabled',roleKey,'collectorCommandId']).then(state=>{
      if(contextAlive&&href===location.href&&state.enabled===true&&state[roleKey]===message.tabId
        &&Number.isSafeInteger(message.collectorCommandId)&&message.collectorCommandId===state.collectorCommandId){
        reply({status:'ready',role,sourceUrl,collectorCommandId:state.collectorCommandId,documentId:observerDocumentId});
      }else reply({status:'inactive'});
    },()=>reply({status:'unavailable'}));return true;
  }
  if(message.type==='catchUp'){
    lastCycleAt=-Infinity;
    cycle(true).then(result=>reply(result||{status:'completed'}),error=>handleCollectionError(error).then(reply));return true;
  }
  if(message.type==='capturePair'){
    if(typeof message.generation!=='string'||!Number.isSafeInteger(message.cycleId)||message.cycleId<0)return false;
    if(interval===null||message.intervalSeconds!==undefined&&message.intervalSeconds!==interval){reply({status:'inactive'});return false;}
    if(message.intervalSeconds!==undefined&&pairedSourceGeneration!==message.generation){
      pairedSourceGeneration=message.generation;
      globalThis.PublicQuoteBridge?.clear?.();
    }
    coordinatedUntil=Date.now()+5000+(message.intervalSeconds??0)*1000;
    if(timer!==null)clearTimeout(timer);timer=null;
    try{
      const immediate=captureSuppliedSpot(message);
      if(immediate){void reply(immediate);schedule();return false;}
    }catch(error){void handleCollectionError(error).then(reply).finally(schedule);return true;}
    tick(message).then(reply,error=>handleCollectionError(error).then(reply)).finally(schedule);
    return true;
  }
  if(message.type==='observeOwnedCompletion'&&liveSync){
    if(sender.tab||sender.url&&sender.url!==chrome.runtime.getURL('background.js'))return false;
    const {attemptId,submitRequestId,reviewId,generation,observeUntil,tabId}=message;
    const current=()=>{
      const order=orderController?.status();
      return contextAlive&&!pendingOrderCommand&&generation===liveSequence&&tabId===liveTabId
        &&Number.isSafeInteger(observeUntil)&&Date.now()<observeUntil
        &&liveEnvironment.enabled===true&&liveEnvironment.jevRunning===true&&liveEnvironment.safetyState==='healthy'
        &&order?.review?.id===reviewId&&!order.paused&&['UNKNOWN','PENDING','PARTIALLY_FILLED','FILLED'].includes(order.kind)
        &&order.nativeOutcome?.observationPending===true;
    };
    if(!current()){reply(null);return false;}
    ticketAdapter.observeCompletion(message,current).then(value=>{
      reply(value&&current()?{...value,attemptId,submitRequestId,reviewId,generation}:null);
    },()=>reply(null));
    return true;
  }
  if(message.type==='dismissOwnedCompletion'&&liveSync){
    if(sender.tab||sender.url&&sender.url!==chrome.runtime.getURL('background.js'))return false;
    const {proof,expiresAt,tabId}=message;
    const current=()=>{
      const order=orderController?.status();
      return contextAlive&&!pendingOrderCommand&&proof?.generation===liveSequence
        &&Number.isSafeInteger(expiresAt)&&Date.now()<expiresAt&&Date.now()>=proof.observedAt
        &&tabId===liveTabId&&liveEnvironment.enabled===true&&liveEnvironment.jevRunning===true
        &&liveEnvironment.safetyState==='healthy'&&order?.review?.id===proof.reviewId&&!order.paused
        &&(order.kind==='UNKNOWN'&&order.nativeOutcome?.donePending===true
          ||['UNKNOWN','PENDING','PARTIALLY_FILLED','FILLED'].includes(order.kind)&&order.nativeOutcome?.observationPending===true);
    };
    if(!current()){reply({dismissed:false});return false;}
    let positionVerified=false;
    ticketAdapter.dismissCompletion(proof,current,matched=>{positionVerified=matched===true;})
      .then(dismissed=>reply({dismissed,positionVerified:dismissed&&positionVerified}),()=>reply({dismissed:false,positionVerified:false}));
    return true;
  }
  if(message.type==='privateTicket'&&liveSync){
    const event=message.event;
    if(!['READ','ARM','UPDATE','PAUSE','OFF','CANCEL','PREPARE','COMMIT','PREPARE_CANCEL'].includes(event))return false;
    const mutation=event!=='READ',sequence=message.commandId,generation=liveSync.status().generation;
    const readSequence=liveSequence;
    const readUnavailable=()=>({status:{kind:'UNKNOWN',reason:'private_read_unavailable'}});
    const readObsolete=()=>!mutation&&(!Number.isSafeInteger(sequence)||sequence<=liveSequence||readSequence!==liveSequence
      ||pendingOrderCommand?.sequence===liveSequence&&Date.now()<pendingOrderCommand.expiresAt);
    if(event==='CANCEL'){
      if(Number.isSafeInteger(sequence)&&sequence>=liveSequence){liveSequence=sequence;ticketAdapter.cancelObservation?.();liveSync.pause('request_timeout');orderController?.pause('request_timeout');}
      reply({status:liveSync.status(),...(orderController?{order:orderController.status()}:{})});return false;
    }
    if(mutation){if(!Number.isSafeInteger(sequence)||sequence<=liveSequence){reply({status:liveSync.status()});return false;}liveSequence=sequence;}
    if(event==='PAUSE'||event==='OFF'){
      ticketAdapter.cancelObservation?.();
      if(event==='OFF')liveSync.setEnabled(false);else liveSync.pause('user_pause');
      orderController?.pause('user_pause');
      reply({status:liveSync.status(),...(orderController?{order:orderController.status()}:{})});return false;
    }
    if(readObsolete()){reply(readUnavailable());return false;}
    const orderCommand=['PREPARE','COMMIT','PREPARE_CANCEL'].includes(event)?{sequence,expiresAt:message.expiresAt}:null;
    if(orderCommand)pendingOrderCommand=orderCommand;
    Promise.resolve().then(()=>chrome.storage.local.get(['enabled','observation','spot','collectorCommandId','liveSyncEnabled','strengthThreshold','jevRunning','orderSizing','safetyState'])).then(async env=>{
      if(mutation&&sequence!==liveSequence||liveSync.status().generation!==generation&&event!=='READ')return {status:liveSync.status()};
      if(readObsolete())return readUnavailable();
      if(!Number.isFinite(message.expiresAt)||Date.now()>=message.expiresAt)
        return mutation?{status:liveSync.pause('request_expired')}:readUnavailable();
      liveEnvironment=env;liveTabId=message.tabId;liveExecutionBook=message.executionBook||null;liveSync.setEnabled(env.liveSyncEnabled===true);
      if(orderCommand){
        if(env.safetyState==='paused'){orderController?.pause('safety_paused');return {status:liveSync.pause('safety_paused'),order:orderController?.status()};}
        if(!orderController||env.enabled!==true)return {status:liveSync.status(),order:{kind:'PAUSED',reason:'observer_or_controller_unavailable'}};
        if(event==='PREPARE'&&message.proposal?.action!=='CLOSE'&&env.jevRunning!==true)return {status:liveSync.status(),order:{kind:'PAUSED',reason:'jev_paused'}};
        liveSync.pause('manual_order_review');
        const deadline=setTimeout(()=>orderController.pause('request_expired'),Math.max(0,message.expiresAt-Date.now()));
        try{
          if(event==='PREPARE')await orderController.prepare(message.proposal,liveTabId);
          else if(event==='PREPARE_CANCEL')await orderController.prepareCancel(message.orderId,liveTabId);
          else {
            const {receiptDiagnostic,preClickRefusal}=await orderController.submit(message.reviewId,liveTabId,message.ownPermit||null,message.commandId);
            if(preClickRefusal)return {...privateReply(),preClickRefusal};
            if(receiptDiagnostic)return {...privateReply(),receiptDiagnostic};
          }
          return privateReply();
        }finally{clearTimeout(deadline);}
      }
      if(event==='ARM')liveSync.arm(message.proposal,message.expiresAt);
      else if(event==='UPDATE')liveSync.update(message.proposal,message.expiresAt);
      else liveSync.inspect();
      const result=privateReply();
      if(event==='READ'&&Array.isArray(message.ownReadTargets)&&message.ownReadTargets.length<=1000&&ticketAdapter.readOwned)
        result.ownedReads=message.ownReadTargets.map(target=>({attemptId:target.attemptId,...ticketAdapter.readOwned(target)}));
      return result;
    }).catch(async error=>{
      if(!mutation)return readUnavailable();
      await handleCollectionError(error);
      orderController?.pause('context_unavailable');
      return {status:liveSync.pause('context_unavailable'),...(orderController?{order:orderController.status()}:{})};
    }).finally(()=>{if(pendingOrderCommand===orderCommand)pendingOrderCommand=null;}).then(reply);
    return true;
  }
  if (message.type !== 'collectNow') return false;
  cycle(true).then(result=>reply(result || {status:'completed'}),error=>handleCollectionError(error).then(reply));
  return true;
});
Promise.resolve().then(()=>chrome.storage.local.get(['intervalSeconds','enabled'])).then(state => {
  const saved=state.intervalSeconds===undefined?1:state.intervalSeconds;
  interval=PublicRecords.observationFreshnessMs(saved)===null?null:saved;
  enabled = state.enabled === true;
  if (enabled) void cycle();
}).catch(handleCollectionError);
