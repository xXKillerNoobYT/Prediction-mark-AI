'use strict';
const SOURCE = 'https://robinhood.com/legend/layout/3b46ae55-005b-4717-bb75-806507402d33';
function parseLegendPublicFields(fields, observedAt, boundary = {}) {
  if (boundary.instrument !== 'Bitcoin' || boundary.instrumentCount !== 1 || boundary.unsafeContext
    || !Array.isArray(fields) || !Number.isFinite(Date.parse(observedAt))) return {status:'unavailable'};
  const read = label => {
    const matches = fields.filter(field=>field.label === label);
    if (matches.length !== 1 || typeof matches[0].value !== 'string') return null;
    const match = /^\$?([\d,]+(?:\.\d+)?)([KMB])?$/.exec(matches[0].value.trim());
    if (!match) return null;
    const value = Number(match[1].replace(/,/g,'')) * ({K:1e3,M:1e6,B:1e9}[match[2]] || 1);
    return Number.isFinite(value) && value > 0 ? {value, label, sourceUrl:SOURCE,
      observedAt:new Date(observedAt).toISOString(), provenance:'allowlisted labeled field'} : null;
  };
  const range = (lowLabel,highLabel,period) => {
    const low = read(lowLabel), high = read(highLabel);
    return low && high && low.value <= high.value ? {low,high,period} : null;
  };
  return {status:'labeled fields parsed; live DOM not verified', sourceUrl:SOURCE,
    current:read('Last'), todayRange:range('Today low','Today high','Today'),
    range52Week:range('52W low','52W high','52W'),
    rolling24hRange:range('24h low','24h high','rolling 24h'),
    bid:read('Bid'),ask:read('Ask'),bidSize:read('Bid size'),askSize:read('Ask size'),
    volume24h:read('24h volume'),units:{price:'USD per BTC',sizes:'as displayed; unit unverified',volume:'as displayed; unit unverified'}};
}
module.exports = {parseLegendPublicFields};
