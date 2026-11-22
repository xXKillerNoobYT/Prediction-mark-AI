(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&!!module.exports;
  const Public=node?require('./public-records.js'):root.PublicRecords,Market=node?require('./market.js'):root.Market;
  const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,HEX=/^[a-f0-9]{64}$/;
  const IDENTITY_KEYS=['sourceUrl','eventId','instrumentId','symbol','title','window','threshold','condition'];
  const PROOF_KEYS=['status','identityFingerprint','observedAt','resolutionTime','settlementTime','value','winner','source','derivation'];
  const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
  function exact(value,keys,optional=[]){
    if(!value||typeof value!=='object'||Array.isArray(value))return false;
    const prototype=Object.getPrototypeOf(value);if(prototype!==Object.prototype&&prototype!==null)return false;
    const descriptors=Object.getOwnPropertyDescriptors(value),names=Reflect.ownKeys(descriptors);
    return names.every(key=>typeof key==='string'&&(keys.includes(key)||optional.includes(key))&&'value'in descriptors[key])
      &&keys.every(key=>Object.hasOwn(descriptors,key));
  }
  const time=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value?Date.parse(value):NaN;
  const fresh=(value,now)=>Number.isFinite(time(value))&&now>=time(value)&&now-time(value)<5000;
  function canonicalIdentity(value,withFingerprint=false){
    if(!exact(value,IDENTITY_KEYS,withFingerprint?['fingerprint']:[])||withFingerprint&&!HEX.test(value.fingerprint||'')
      ||typeof value.sourceUrl!=='string'||!/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]{1,200}$/.test(value.sourceUrl)
      ||typeof value.eventId!=='string'||!UUID.test(value.eventId)||typeof value.instrumentId!=='string'||!UUID.test(value.instrumentId)
      ||typeof value.symbol!=='string'||!/^KXBTC15M-[A-Z0-9-]{1,64}$/.test(value.symbol)
      ||typeof value.title!=='string'||typeof value.threshold!=='string'||Market.normalizeThreshold(value.threshold)!==value.threshold
      ||typeof value.condition!=='string'||value.condition.length>=1500||!exact(value.window,['start','end']))return null;
    const start=time(value.window.start),end=time(value.window.end);
    if(!Number.isFinite(start)||start%900000!==0||end-start!==900000)return null;
    const terms=Market.parseAbout(`Will the price of Bitcoin be at or above the $${value.threshold} target price? `+value.condition,value.title,value.window);
    if(!terms||terms.condition!==value.condition)return null;
    // Keep this order identical to companion/public-settlement.cjs's hashed identity.
    return {sourceUrl:value.sourceUrl,eventId:value.eventId,instrumentId:value.instrumentId,symbol:value.symbol,title:value.title,
      window:{start:value.window.start,end:value.window.end},threshold:value.threshold,condition:value.condition};
  }
  function captureIdentity(observation,binding,now=Date.now()){
    try{
      if(!Number.isFinite(now)||now<0||!['roundKey','sourceUrl','contractFingerprint'].every(key=>Object.hasOwn(binding||{},key)&&typeof binding[key]==='string'))return null;
      const o=Public.sanitizeObservation(observation),start=time(o.window?.start),end=time(o.window?.end),quotes=Public.quoteStatuses(o,now,5000);
      if(!o.terms||o.conflicts.length||now<start||now>=end||!fresh(o.observedAt,now)||time(o.observedAt)<start
        ||!Public.sourceFresh(o.sourceHealth,now)||binding.roundKey!==o.roundKey||binding.sourceUrl!==o.sourceUrl
        ||binding.contractFingerprint!==Public.contractFingerprint(o)
        ||['source','condition','averaging','cutoff','provenance','threshold'].some(key=>observation.terms?.[key]!==o.terms[key])
        ||!['YES','NO'].every(side=>(quotes[side]?.bidStatus==='fresh'||quotes[side]?.askStatus==='fresh')))return null;
      const evidence=['YES','NO'].map(side=>o.pairs.find(pair=>pair.side===side)?.quoteEvidence);
      if(evidence.some(e=>!e||!['sourceUpdatedAt','receivedAt','validatedAt'].every(key=>fresh(e[key],now))
        ||e.kind==='companion-public-book'&&(!fresh(e.identityVerifiedAt,now)||!fresh(e.metadataReceivedAt,now))
        ||e.kind==='public-marketdata'&&!fresh(e.domCorroboratedAt??e.validatedAt,now))
        ||evidence.some(e=>e.eventId!==evidence[0].eventId||e.instrumentId!==evidence[0].instrumentId||e.symbol!==evidence[0].symbol))return null;
      const e=evidence[0],identity=canonicalIdentity({sourceUrl:o.sourceUrl,eventId:e.eventId,instrumentId:e.instrumentId,symbol:e.symbol,
        title:o.title,window:o.window,threshold:o.terms.threshold,condition:o.terms.condition});
      return identity?freeze(identity):null;
    }catch{return null;}
  }
  async function digest(identity){
    const text=JSON.stringify(identity);
    if(node)return require('node:crypto').createHash('sha256').update(text).digest('hex');
    const bytes=new TextEncoder().encode(text),hash=await root.crypto.subtle.digest('SHA-256',bytes);
    return Array.from(new Uint8Array(hash),value=>value.toString(16).padStart(2,'0')).join('');
  }
  const units=value=>{const [whole,part='']=value.replace(/,/g,'').split('.');return BigInt(whole)*100000000n+BigInt(part.padEnd(8,'0'));};
  async function verifyTerminalProof(identity,response,now=Date.now()){
    try{
      const original=canonicalIdentity(identity);
      if(!original||!Number.isFinite(now)||now<0||!exact(response,['status','identity','proof'])||response.status!=='settled')return null;
      const returned=canonicalIdentity(response.identity,true),p=response.proof;
      if(!returned||JSON.stringify(original)!==JSON.stringify(returned)||!exact(p,PROOF_KEYS,['reason'])
        ||Object.hasOwn(p,'reason')&&p.reason!==null||p.status!=='settled'||!HEX.test(p.identityFingerprint||'')
        ||p.source!=='robinhood-reported-settlement-value'||p.derivation!=='exact-about-at-or-above'
        ||typeof p.value!=='string'||!/^\d{1,12}(?:\.\d{1,8})?$/.test(p.value)||!['YES','NO'].includes(p.winner))return null;
      const observed=time(p.observedAt),resolved=time(p.resolutionTime),settled=time(p.settlementTime),end=time(original.window.end);
      if(resolved!==end||!fresh(p.observedAt,now)||!Number.isFinite(settled)||settled<end||settled>observed
        ||end>now||p.winner!==(units(p.value)>=units(original.threshold)?'YES':'NO'))return null;
      // Copy before awaiting browser crypto; callers retain their own activation/worker lease.
      const proof={status:'settled',reason:null,identityFingerprint:p.identityFingerprint,observedAt:p.observedAt,resolutionTime:p.resolutionTime,
        settlementTime:p.settlementTime,value:p.value,winner:p.winner,source:p.source,derivation:p.derivation};
      const returnedFingerprint=response.identity.fingerprint,expected=await digest(original);
      return expected===returnedFingerprint&&expected===proof.identityFingerprint?freeze(proof):null;
    }catch{return null;}
  }
  const api={captureIdentity,verifyTerminalProof};if(node)module.exports=api;root.PublicSettlementProof=api;
})(globalThis);
