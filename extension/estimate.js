(function (root) {
  'use strict';
  const FEE_CENTS = 2;
  const MARGIN_CENTS = 3;
  const Market=typeof module!=='undefined'?require('./market.js'):root.Market;
  const PublicRecords=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;

  // Use the model number's canonical decimal form so whole-cent boundaries do
  // not slip a cent because 0.58 * 100 is a binary floating-point approximation.
  function probabilityRatio(value) {
    const [coefficient, exponentText = '0'] = String(value).split('e');
    const [whole, fraction = ''] = coefficient.split('.');
    const exponent = Number(exponentText) - fraction.length;
    let numerator = BigInt(whole + fraction), denominator = 1n;
    if (exponent >= 0) numerator *= 10n ** BigInt(exponent);
    else denominator = 10n ** BigInt(-exponent);
    return {numerator,denominator};
  }
  function sideRatio(probabilityYes, side, ceiling=1) {
    if (!Number.isFinite(probabilityYes) || probabilityYes < 0 || probabilityYes > 1
      || !['YES','NO'].includes(side)||!Number.isFinite(ceiling)||ceiling<0||ceiling>1) return null;
    // Derive NO from the original forecast before applying the entry ceiling.
    const {numerator:yes,denominator}=probabilityRatio(probabilityYes);
    const numerator=side==='YES'?yes:denominator-yes;
    if(ceiling<1){
      const cap=probabilityRatio(ceiling);
      if(numerator*cap.denominator>cap.numerator*denominator)return cap;
    }
    return {numerator,denominator};
  }
  function sideMaximumCents(probabilityYes, side, tradingFeesCents=FEE_CENTS, ceiling=1) {
    const ratio=sideRatio(probabilityYes,side,ceiling);
    if(!ratio||!Number.isFinite(tradingFeesCents)||tradingFeesCents<0)return null;
    const fee=probabilityRatio(tradingFeesCents);
    const net=100n*ratio.numerator*fee.denominator-(fee.numerator+BigInt(MARGIN_CENTS)*fee.denominator)*ratio.denominator;
    const value = Math.min(99, Number(net/(ratio.denominator*fee.denominator)));
    return value >= 1 ? value : null;
  }
  function originalPair(observation, side) {
    const values = observation.pairs.filter(value => value?.side === side);
    if (values.length !== 1) return null;
    const value = values[0];
    const valid = price => price === null || Number.isFinite(price) && price >= 0 && price <= 100;
    return valid(value.bid) && valid(value.ask) && (Number.isFinite(value.bid) || Number.isFinite(value.ask))
      && (value.bid === null || value.ask === null || value.bid <= value.ask) ? value : null;
  }
  function quoteScenarios(observation, asOfMs, options={}) {
    const o=observation || {},result={},start=Date.parse(o.window?.start),end=Date.parse(o.window?.end);
    const maxAgeMs=Number.isInteger(options.maxAgeMs)&&options.maxAgeMs>0&&options.maxAgeMs<=30000?options.maxAgeMs:30000;
    const identity=Market.roundKey(o.window,o.threshold,o.sourceUrl);
    const identityValid=!!identity&&(!o.roundKey||o.roundKey===identity);
    let verifiedFeed=null;
    const publicFeed=provenance=>['page-public-feed','companion-public-book'].includes(provenance);
    if(o.pairs?.some(pair=>publicFeed(pair?.provenance))){
      try{verifiedFeed=PublicRecords?.sanitizeObservation(o);}catch{}
    }
    for(const side of ['YES','NO']) {
      const pair=Array.isArray(o.pairs)?originalPair(o,side):null;
      if(!pair){result[side]=null;continue;}
      const observedAt=pair.observedAt || o.observedAt,time=Date.parse(observedAt);
      const valid=identityValid&&Market.normalizeThreshold(pair.threshold)===Market.normalizeThreshold(o.threshold)
        &&end-start===900000&&start<=time&&time<=asOfMs&&asOfMs<end&&!o.conflicts?.length
        &&([undefined,'visible-dom','legacy-observation'].includes(pair.provenance)
          ||publicFeed(pair.provenance)&&!verifiedFeed?.conflicts?.length
            &&verifiedFeed?.pairs.some(value=>value.side===side&&value.provenance===pair.provenance
              &&value.observedAt===observedAt&&value.bid===pair.bid&&value.ask===pair.ask));
      const fresh=valid&&asOfMs-time<maxAgeMs;
      result[side]={bid:pair.bid,ask:pair.ask,observedAt,fresh,stale:valid&&!fresh,implied:false,sourceSide:side,provenance:pair.provenance || 'legacy-observation'};
    }
    for(const side of ['YES','NO']) {
      const existing=result[side];
      if(existing?.fresh||existing&&!(options.preferImpliedWhenStale&&existing.stale)||!existing&&o.pairs?.some(pair=>pair?.side===side))continue;
      const other=side==='YES'?'NO':'YES',source=result[other];
      if(!source?.fresh || source.implied || !Number.isFinite(source.bid) || !Number.isFinite(source.ask))continue;
      result[side]={bid:Number((100-source.ask).toFixed(8)),ask:Number((100-source.bid).toFixed(8)),
        observedAt:source.observedAt,fresh:true,implied:true,sourceSide:other,provenance:source.provenance,
        ...(existing?{retainedActualObservedAt:existing.observedAt}:{})};
    }
    return result;
  }
  function buildEstimate(forecast) {
    const f = forecast;
    const o = f?.inputObservation;
    if (!f || f.kind !== 'uncalibrated' || f.method !== 'jev-noul-v1'
      || !/^(?:~)?typesafe\/jev[-\w.]+$/.test(f.model || '')
      || !Number.isFinite(f.probabilityYes) || f.probabilityYes < 0 || f.probabilityYes > 1
      || !Number.isInteger(f.strength) || f.strength < 1 || f.strength > 10
      || !o || !Array.isArray(o.pairs) || !/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(o.sourceUrl || '')
      || !/^[\d,]+\.\d{2}$/.test(o.threshold || '')) return null;
    const start = Date.parse(o.window?.start), end = Date.parse(o.window?.end);
    const observed = Date.parse(o.observedAt), asOf = Date.parse(f.inputAsOf), expiry = Date.parse(f.expiresAt);
    const roundKey = Number.isFinite(start) && Number.isFinite(end)
      ? [o.sourceUrl,new Date(start).toISOString(),new Date(end).toISOString(),o.threshold].join('|') : null;
    if (end - start !== 900000 || !Number.isFinite(observed) || !Number.isFinite(asOf) || !Number.isFinite(expiry)
      || observed < start || observed > asOf || asOf < start || asOf >= end || expiry <= asOf || expiry > end
      || f.roundKey !== roundKey || (o.roundKey !== undefined && o.roundKey !== roundKey)) return null;
    const conditionalMaximumCents = {};
    const targets = {};
    const scenarios=quoteScenarios(o,asOf);
    for (const side of ['YES','NO']) {
      const maximum = sideMaximumCents(f.probabilityYes,side);
      const pair = scenarios[side];
      const quoteAt=pair?.observedAt || null;
      const quoteFresh=pair?.fresh===true;
      let low = null, preferred = null;
      if (maximum !== null && quoteFresh && Number.isFinite(pair.ask)) {
        const bid = Number.isFinite(pair.bid) ? pair.bid : pair.ask;
        low = Math.max(1,Math.min(Math.floor(bid),maximum - 2));
        preferred = Math.max(low,Math.min(Math.floor((bid + pair.ask) / 2),Math.max(low,maximum - 1)));
      }
      const probability = side === 'YES' ? f.probabilityYes : 1 - f.probabilityYes;
      conditionalMaximumCents[side] = maximum;
      targets[side] = Object.freeze({lowOfferCents:low,preferredCents:preferred,maximumCents:maximum,
        observedBidCents:pair && !pair.implied ? pair.bid : null,observedAskCents:pair && !pair.implied ? pair.ask : null,
        quoteBidCents:pair?.bid ?? null,quoteAskCents:pair?.ask ?? null,
        quoteKind:pair ? pair.implied?'implied':'observed' : 'unavailable',sourceSide:pair?.sourceSide || null,sourceProvenance:pair?.provenance || null,
        observedAt:quoteAt,freshAtInput:quoteFresh,
        scenarioNetEdgeCents:quoteFresh && Number.isFinite(pair.ask) ? probability * 100 - FEE_CENTS - pair.ask : null});
    }
    return Object.freeze({roundKey:f.roundKey,inputAsOf:f.inputAsOf,expiresAt:f.expiresAt,
      strength:f.strength,probabilityYes:f.probabilityYes,feeScenarioCents:FEE_CENTS,
      marginCents:MARGIN_CENTS,tickCents:1,policy:'passive-whole-cent-v1',
      conditionalMaximumCents:Object.freeze(conditionalMaximumCents),targets:Object.freeze(targets)});
  }
  const api = {buildEstimate,sideMaximumCents,quoteScenarios,probabilityRatio,sideRatio};
  if (typeof module !== 'undefined') module.exports = api;
  root.Estimates = api;
})(globalThis);
