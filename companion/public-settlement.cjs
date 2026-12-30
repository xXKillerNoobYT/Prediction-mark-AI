'use strict';
const {createHash}=require('node:crypto');
const {requestFor}=require('./public-book.cjs');
const Feed=require('../extension/public-quote-feed.js');
const Market=require('../extension/market.js');
const Public=require('../extension/public-records.js');
const Proof=require('../extension/public-settlement-proof.js');
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const iso=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function sanitizeIdentity(input){
  if(!input||!requestFor(input.sourceUrl)||!UUID.test(input.eventId||'')||!UUID.test(input.instrumentId||'')
    ||typeof input.symbol!=='string')return null;
  const threshold=Market.normalizeThreshold(input.threshold),start=iso(input.window?.start),end=iso(input.window?.end);
  if(!threshold||!start||!end||Date.parse(end)-Date.parse(start)!==900000||Date.parse(start)%900000!==0)return null;
  const terms=Market.parseAbout(`Will the price of Bitcoin be at or above the $${threshold} target price? ${input.condition}`,input.title,{start,end});
  if(!terms||terms.condition!==input.condition||!Market.matchesQuoteSymbol(input.symbol,terms))return null;
  const value={sourceUrl:input.sourceUrl,eventId:input.eventId,instrumentId:input.instrumentId,symbol:input.symbol,
    title:input.title,window:{start,end},threshold,condition:terms.condition};
  const fingerprint=hash(value);
  return input.fingerprint&&input.fingerprint!==fingerprint?null:{...value,fingerprint};
}
function identityFromObservation(observation){
  if(typeof observation?.terms?.condition==='string'&&observation.terms.condition.startsWith('Will BTC be at or above ')){
    const binding={roundKey:observation.roundKey,sourceUrl:observation.sourceUrl,contractFingerprint:Public.contractFingerprint(observation)};
    return sanitizeIdentity(Proof.captureIdentity(observation,binding,Date.parse(observation.observedAt)));
  }
  const evidence=observation?.pairs?.map(pair=>pair.quoteEvidence).filter(Boolean)||[];
  if(!evidence.length||evidence.some(item=>item.eventId!==evidence[0].eventId||item.instrumentId!==evidence[0].instrumentId
    ||item.symbol!==evidence[0].symbol))return null;
  return sanitizeIdentity({...evidence[0],title:observation.title,window:observation.window,
    threshold:observation.terms?.threshold,condition:observation.terms?.condition});
}
function settlementValue(value){
  return typeof value==='string'&&/^\d{1,12}(?:\.\d{1,8})?$/.test(value)?value:null;
}
function units(value){const [whole,part='']=value.replace(/,/g,'').split('.');return BigInt(whole)*100000000n+BigInt(part.padEnd(8,'0'));}
function parseSettlement(raw,identity,at){
  const request=requestFor(identity.sourceUrl),records=Feed.sanitizeResponse(request,raw,new Date(at).toISOString());
  const event=records[0]?.value;
  if(records.length!==1||event?.id!==identity.eventId||event.name!==identity.title)return null;
  const terms=Market.parseAbout(event.longDescription,event.name,identity.window);
  if(!terms||terms.threshold!==identity.threshold||terms.condition!==identity.condition
    ||!Market.matchesQuoteSymbol(identity.symbol,terms))return null;
  const contracts=Object.values(raw.event.eventContracts).filter(c=>c.id===identity.instrumentId);
  if(contracts.length!==1)return null;
  const c=contracts[0],cutoff=Date.parse(identity.window.end),settled=iso(c.settlementTime),resolved=iso(c.resolutionTime);
  const value=settlementValue(c.expirationValue);
  const label=typeof c.displayShortName==='string'&&/^\$([\d,.]+) or above$/.exec(c.displayShortName);
  if(c.eventId!==identity.eventId||c.symbol!==identity.symbol||iso(c.openDate)!==identity.window.start
    ||Market.normalizeThreshold(c.floorStrikeValue)!==identity.threshold
    ||!label||Market.normalizeThreshold(label[1])!==identity.threshold
    ||raw.event.state!=='ARSENAL_EVENT_STATE_INACTIVE'||c.tradability!=='EVENT_CONTRACT_TRADABILITY_UNTRADABLE'
    ||c.multiplier!=='1'||resolved!==identity.window.end||!settled||Date.parse(settled)<cutoff||Date.parse(settled)>at
    ||cutoff>at||value===null)return null;
  return {status:'settled',reason:null,identityFingerprint:identity.fingerprint,observedAt:new Date(at).toISOString(),
    resolutionTime:resolved,settlementTime:settled,value,winner:units(value)>=units(identity.threshold)?'YES':'NO',
    source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'};
}
function createPublicSettlementReader({fetchImpl=globalThis.fetch,now=Date.now,timeoutMs=2000}={}){
  let active=null,closed=false;
  const unavailable=reason=>({status:'unknown',reason});
  async function read(input){
    const identity=sanitizeIdentity(input),started=now();
    if(closed)return unavailable('closed');
    if(!identity||!Number.isFinite(started)||Date.parse(identity.window.end)>started)return unavailable('identity_or_cutoff_unverified');
    if(active)return unavailable('reader_busy');
    const controller=new AbortController(),operation={controller};active=operation;let timer,live=true;
    const deadline=started+Math.max(1,Math.min(2000,timeoutMs));
    const check=()=>{if(closed||!live||controller.signal.aborted||now()<started||now()>=deadline)throw Error('request_timeout');};
    async function capture(){
      check();const request=requestFor(identity.sourceUrl);
      const response=await fetchImpl(request.url,{method:'GET',credentials:'omit',redirect:'error',headers:{Accept:'application/json'},signal:controller.signal});check();
      if(response.status!==200||response.redirected||response.url&&response.url!==request.url
        ||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('response_invalid');
      const reader=response.body?.getReader?.();if(!reader)throw Error('response_invalid');
      const chunks=[];let size=0;
      try{while(true){check();const part=await reader.read();check();if(part.done)break;size+=part.value.byteLength;
        if(size>262144){await reader.cancel();throw Error('response_too_large');}chunks.push(Buffer.from(part.value));}}
      finally{reader.releaseLock();}
      const raw=JSON.parse(Buffer.concat(chunks).toString('utf8'));check();
      return parseSettlement(raw,identity,now())||unavailable('settlement_unverified');
    }
    try{return await Promise.race([capture(),new Promise((_,reject)=>{timer=setTimeout(()=>{
      live=false;controller.abort();reject(Error('request_timeout'));
    },Math.max(0,deadline-now()));})]);}
    catch(error){return unavailable(['response_invalid','response_too_large','request_timeout'].includes(error?.message)?error.message:'request_failed');}
    finally{live=false;clearTimeout(timer);controller.abort();if(active===operation)active=null;}
  }
  return {read,close(){closed=true;active?.controller.abort();}};
}
module.exports={createPublicSettlementReader,sanitizeIdentity,identityFromObservation,parseSettlement};
