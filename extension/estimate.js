(function (root) {
  'use strict';
  const FEE_CENTS = 2;
  const MARGIN_CENTS = 3;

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
  function sideMaximumCents(probabilityYes, side) {
    if (!Number.isFinite(probabilityYes) || probabilityYes < 0 || probabilityYes > 1
      || !['YES','NO'].includes(side)) return null;
    const ratio = probabilityRatio(probabilityYes);
    const numerator = side === 'YES' ? ratio.numerator : ratio.denominator - ratio.numerator;
    const value = Math.min(99, Number((100n * numerator) / ratio.denominator) - FEE_CENTS - MARGIN_CENTS);
    return value >= 1 ? value : null;
  }
  function originalPair(observation, side) {
    const values = observation.pairs.filter(value => value?.side === side);
    if (values.length !== 1) return null;
    const value = values[0];
    return Number.isFinite(value.bid) && Number.isFinite(value.ask)
      && value.bid >= 0 && value.ask <= 100 && value.bid <= value.ask ? value : null;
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
    for (const side of ['YES','NO']) {
      const maximum = sideMaximumCents(f.probabilityYes,side);
      const pair = originalPair(o,side);
      const quoteAt=pair ? pair.observedAt || o.observedAt : null;
      const quoteTime=Date.parse(quoteAt);
      const quoteFresh=!!pair && Number.isFinite(quoteTime) && quoteTime>=start && quoteTime<=asOf && asOf-quoteTime<30000;
      let low = null, preferred = null;
      if (maximum !== null && quoteFresh) {
        low = Math.max(1,Math.min(Math.floor(pair.bid),maximum - 2));
        preferred = Math.max(low,Math.min(Math.floor((pair.bid + pair.ask) / 2),Math.max(low,maximum - 1)));
      }
      const probability = side === 'YES' ? f.probabilityYes : 1 - f.probabilityYes;
      conditionalMaximumCents[side] = maximum;
      targets[side] = Object.freeze({lowOfferCents:low,preferredCents:preferred,maximumCents:maximum,
        observedBidCents:pair?.bid ?? null,observedAskCents:pair?.ask ?? null,
        observedAt:quoteAt,freshAtInput:quoteFresh,
        // This is the original observed ask scenario, never an assumed fill at
        // the preferred bid and never a comparison with a later market quote.
        scenarioNetEdgeCents:quoteFresh ? probability * 100 - FEE_CENTS - pair.ask : null});
    }
    return Object.freeze({roundKey:f.roundKey,inputAsOf:f.inputAsOf,expiresAt:f.expiresAt,
      strength:f.strength,probabilityYes:f.probabilityYes,feeScenarioCents:FEE_CENTS,
      marginCents:MARGIN_CENTS,tickCents:1,policy:'passive-whole-cent-v1',
      conditionalMaximumCents:Object.freeze(conditionalMaximumCents),targets:Object.freeze(targets)});
  }
  const api = {buildEstimate,sideMaximumCents};
  if (typeof module !== 'undefined') module.exports = api;
  root.Estimates = api;
})(globalThis);
