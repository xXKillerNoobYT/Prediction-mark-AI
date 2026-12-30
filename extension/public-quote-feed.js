(function(root){
  'use strict';
  const CHANNEL='pmai-public-quotes-v1',UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const EVENT_SLUG=/^btc-[a-z0-9-]{1,196}$/i;
  const SYMBOL=/^(?:KXBTC15M-[A-Z0-9-]{1,64}|BTC15M-\d{2}[A-Z]{3}\d{6}-(?:00|15|30|45))$/;
  const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
  const short=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max?value:null;
  const time=value=>typeof value==='string'&&value.length<=40&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
  const title=value=>short(value,120)?.trim().replace(/\s+/g,' ')||null;
  function cents(value){
    if(value===null)return null;
    if(typeof value!=='string'||! /^(?:0(?:\.\d{1,8})?|1(?:\.0{1,8})?)$/.test(value))return undefined;
    return Math.round(Number(value)*1e10)/1e8;
  }
  function target(value){
    if(typeof value!=='string'||!/^\d+(?:\.\d{1,2})?$/.test(value)||value.length>18)return null;
    const amount=Number(value);return amount>0&&Number.isFinite(amount)?amount.toFixed(2):null;
  }
  function classifyRequest(value,method='GET'){
    if(typeof value!=='string'||value.length>2048||String(method).toUpperCase()!=='GET')return null;
    try{
      const url=new URL(value,'https://robinhood.com');
      if(url.origin!=='https://api.robinhood.com'||url.username||url.password||url.hash)return null;
      if(url.pathname==='/marketdata/event/contract/quotes/v1/'){
        if([...url.searchParams.keys()].length!==1||url.searchParams.getAll('ids').length!==1)return null;
        const ids=url.searchParams.get('ids').split(',');
        if(!ids.length||ids.length>8||ids.some(id=>!UUID.test(id))||new Set(ids).size!==ids.length)return null;
        return {kind:'quotes',url:url.href,ids};
      }
      const event=/^\/prediction-markets\/v1\/events\/([^/]+)$/.exec(url.pathname);
      if(!event||!UUID.test(event[1])&&!EVENT_SLUG.test(event[1]))return null;
      const hydration=url.searchParams.getAll('hydrateContractGroups'),experiments=url.searchParams.getAll('experiments');
      if([...url.searchParams.keys()].some(key=>key!=='hydrateContractGroups'&&key!=='experiments')
        ||hydration.length>1||(hydration.length===1&&!/^(?:true|false)$/.test(hydration[0]))
        ||experiments.length>8||new Set(experiments).size!==experiments.length
        ||experiments.some(value=>!/^EXPERIMENT_[A-Z0-9_]{1,80}$/.test(value)))return null;
      return {kind:'event',url:url.href,...(UUID.test(event[1])?{eventId:event[1]}:{eventSlug:event[1]})};
    }catch{return null;}
  }
  function metadata(raw,eventId,eventSlug=null){
    if(!plain(raw)||raw.id!==eventId||!UUID.test(raw.id)||!/^BTC 15 min · /.test(title(raw.name)||'')
      ||!short(raw.longDescription,5000)||!plain(raw.eventContracts))return null;
    const contracts=Object.values(raw.eventContracts);
    if(!contracts.length||contracts.length>16)return null;
    const parsed=[];
    for(const c of contracts){
      const strike=target(c?.floorStrikeValue),name=short(c?.displayShortName,100),openDate=time(c?.openDate);
      if(!plain(c)||!UUID.test(c.id)||c.eventId!==eventId||typeof c.symbol!=='string'||!SYMBOL.test(c.symbol)||!strike||!name||!openDate
        ||parsed.some(old=>old.id===c.id))return null;
      const rothera=c.symbol.startsWith('BTC15M-');
      if(rothera?c.exchange!=='EXCHANGE_SOURCE_ROTHERA':c.exchange!==undefined&&c.exchange!=='EXCHANGE_SOURCE_KALSHI')return null;
      parsed.push({id:c.id,eventId,symbol:c.symbol,displayShortName:name,floorStrikeValue:strike,openDate,
        ...(rothera?{exchange:c.exchange}:{}),
        ...(c.tradability===undefined?{}:{tradability:['EVENT_CONTRACT_TRADABILITY_TRADABLE','EVENT_CONTRACT_TRADABILITY_UNTRADABLE'].includes(c.tradability)?c.tradability:'unknown'})});
    }
    const slugs=Array.isArray(raw.urlSlugs)?raw.urlSlugs:[];
    if(slugs.length>16||slugs.some(s=>typeof s!=='string'||s.length>200||!/^[A-Za-z0-9-]+$/.test(s)))return null;
    // Slug dates are aliases, not settlement dates. Bind the exact requested alias
    // to the response UUID; DOM/About/openDate checks establish the current round.
    if(eventSlug!==null&&!slugs.includes(eventSlug))return null;
    return {id:eventId,name:title(raw.name),longDescription:raw.longDescription,urlSlugs:[...new Set(slugs)],eventContracts:parsed,
      ...(raw.state===undefined?{}:{state:['ARSENAL_EVENT_STATE_ACTIVE','ARSENAL_EVENT_STATE_INACTIVE'].includes(raw.state)?raw.state:'unknown'})};
  }
  function quote(raw,ids){
    if(!plain(raw)||!UUID.test(raw.instrument_id)||!ids.includes(raw.instrument_id)||typeof raw.symbol!=='string'||!SYMBOL.test(raw.symbol)
      ||!['active','inactive','closed','settled','expired'].includes(raw.state))return null;
    const updatedAt=time(raw.updated_at),prices=['yes_bid_price','yes_ask_price','no_bid_price','no_ask_price'].map(key=>cents(raw[key]));
    if(!updatedAt||prices.some(value=>value===undefined))return null;
    const [yesBid,yesAsk,noBid,noAsk]=prices;
    if(yesBid!==null&&yesAsk!==null&&yesBid>yesAsk||noBid!==null&&noAsk!==null&&noBid>noAsk)return null;
    return {instrumentId:raw.instrument_id,symbol:raw.symbol,state:raw.state,updatedAt,
      bidVenueTimestamp:time(raw.bid_venue_timestamp),askVenueTimestamp:time(raw.ask_venue_timestamp),
      book:{YES:{bid:yesBid,ask:yesAsk},NO:{bid:noBid,ask:noAsk}}};
  }
  function sanitizeResponse(request,raw,receivedAt){
    const at=time(receivedAt);if(!request||!at||!plain(raw))return [];
    if(request.kind==='event'){
      const value=request.eventId?metadata(raw.event,request.eventId)
        :EVENT_SLUG.test(request.eventSlug||'')?metadata(raw.event,raw.event?.id,request.eventSlug):null;
      return value?[{type:'event',receivedAt:at,value}]:[];
    }
    if(raw.status!=='SUCCESS'||!Array.isArray(raw.data)||!raw.data.length||raw.data.length>8)return [];
    const records=[];
    for(const entry of raw.data){
      if(entry?.status!=='SUCCESS')return [];
      const value=quote(entry.data,request.ids);
      if(!value||records.some(old=>old.value.instrumentId===value.instrumentId))return [];
      records.push({type:'quote',receivedAt:at,value});
    }
    return records;
  }
  function sanitizeRecord(record){
    if(!plain(record)||!time(record.receivedAt)||!plain(record.value))return null;
    const value=record.value;
    if(record.type==='event'){
      if(!Array.isArray(value.eventContracts)||value.eventContracts.length>16)return null;
      const event=metadata({...value,eventContracts:Object.fromEntries(value.eventContracts.map((c,i)=>[i,c]))},value.id);
      return event?{type:'event',receivedAt:time(record.receivedAt),value:event}:null;
    }
    if(record.type!=='quote'||!plain(value.book)||!plain(value.book.YES)||!plain(value.book.NO))return null;
    const price=n=>n===null?null:typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=100?String(Number((n/100).toFixed(8))):undefined;
    const clean=quote({instrument_id:value.instrumentId,symbol:value.symbol,state:value.state,updated_at:value.updatedAt,
      bid_venue_timestamp:value.bidVenueTimestamp,ask_venue_timestamp:value.askVenueTimestamp,
      yes_bid_price:price(value.book.YES.bid),yes_ask_price:price(value.book.YES.ask),
      no_bid_price:price(value.book.NO.bid),no_ask_price:price(value.book.NO.ask)},[value.instrumentId]);
    return clean?{type:'quote',receivedAt:time(record.receivedAt),value:clean}:null;
  }
  function matchNetworkIdentity(observation,input,at,M){
    const record=sanitizeRecord(input),event=record?.value,start=Date.parse(observation?.window?.start),end=Date.parse(observation?.window?.end);
    const identity=Date.parse(observation?.observedAt),received=Date.parse(record?.receivedAt);
    if(!M||record?.type!=='event'||!observation?.terms||!Number.isFinite(at)||observation.conflicts?.length
      ||!(start<=at&&at<end&&end-start===900000&&start%900000===0)
      ||!(identity>=start&&identity<=at&&at-identity<5000&&received>=start&&received<=at&&at-received<5000)
      ||observation.roundKey!==M.roundKey(observation.window,observation.terms.threshold,observation.sourceUrl))return null;
    let slug;
    try{
      const url=new URL(observation.sourceUrl);
      if(url.origin!=='https://robinhood.com'||url.username||url.password||url.search||url.hash||!/^\/events\/[A-Za-z0-9-]+$/.test(url.pathname))return null;
      slug=url.pathname.slice(8);
    }catch{return null;}
    if(event.name!==title(observation.title)||!(event.urlSlugs.includes(slug)||slug===event.id))return null;
    const terms=M.parseAbout(event.longDescription,event.name,observation.window);
    if(!terms||terms.threshold!==observation.terms.threshold
      ||!['source','condition','averaging','cutoff'].every(key=>terms[key]===observation.terms[key]))return null;
    const contracts=event.eventContracts.filter(contract=>{
      const label=/^\$([\d,]+(?:\.\d{1,2})?) or above$/.exec(contract.displayShortName);
      return label&&M.matchesQuoteSymbol(contract.symbol,terms)&&M.normalizeThreshold(label[1])===terms.threshold&&M.normalizeThreshold(contract.floorStrikeValue)===terms.threshold
        &&Date.parse(contract.openDate)===start&&(!observation.exchangeContractId||observation.exchangeContractId===contract.id);
    });
    return contracts.length===1?{event,contract:contracts[0],condition:'or above',identityVerifiedAt:time(observation.observedAt),metadataReceivedAt:record.receivedAt}:null;
  }
  function networkBookStateAllowed(event,contract,state){
    const active='ARSENAL_EVENT_STATE_ACTIVE',tradable='EVENT_CONTRACT_TRADABILITY_TRADABLE';
    if(event.state!==undefined&&event.state!==active||contract.tradability!==undefined&&contract.tradability!==tradable)return false;
    // The quote API's inactive flag is not documented as contract tradability.
    // Preserve it as an observation only when fresh, exact metadata proves both.
    return state==='active'||state==='inactive'&&event.state===active&&contract.tradability===tradable;
  }
  function readNetwork(observation,payload,at=Date.now(),M=root.Market,maxAgeMs=4999){
    const unavailable=reason=>({status:'unavailable',reason});
    if(payload?.status!=='fresh'||!Array.isArray(payload.records)||payload.records.length!==2)return unavailable('network_payload_invalid');
    const records=payload.records.map(sanitizeRecord),event=records.find(record=>record?.type==='event'),record=records.find(record=>record?.type==='quote');
    const binding=matchNetworkIdentity(observation,event,at,M);
    if(!binding||!record)return unavailable('network_identity_unverified');
    const {contract}=binding,book=record.value,updated=Date.parse(book.updatedAt),received=Date.parse(record.receivedAt);
    const start=Date.parse(observation.window.start),end=Date.parse(observation.window.end);
    if(book.instrumentId!==contract.id||book.symbol!==contract.symbol||!networkBookStateAllowed(binding.event,contract,book.state))return unavailable('quote_identity_or_state');
    if(!(Number.isFinite(maxAgeMs)&&updated>=start&&updated<end&&updated<=received&&received<=at&&at-updated<=maxAgeMs&&at-received<=maxAgeMs))return unavailable('quote_stale');
    const readAt=new Date(at).toISOString(),evidence={kind:'companion-public-book',sourceUrl:observation.sourceUrl,roundKey:observation.roundKey,
      eventId:binding.event.id,instrumentId:contract.id,symbol:contract.symbol,sourceUpdatedAt:book.updatedAt,receivedAt:record.receivedAt,
      identityVerifiedAt:binding.identityVerifiedAt,metadataReceivedAt:binding.metadataReceivedAt,validatedAt:readAt,
      bidVenueTimestamp:book.bidVenueTimestamp,askVenueTimestamp:book.askVenueTimestamp,quoteState:book.state,
      ...(binding.event.state===undefined?{}:{eventState:binding.event.state}),
      ...(contract.tradability===undefined?{}:{contractTradability:contract.tradability})};
    return {status:'verified',pairs:['YES','NO'].map(side=>({side,threshold:observation.terms.threshold,condition:binding.condition,
      bid:book.book[side].bid,ask:book.book[side].ask,observedAt:book.updatedAt,provenance:'companion-public-book',thresholdProvenance:'About'})),
      sourceHealth:{lastReadAt:readAt,lastSourceUpdateAt:book.updatedAt,sourceStatus:'fresh'},evidence,exchangeContractId:contract.id,
      book:JSON.parse(JSON.stringify(book.book))};
  }
  function createCache({now=Date.now,market=()=>root.Market}={}){
    const events=new Map(),books=new Map();
    let corroboration=null,lastReadAt=null;
    function bounded(map,key,value,max){map.delete(key);map.set(key,value);if(map.size>max)map.delete(map.keys().next().value);}
    function ingest(input){
      const record=sanitizeRecord(input),at=now();
      if(!record||Date.parse(record.receivedAt)>at||at-Date.parse(record.receivedAt)>1800000)return false;
      if(record.type==='event'){
        const old=events.get(record.value.id);
        if(old&&Date.parse(record.receivedAt)<Date.parse(old.receivedAt))return false;
        bounded(events,record.value.id,record,8);return true;
      }
      const stamp=Date.parse(record.value.updatedAt);
      if(stamp>Date.parse(record.receivedAt)||at-stamp>15000||at-Date.parse(record.receivedAt)>15000)return false;
      const old=books.get(record.value.instrumentId);
      if(old&&stamp<=Date.parse(old.value.updatedAt)){
        if(stamp===Date.parse(old.value.updatedAt)&&JSON.stringify(record.value)!==JSON.stringify(old.value)){
          books.set(record.value.instrumentId,{...old,conflict:true});
          if(corroboration?.instrumentId===record.value.instrumentId)corroboration=null;
        }
        return false;
      }
      bounded(books,record.value.instrumentId,record,32);return true;
    }
    function read(observation,at=now(),network=null,maxAgeMs=4999){
      const unavailable=reason=>{corroboration=null;return {status:'unavailable',reason};},M=typeof market==='function'?market():market;
      if(!M||!observation?.terms||!observation?.roundKey||!Number.isFinite(at))return unavailable('dom_binding_missing');
      const clockReversed=lastReadAt!==null&&at<lastReadAt;lastReadAt=at;
      if(clockReversed)return unavailable('dom_binding_missing');
      const start=Date.parse(observation.window?.start),end=Date.parse(observation.window?.end);
      if(!(start<=at&&at<end))return unavailable('round_not_current');
      if(observation.roundKey!==M.roundKey(observation.window,observation.terms.threshold,observation.sourceUrl))return unavailable('dom_binding_missing');
      let slug;try{const url=new URL(observation.sourceUrl);if(url.origin!=='https://robinhood.com'||!/^\/events\/[^/]+$/.test(url.pathname))return unavailable('event_url_invalid');slug=url.pathname.slice(8);}catch{return unavailable('event_url_invalid');}
      const candidates=[];
      for(const record of events.values()){
        const event=record.value;
        if(event.name!==title(observation.title)||!(event.urlSlugs.includes(slug)||slug===event.id||slug.endsWith('-'+event.id)))continue;
        const terms=M.parseAbout(event.longDescription,event.name,observation.window);
        if(!terms||terms.threshold!==observation.terms.threshold||terms.condition!==observation.terms.condition
          ||terms.window.start!==observation.window.start||terms.window.end!==observation.window.end)continue;
        for(const contract of event.eventContracts){
          if(M.normalizeThreshold(contract.floorStrikeValue)!==terms.threshold||Date.parse(contract.openDate)!==start)continue;
          const display=/^\$([\d,]+(?:\.\d{1,2})?) (or above|or below)$/.exec(contract.displayShortName);
          if(!display||M.normalizeThreshold(display[1])!==terms.threshold||!M.matchesQuoteSymbol(contract.symbol,terms)
            ||contract.exchange==='EXCHANGE_SOURCE_ROTHERA'&&display[2]!=='or above')continue;
          candidates.push({event,contract,condition:display[2]});
        }
      }
      if(candidates.length!==1)return unavailable(candidates.length?'ambiguous_contract':'metadata_not_matched');
      const {event,contract,condition}=candidates[0],record=books.get(contract.id);
      if(!record||record.conflict)return unavailable(record?.conflict?'conflicting_quote':'quote_missing');
      const book=record.value,updated=Date.parse(book.updatedAt),received=Date.parse(record.receivedAt);
      if(book.symbol!==contract.symbol||!networkBookStateAllowed(event,contract,book.state))return unavailable('quote_identity_or_state');
      const fresh=Number.isFinite(maxAgeMs)&&updated>=start&&updated<end&&updated<=received&&received<=at
        &&at-updated<=maxAgeMs&&at-received<=maxAgeMs;
      if(book.state!=='active'){
        const inactive=unavailable('quote_identity_or_state');
        if(!network||book.state!=='inactive')return inactive;
        if(!fresh)return unavailable('quote_stale');
        // The page remains unavailable as an active feed. Distinguish an agreeing
        // inactive copy from a contradictory book during native-ticket corroboration.
        const evidence=network.evidence;
        return {...inactive,matchingInactiveBook:evidence?.kind==='companion-public-book'&&evidence.quoteState==='inactive'
          &&evidence.eventId===event.id&&evidence.instrumentId===contract.id&&evidence.symbol===contract.symbol
          &&evidence.sourceUrl===observation.sourceUrl&&evidence.roundKey===observation.roundKey&&network.pairs.length===2
          &&['YES','NO'].every(side=>network.pairs.some(pair=>pair.side===side&&pair.threshold===observation.terms.threshold&&pair.condition===condition
            &&['bid','ask'].every(key=>pair[key]===null||book.book[side][key]===null||pair[key]===book.book[side][key])))};
      }
      if(!fresh)return unavailable('quote_stale');
      const direct=(observation.pairs||[]).filter(pair=>pair.provenance==='visible-dom');
      const price=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100;
      if(!direct.length||direct.length>2||new Set(direct.map(pair=>pair.side)).size!==direct.length
        ||direct.some(pair=>!['YES','NO'].includes(pair.side)||pair.threshold!==observation.terms.threshold||pair.condition!==condition
          ||!price(pair.bid)||!price(pair.ask)||pair.bid>pair.ask
          ||!(at-Date.parse(pair.observedAt)>=0&&at-Date.parse(pair.observedAt)<5000)))return unavailable('dom_quote_not_corroborated');
      const binding=JSON.stringify([observation.sourceUrl,observation.roundKey,start,end,observation.terms.threshold,
        observation.terms.condition,event.id,contract.id,contract.symbol,condition,direct.map(pair=>pair.side).sort()]);
      if(corroboration?.binding!==binding)corroboration=null;
      const exact=direct.every(pair=>book.book[pair.side].bid===pair.bid&&book.book[pair.side].ask===pair.ask);
      if(exact&&(!corroboration||updated>corroboration.bookUpdatedAt)){
        corroboration={binding,instrumentId:contract.id,bookUpdatedAt:updated,
          at:Math.min(...direct.map(pair=>Date.parse(pair.observedAt))),side:direct[0].side};
      }
      if(!corroboration||!(at-corroboration.at>=0&&at-corroboration.at<5000))return unavailable('dom_quote_not_corroborated');
      const evidence={kind:'public-marketdata',sourceUrl:observation.sourceUrl,roundKey:observation.roundKey,eventId:event.id,
        instrumentId:contract.id,symbol:contract.symbol,sourceUpdatedAt:book.updatedAt,receivedAt:record.receivedAt,
        domCorroboratedSide:corroboration.side,domCorroboratedAt:new Date(corroboration.at).toISOString(),
        bidVenueTimestamp:book.bidVenueTimestamp,askVenueTimestamp:book.askVenueTimestamp,quoteState:book.state,
        ...(event.state===undefined?{}:{eventState:event.state}),
        ...(contract.tradability===undefined?{}:{contractTradability:contract.tradability})};
      const pairs=['YES','NO'].map(side=>({side,
        threshold:observation.terms.threshold,condition,bid:book.book[side].bid,ask:book.book[side].ask,
        observedAt:book.updatedAt,provenance:'page-public-feed',thresholdProvenance:'About'}));
      return {status:'verified',pairs,sourceHealth:{lastReadAt:new Date(at).toISOString(),lastSourceUpdateAt:book.updatedAt,sourceStatus:'fresh'},
        evidence,exchangeContractId:contract.id,book:JSON.parse(JSON.stringify(book.book))};
    }
    return {ingest,read,clear(){events.clear();books.clear();corroboration=null;lastReadAt=null;},records:()=>[...events.values(),...books.values()].filter(value=>!value.conflict).map(value=>JSON.parse(JSON.stringify(value)))};
  }
  function createReceiver(win,{now=Date.now,market=()=>root.Market}={}){
    const cache=createCache({now,market});
    function receive(event){
      if(event.source!==win||event.origin!=='https://robinhood.com'||event.data?.channel!==CHANNEL||event.data?.type!=='record')return;
      cache.ingest(event.data.record);
    }
    win.addEventListener('message',receive);
    win.postMessage({channel:CHANNEL,type:'ready'},'https://robinhood.com');
    return {read:cache.read,clear:cache.clear,stop(){win.removeEventListener('message',receive);cache.clear();}};
  }
  const api={CHANNEL,classifyRequest,sanitizeResponse,sanitizeRecord,matchNetworkIdentity,networkBookStateAllowed,readNetwork,createCache,createReceiver};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  else{
    root.PublicQuoteFeed=Object.freeze(api);
    if(root.chrome?.runtime?.id&&typeof root.addEventListener==='function')root.PublicQuoteBridge=createReceiver(root);
  }
})(globalThis);
