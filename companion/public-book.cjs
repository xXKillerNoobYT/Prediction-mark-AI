'use strict';
const Feed=require('../extension/public-quote-feed.js');
const Market=require('../extension/market.js');
const {createHash}=require('node:crypto');
const MAX_BYTES=262144;
const MAX_INSTRUMENTS=8;
// Retry timing only. Expired inputs never enter the verified evidence map.
function ordinaryExpiredPoll(history,quote){
  const id=quote.instrumentId,stamp=Date.parse(quote.updatedAt),prior=history.get(id);
  if(prior?stamp<prior.stamp:history.size>=MAX_INSTRUMENTS)return false;
  const digest=createHash('sha256').update(JSON.stringify(quote)).digest('hex');
  if(prior&&stamp===prior.stamp&&digest!==prior.digest){
    prior.digest=null; // Neither version can restore ordinary pacing at this timestamp.
    return false;
  }
  history.set(id,{stamp,digest});
  return true;
}
const TRANSIENT=new Set(['request_timeout','network_unavailable','http_unavailable','rate_limited']);
const REASONS=new Set(['response_invalid','identity_invalid','network_identity_unverified','quote_identity_or_state','quote_stale','book_incomplete',
  'source_regressed','conflicting_quote','body_too_large','body_unavailable','body_invalid',...TRANSIENT]);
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
    while(true){assertLive();let part;
      try{part=await reader.read();}catch{assertLive();throw Error('network_unavailable');}
      assertLive();if(part.done)break;size+=part.value.byteLength;
      if(size>MAX_BYTES){await reader.cancel();throw Error('body_too_large');}chunks.push(Buffer.from(part.value));}
  }finally{reader.releaseLock();}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Error('body_invalid');}
}
function createPublicBookReader({fetchImpl=globalThis.fetch,now=Date.now,timeoutMs=2000,observationMaxAge=()=>4999}={}){
  let entry=null,pending=null;
  const unavailable=reason=>({status:'unavailable',reason,records:[]});
  function result(current){
    if(!current.records)return unavailable(current.reason||'not_read');
    const checked=Feed.readNetwork(identity(current.sourceUrl,current.records[0],now()),{status:'fresh',records:current.records},now(),Market,observationMaxAge());
    return checked.status==='verified'?{status:'fresh',reason:current.reason||null,records:structuredClone(current.records)}:unavailable(checked.reason);
  }
  async function refresh(current,request){
    const startedAt=now(),deadlineAt=startedAt+timeoutMs,priorRecords=current.records,prior=current.lastQuote;
    let timer,live=true,activeController=null,hardFailure=null,identityChanged=false,rateLimited=false,retryAfterAt=0;
    let currentBinding=null,quoteStateChanged=false,priorBookContradicted=false,expiredQuote=null;const inactiveIds=new Set();
    const unverifiedState=()=>currentBinding?inactiveIds.has(currentBinding.contract.id)
      &&!Feed.networkBookStateAllowed(currentBinding.event,currentBinding.contract,'inactive'):inactiveIds.size>0;
    function assertOverall(){
      const at=now();
      if(!live||at<startedAt||at>=deadlineAt)throw Error('request_timeout');
    }
    function binding(record){
      return Feed.matchNetworkIdentity(identity(current.sourceUrl,record,now()),record,now(),Market);
    }
    const bindingKey=bound=>bound&&JSON.stringify([bound.event.id,bound.event.name,bound.event.longDescription,bound.contract]);
    const priorBinding=bindingKey(priorRecords?.[0]&&binding(priorRecords[0]));
    function inspectRecord(record){
      if(record.type==='event'){
        const bound=binding(record);if(!bound)throw Error('network_identity_unverified');
        currentBinding=bound;
        if(!Feed.networkBookStateAllowed(bound.event,bound.contract,'active')||unverifiedState())throw Error('quote_identity_or_state');
        if(priorRecords&&bindingKey(bound)!==priorBinding)identityChanged=true;
        return;
      }
      const quote=record.value,stamp=Date.parse(quote.updatedAt),received=Date.parse(record.receivedAt),at=now();
      if(prior?.value.instrumentId===quote.instrumentId&&prior.value.state!==quote.state)quoteStateChanged=true;
      if(!['active','inactive'].includes(quote.state)||prior?.value.instrumentId===quote.instrumentId&&prior.value.symbol!==quote.symbol)throw Error('quote_identity_or_state');
      if(quote.state==='inactive'){
        inactiveIds.add(quote.instrumentId);
        if(currentBinding&&unverifiedState())throw Error('quote_identity_or_state');
      }
      const seen=current.quoteEvidence.get(quote.instrumentId),previous=seen&&Date.parse(seen.record.value.updatedAt);
      const limit=observationMaxAge();
      if(!(Number.isFinite(limit)&&stamp<=received&&received<=at&&at-stamp<=limit&&at-received<=limit)){
        // A valid but old source heartbeat is never a usable quote. Distinguish
        // it from clock errors, regressions and contradictory evidence for pacing.
        if(Number.isFinite(limit)&&stamp<=received&&received<=at&&at-received<=limit&&at-stamp>limit
          &&(!seen||stamp>previous||stamp===previous&&!seen.conflicted&&JSON.stringify(quote)===JSON.stringify(seen.record.value)))
          expiredQuote=quote;
        throw Error('quote_stale');
      }
      if(seen){
        if(quote.symbol!==seen.record.value.symbol)throw Error('quote_identity_or_state');
        if(stamp<previous)throw Error('source_regressed');
        if(stamp===previous&&(seen.conflicted||JSON.stringify(quote)!==JSON.stringify(seen.record.value))){
          seen.conflicted=true;throw Error('conflicting_quote');
        }
      }else if(current.quoteEvidence.size>=MAX_INSTRUMENTS)throw Error('network_identity_unverified');
      // Quote ordering survives a failed metadata peer and later refreshes.
      if(!seen||stamp>previous)current.quoteEvidence.set(quote.instrumentId,{record,conflicted:false});
      if(prior?.value.instrumentId===quote.instrumentId){
        if(stamp>Date.parse(prior.value.updatedAt)&&JSON.stringify(quote.book)!==JSON.stringify(prior.value.book))priorBookContradicted=true;
      }
    }
    async function attempt(budget){
      const controller=new AbortController(),attemptDeadline=Math.min(deadlineAt,now()+budget);let active=true,attemptTimer;
      activeController=controller;
      function assertLive(){
        assertOverall();
        if(!active||controller.signal.aborted||now()>=attemptDeadline)throw Error('request_timeout');
      }
      async function fetchRecords(target){
        try{
          assertLive();let response;
          try{response=await fetchImpl(target.url,{method:'GET',credentials:'omit',redirect:'error',headers:{Accept:'application/json'},signal:controller.signal});}
          catch{assertLive();throw Error('network_unavailable');}
          assertLive();
          if(response.redirected||response.url&&response.url!==target.url)throw Error('response_invalid');
          if(response.status===429){
            rateLimited=true;
            const value=response.headers.get('retry-after'),seconds=value&&/^\d+$/.test(value.trim())?Number(value):null;
            const until=seconds!==null?now()+seconds*1000:Date.parse(value);
            if(Number.isFinite(until)&&until>now())retryAfterAt=Math.max(retryAfterAt,until);
            throw Error('rate_limited');
          }
          if(response.status===408||response.status>=500&&response.status<=599)throw Error('http_unavailable');
          if(response.status!==200||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('response_invalid');
          const raw=await body(response,assertLive);assertLive();
          const records=Feed.sanitizeResponse(target,raw,new Date(now()).toISOString());
          if(records.length!==1)throw Error('identity_invalid');
          inspectRecord(records[0]);return records[0];
        }catch(error){
          // A finished attempt cannot change retention decisions for its retry.
          if(active&&live&&!TRANSIENT.has(error?.message))hardFailure=error?.message||'request_failed';
          throw error;
        }
      }
      async function capture(){
        const known=prior?.value.instrumentId;
        const quoteRequest=id=>Feed.classifyRequest('https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+id);
        // Validate each parallel response as it arrives, including contradictions
        // received while its peer hangs. Fresh metadata still binds the chosen ID.
        const bookRead=known?fetchRecords(quoteRequest(known)):null;bookRead?.catch(()=>{});
        const event=await fetchRecords(request);assertLive();
        const observation=identity(current.sourceUrl,event,now()),bound=binding(event);
        if(!bound)throw Error('network_identity_unverified');
        let quote=known===bound.contract.id?await bookRead:await fetchRecords(quoteRequest(bound.contract.id));
        assertLive();
        const checked=Feed.readNetwork(observation,{status:'fresh',records:[event,quote]},now(),Market,observationMaxAge());
        if(checked.status!=='verified')throw Error(checked.reason);
        if(prior?.value.instrumentId===quote.value.instrumentId&&quote.value.updatedAt===prior.value.updatedAt)quote=prior;
        return [event,quote];
      }
      try{return await Promise.race([capture(),new Promise((_,reject)=>{
        attemptTimer=setTimeout(()=>{active=false;controller.abort();reject(Error('request_timeout'));},Math.max(0,attemptDeadline-now()));
      })]);}
      finally{active=false;clearTimeout(attemptTimer);controller.abort();}
    }
    async function captureWithRetry(){
      for(let index=0;index<2;index++){
        assertOverall();
        // Cold discovery can require sequential metadata and book requests. Only
        // a warm recovery reserves half its budget for a timed-out first attempt.
        const remaining=deadlineAt-now(),budget=index===0&&priorRecords?Math.max(1,Math.floor(timeoutMs/2)):remaining;
        try{return await attempt(budget);}
        catch(error){
          if(unverifiedState())throw Error('quote_identity_or_state');
          if(hardFailure||identityChanged||rateLimited||!TRANSIENT.has(error?.message)||index===1
            ||error.message==='request_timeout'&&budget>=remaining)throw error;
        }
      }
    }
    try{
      const records=await Promise.race([captureWithRetry(),new Promise((_,reject)=>{
        timer=setTimeout(()=>{live=false;activeController?.abort();reject(Error('request_timeout'));},timeoutMs);
      })]);
      assertOverall();
      current.expiredPolls.delete(records[1].value.instrumentId);
      current.records=records;current.lastQuote=records[1];current.failures=0;current.reason=null;current.nextAt=now()+1000;
    }catch(error){
      const reason=hardFailure||(unverifiedState()?'quote_identity_or_state':rateLimited?'rate_limited':error?.message);
      current.reason=REASONS.has(reason)?reason:'request_failed';
      current.records=TRANSIENT.has(reason)&&!identityChanged&&!quoteStateChanged&&!priorBookContradicted?priorRecords:null;
      if(current.records&&result(current).status!=='fresh')current.records=null;
      const expiredOnly=reason==='quote_stale'&&expiredQuote&&currentBinding&&!rateLimited&&!quoteStateChanged
        &&expiredQuote.instrumentId===currentBinding.contract.id&&expiredQuote.symbol===currentBinding.contract.symbol
        &&Feed.networkBookStateAllowed(currentBinding.event,currentBinding.contract,expiredQuote.state)
        &&ordinaryExpiredPoll(current.expiredPolls,expiredQuote);
      // Keep the normal one-second cadence for valid expired responses. Never
      // retry inside this read or restore the prior book for an expired source.
      current.failures=expiredOnly?0:Math.min(5,current.failures+1);
      const delay=current.records&&reason!=='rate_limited'?1000:Math.min(30000,1000*2**current.failures);
      current.nextAt=Math.max(now()+delay,retryAfterAt);
    }finally{live=false;clearTimeout(timer);activeController?.abort();}
  }
  return {async read(sourceUrl){
    const request=requestFor(sourceUrl);if(!request)return unavailable('source_url_invalid');
    if(pending&&entry?.sourceUrl!==sourceUrl)return unavailable('reader_busy');
    if(entry?.sourceUrl!==sourceUrl)entry={sourceUrl,records:null,reason:'not_read',nextAt:0,failures:0,quoteEvidence:new Map(),expiredPolls:new Map()};
    const current=entry;
    if(!pending&&now()>=current.nextAt)pending=refresh(current,request).finally(()=>{pending=null;});
    if(pending)await pending;
    return result(current);
  }};
}
module.exports={createPublicBookReader,requestFor};
