'use strict';
const {createHash}=require('node:crypto');
const {observationTimeFresh}=require('../extension/public-records.js');

const PAIR_ID='3d961844-d360-45fc-989b-f6fca761d511';
const QUOTE_URL=`https://api.robinhood.com/marketdata/forex/quotes/?ids=${PAIR_ID}`;
const MAX_BYTES=16384;

function cancelBody(value){try{Promise.resolve(value?.cancel()).catch(()=>{});}catch{}}
async function readBody(response,assertLive,retainReader){
  assertLive();
  if(!response.body?.getReader)throw Error('body_unavailable');
  const reader=response.body.getReader(),chunks=[];let bytes=0;retainReader(reader);
  try{
    while(true){
      assertLive();const part=await reader.read();assertLive();if(part.done)break;
      bytes+=part.value.byteLength;
      if(bytes>MAX_BYTES){cancelBody(reader);throw Error('body_too_large');}
      chunks.push(Buffer.from(part.value));
    }
  }finally{retainReader(null);try{reader.releaseLock();}catch{}}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createPublicBtcReader({fetchImpl=globalThis.fetch,now=Date.now,observationMaxAge=()=>4999}={}){
  let cached=null,pending=null,nextAttemptAt=0,failures=0,lastError='not_read';
  // One fixed instrument. This marker is only consulted for expired responses.
  let expiredPoll=null;
  function cacheFresh(at){
    const stamp=Date.parse(cached?.updatedAt),received=Date.parse(cached?.receivedAt);
    const limit=observationMaxAge();
    return !cached?.conflicted&&observationTimeFresh(stamp,at,limit)&&observationTimeFresh(received,at,limit);
  }
  function result(){
    const at=now();
    if(!cacheFresh(at)){
      return {status:'unavailable',reason:lastError??'source_stale',spot:null};
    }
    const readAt=new Date(at).toISOString();
    return {status:'fresh',reason:null,spot:{price:cached.price,observedAt:readAt,lastReadAt:readAt,
      lastSourceUpdateAt:cached.updatedAt,sourceStatus:'fresh',
      sourceEvidence:{kind:'robinhood-public-btc',pairId:PAIR_ID,symbol:'BTCUSD',
        sourceUpdatedAt:cached.updatedAt,receivedAt:cached.receivedAt}}};
  }
  async function refresh(){
    const started=now(),deadline=started+2000,controller=new AbortController();
    let live=true,timer,activeReader=null,responseBody=null,expiredOnly=false;
    const assertLive=()=>{if(!live||now()<started||now()>=deadline)throw Error('request_timeout');};
    const work=(async()=>{
      assertLive();
      const response=await fetchImpl(QUOTE_URL,{method:'GET',credentials:'omit',redirect:'error',
        headers:{Accept:'application/json'},signal:controller.signal});
      responseBody=response.body;
      try{assertLive();}catch(error){cancelBody(responseBody);throw error;}
      if(!response.ok||response.redirected||response.url&&response.url!==QUOTE_URL
        ||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('response_invalid');
      const body=await readBody(response,assertLive,reader=>{activeReader=reader;}),quote=body?.results?.[0];
      assertLive();
      if(body?.results?.length!==1||quote?.id!==PAIR_ID||quote.symbol!=='BTCUSD'
        ||typeof quote.mark_price!=='string'||!/^\d{1,10}(?:\.\d{1,18})?$/.test(quote.mark_price))throw Error('identity_invalid');
      const price=Number(quote.mark_price),updated=Date.parse(quote.updated_at),received=now();
      if(!Number.isFinite(price)||price<=0||price>1e9||!Number.isFinite(updated)||updated>received)throw Error('source_stale');
      // Compare source decimals before rounding for display, including sub-cent differences.
      const [whole,fraction='']=quote.mark_price.split('.');
      const priceKey=whole.replace(/^0+(?=\d)/,'')+'.'+fraction.replace(/0+$/,'');
      const previous=Date.parse(cached?.updatedAt);
      if(updated<previous)throw Error('source_regressed');
      if(updated===previous&&(cached.conflicted||priceKey!==cached.priceKey)){
        // A fresh contradiction invalidates both versions, including cache
        // fallback and equal-clock replays. Only a later valid quote clears it.
        if(observationTimeFresh(updated,received,observationMaxAge()))cached.conflicted=true;
        throw Error('conflicting_quote');
      }
      if(!observationTimeFresh(updated,received,observationMaxAge())){
        if(expiredPoll&&updated<expiredPoll.stamp)throw Error('source_regressed');
        const digest=createHash('sha256').update(priceKey).digest('hex');
        if(expiredPoll&&updated===expiredPoll.stamp&&digest!==expiredPoll.digest){
          expiredPoll.digest=null;
          throw Error('conflicting_quote');
        }
        expiredPoll={stamp:updated,digest};
        expiredOnly=true;
        throw Error('source_stale');
      }
      return {priceKey,price:'$'+price.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}),
        updatedAt:new Date(updated).toISOString(),receivedAt:new Date(received).toISOString()};
    })();
    try{
      const quote=await Promise.race([work,new Promise((resolve,reject)=>{timer=setTimeout(()=>{
        live=false;controller.abort();cancelBody(activeReader||responseBody);reject(Error('request_timeout'));
      },2000);})]);
      assertLive();cached=quote;expiredPoll=null;
      failures=0;lastError=null;nextAttemptAt=now()+1000;
    }catch(error){
      const failedAt=now();
      failures=expiredOnly?0:Math.min(failures+1,5);nextAttemptAt=failedAt+Math.min(30000,1000*2**failures);
      // If a usable cache survived this failure, its later expiry is a separate event.
      lastError=cacheFresh(failedAt)?null:['response_invalid','identity_invalid','source_stale','source_regressed','conflicting_quote','body_too_large','body_unavailable','request_timeout'].includes(error?.message)
        ?error.message:'request_failed';
    }finally{live=false;clearTimeout(timer);controller.abort();cancelBody(activeReader||responseBody);}
  }
  return {async read(){
    if(!pending&&now()>=nextAttemptAt){const task=refresh().finally(()=>{if(pending===task)pending=null;});pending=task;}
    if(pending)await pending;
    return result();
  }};
}

module.exports={createPublicBtcReader,PAIR_ID,QUOTE_URL};
