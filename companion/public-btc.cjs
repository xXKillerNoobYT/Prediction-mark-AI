'use strict';

const PAIR_ID='3d961844-d360-45fc-989b-f6fca761d511';
const QUOTE_URL=`https://api.robinhood.com/marketdata/forex/quotes/?ids=${PAIR_ID}`;
const MAX_BYTES=16384;

async function readBody(response){
  if(!response.body?.getReader)throw Error('body_unavailable');
  const reader=response.body.getReader(),chunks=[];let bytes=0;
  try{
    while(true){
      const part=await reader.read();if(part.done)break;
      bytes+=part.value.byteLength;
      if(bytes>MAX_BYTES){await reader.cancel();throw Error('body_too_large');}
      chunks.push(Buffer.from(part.value));
    }
  }finally{reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createPublicBtcReader({fetchImpl=globalThis.fetch,now=Date.now}={}){
  let cached=null,pending=null,nextAttemptAt=0,failures=0,lastError='not_read';
  function result(){
    const at=now(),stamp=Date.parse(cached?.updatedAt),received=Date.parse(cached?.receivedAt);
    if(!cached||at<stamp||at-stamp>=5000||at<received||at-received>=5000){
      return {status:'unavailable',reason:cached?'source_stale':lastError,spot:null};
    }
    const readAt=new Date(at).toISOString();
    return {status:'fresh',reason:null,spot:{price:cached.price,observedAt:readAt,lastReadAt:readAt,
      lastSourceUpdateAt:cached.updatedAt,sourceStatus:'fresh',
      sourceEvidence:{kind:'robinhood-public-btc',pairId:PAIR_ID,symbol:'BTCUSD',
        sourceUpdatedAt:cached.updatedAt,receivedAt:cached.receivedAt}}};
  }
  async function refresh(){
    try{
      const response=await fetchImpl(QUOTE_URL,{method:'GET',credentials:'omit',redirect:'error',
        headers:{Accept:'application/json'},signal:AbortSignal.timeout(2000)});
      if(!response.ok||response.redirected||response.url&&response.url!==QUOTE_URL
        ||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('response_invalid');
      const body=await readBody(response),quote=body?.results?.[0];
      if(body?.results?.length!==1||quote?.id!==PAIR_ID||quote.symbol!=='BTCUSD'
        ||typeof quote.mark_price!=='string'||!/^\d{1,10}(?:\.\d{1,18})?$/.test(quote.mark_price))throw Error('identity_invalid');
      const price=Number(quote.mark_price),updated=Date.parse(quote.updated_at),received=now();
      if(!Number.isFinite(price)||price<=0||price>1e9||!Number.isFinite(updated)
        ||updated>received||received-updated>=5000)throw Error('source_stale');
      if(cached&&updated<Date.parse(cached.updatedAt))throw Error('source_regressed');
      cached={price:'$'+price.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}),
        updatedAt:new Date(updated).toISOString(),receivedAt:new Date(received).toISOString()};
      failures=0;lastError=null;nextAttemptAt=received+1000;
    }catch(error){
      failures=Math.min(failures+1,5);nextAttemptAt=now()+Math.min(30000,1000*2**failures);
      lastError=['response_invalid','identity_invalid','source_stale','source_regressed','body_too_large','body_unavailable'].includes(error?.message)
        ?error.message:'request_failed';
    }
  }
  return {async read(){
    if(!pending&&now()>=nextAttemptAt)pending=refresh().finally(()=>{pending=null;});
    if(pending)await pending;
    return result();
  }};
}

module.exports={createPublicBtcReader,PAIR_ID,QUOTE_URL};
