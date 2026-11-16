'use strict';
const Feed=require('../extension/public-quote-feed.js');
const Market=require('../extension/market.js');
const MAX_BYTES=262144;
function requestFor(sourceUrl){
  if(typeof sourceUrl!=='string'||!/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]{1,200}$/.test(sourceUrl))return null;
  return Feed.classifyRequest('https://api.robinhood.com/prediction-markets/v1/events/'+new URL(sourceUrl).pathname.slice(8)+'?hydrateContractGroups=true');
}
function identity(sourceUrl,record,at){
  const event=record?.value,terms=Market.parseAbout(event?.longDescription,event?.name,null);
  return terms?{sourceUrl,title:event.name,terms,window:terms.window,observedAt:new Date(at).toISOString(),
    roundKey:Market.roundKey(terms.window,terms.threshold,sourceUrl),pairs:[]}:null;
}
async function body(response,assertLive){
  assertLive();
  if(!response.body?.getReader)throw Error('body_unavailable');
  const reader=response.body.getReader(),chunks=[];let size=0;
  try{
    while(true){assertLive();const part=await reader.read();assertLive();if(part.done)break;size+=part.value.byteLength;
      if(size>MAX_BYTES){await reader.cancel();throw Error('body_too_large');}chunks.push(Buffer.from(part.value));}
  }finally{reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function createPublicBookReader({fetchImpl=globalThis.fetch,now=Date.now,timeoutMs=2000}={}){
  let entry=null,pending=null;
  const unavailable=reason=>({status:'unavailable',reason,records:[]});
  function result(current){
    if(!current.records)return unavailable(current.reason||'not_read');
    const checked=Feed.readNetwork(identity(current.sourceUrl,current.records[0],now()),{status:'fresh',records:current.records},now(),Market);
    return checked.status==='verified'?{status:'fresh',reason:null,records:structuredClone(current.records)}:unavailable(checked.reason);
  }
  async function refresh(current,request){
    const controller=new AbortController(),startedAt=now(),deadlineAt=startedAt+timeoutMs;let timer,live=true;
    function assertLive(){
      const at=now();
      if(!live||controller.signal.aborted||at<startedAt||at>=deadlineAt)throw Error('request_timeout');
    }
    async function fetchRecords(target){
      assertLive();
      const response=await fetchImpl(target.url,{method:'GET',credentials:'omit',redirect:'error',headers:{Accept:'application/json'},signal:controller.signal});
      assertLive();
      if(response.status!==200||response.redirected||response.url&&response.url!==target.url
        ||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('response_invalid');
      const raw=await body(response,assertLive);assertLive();
      const records=Feed.sanitizeResponse(target,raw,new Date(now()).toISOString());
      if(records.length!==1)throw Error('identity_invalid');return records[0];
    }
    async function capture(){
      const prior=current.lastQuote,known=prior?.value.instrumentId;
      const quoteRequest=id=>Feed.classifyRequest('https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+id);
      // The prior ID only schedules a parallel read. Fresh metadata must bind it
      // again before any result can be returned to the extension.
      const bookRead=known?fetchRecords(quoteRequest(known)):null;
      bookRead?.catch(()=>{});
      const event=await fetchRecords(request);assertLive();
      const observation=identity(current.sourceUrl,event,now());
      const bound=Feed.matchNetworkIdentity(observation,event,now(),Market);
      if(!bound)throw Error('network_identity_unverified');
      let quote=known===bound.contract.id?await bookRead:await fetchRecords(quoteRequest(bound.contract.id));
      assertLive();
      const checked=Feed.readNetwork(observation,{status:'fresh',records:[event,quote]},now(),Market);
      if(checked.status!=='verified')throw Error(checked.reason);
      const stamp=Date.parse(quote.value.updatedAt);
      if(current.conflictId===quote.value.instrumentId&&stamp<=current.conflictAt)throw Error('conflicting_quote');
      if(prior?.value.instrumentId===quote.value.instrumentId){
        const previous=Date.parse(prior.value.updatedAt);
        if(stamp<previous)throw Error('source_regressed');
        if(stamp===previous){
          if(JSON.stringify(quote.value)!==JSON.stringify(prior.value))throw Error('conflicting_quote');
          quote=prior;
        }
      }
      return [event,quote];
    }
    try{
      const records=await Promise.race([capture(),new Promise((_,reject)=>{timer=setTimeout(()=>{live=false;controller.abort();reject(Error('request_timeout'));},timeoutMs);})]);
      assertLive();
      current.records=records;current.lastQuote=records[1];current.failures=0;current.reason=null;current.nextAt=now()+1000;
      current.conflictId=null;current.conflictAt=null;
    }catch(error){
      if(error?.message==='conflicting_quote'&&current.lastQuote){
        current.conflictId=current.lastQuote.value.instrumentId;current.conflictAt=Date.parse(current.lastQuote.value.updatedAt);
      }
      current.records=null;current.failures=Math.min(5,current.failures+1);current.nextAt=now()+Math.min(30000,1000*2**current.failures);
      current.reason=['response_invalid','identity_invalid','network_identity_unverified','quote_identity_or_state','quote_stale','book_incomplete',
        'source_regressed','conflicting_quote','body_too_large','body_unavailable','request_timeout'].includes(error?.message)?error.message:'request_failed';
    }finally{live=false;clearTimeout(timer);controller.abort();}
  }
  return {async read(sourceUrl){
    const request=requestFor(sourceUrl);if(!request)return unavailable('source_url_invalid');
    if(pending&&entry?.sourceUrl!==sourceUrl)return unavailable('reader_busy');
    if(entry?.sourceUrl!==sourceUrl)entry={sourceUrl,records:null,reason:'not_read',nextAt:0,failures:0};
    const current=entry;
    if(!pending&&now()>=current.nextAt)pending=refresh(current,request).finally(()=>{pending=null;});
    if(pending)await pending;
    return result(current);
  }};
}
module.exports={createPublicBookReader,requestFor};
