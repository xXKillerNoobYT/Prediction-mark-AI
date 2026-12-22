(function (root) {
  'use strict';
  function normalizeThreshold(value){
    if(typeof value!=='string'||value.length>32||!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value))return null;
    const [whole,fraction='']=value.replace(/,/g,'').split('.');
    if(BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'))>BigInt(Number.MAX_SAFE_INTEGER))return null;
    return whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+fraction.padEnd(2,'0');
  }
  function windowUtc(date, title) {
    const d = /^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})$/.exec(date || '');
    const t = /^BTC 15 min · (\d{1,2}):(\d{2})\s*(AM|PM)?[–-](\d{1,2}):(\d{2})\s*(AM|PM) (EST|EDT)$/.exec(title || '');
    if (!d || !t) return null;
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const hour = (h, ap) => Number(h) % 12 + (ap === 'PM' ? 12 : 0);
    let endHour = hour(t[4], t[6]);
    let startAp = t[3] || t[6];
    let startHour = hour(t[1], startAp);
    if (!t[3] && Number(t[1]) === 11 && Number(t[4]) === 12) startHour = hour(t[1], t[6] === 'AM' ? 'PM' : 'AM');
    if (Number(t[1]) < 1 || Number(t[1]) > 12 || Number(t[4]) < 1 || Number(t[4]) > 12 || Number(t[2]) > 59 || Number(t[5]) > 59) return null;
    const offset = t[7] === 'EST' ? 5 : 4;
    const start = Date.UTC(Number(d[3]), months.indexOf(d[1]), Number(d[2]), startHour + offset, Number(t[2]));
    let end = Date.UTC(Number(d[3]), months.indexOf(d[1]), Number(d[2]), endHour + offset, Number(t[5]));
    if (end <= start) end += 86400000;
    if (end - start !== 900000 || start % 900000 !== 0 || end % 900000 !== 0) return null;
    const format = new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
    const parts = Object.fromEntries(format.formatToParts(start).map(x => [x.type,x.value]));
    if (parts.month !== d[1] || Number(parts.day) !== Number(d[2]) || Number(parts.year) !== Number(d[3]) || Number(parts.hour) !== Number(t[1]) || Number(parts.minute) !== Number(t[2]) || parts.timeZoneName !== t[7]) return null;
    return {start: new Date(start).toISOString(), end: new Date(end).toISOString()};
  }
  function parseClosingTarget(about, title, window) {
    const text=about.trim().replace(/\s+/g,' ');
    const question=/Will BTC be at or above the \$([\d,]+(?:\.\d{1,2})?) target price at the end of the 15-minute window \((\d{1,2}:\d{2} [AP]M) - (\d{1,2}:\d{2} [AP]M) (EST|EDT)\)\?/.exec(text);
    const rule=/Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index \(BRTI\) before (\d{1,2}:\d{2} [AP]M) (EST|EDT) on ([A-Za-z]+), ([A-Za-z]+ \d{1,2}, \d{4})\./.exec(text);
    if(!question||!rule||question[3]!==rule[1]||question[4]!==rule[2])return null;
    const threshold=normalizeThreshold(question[1]);
    if(!threshold)return null;
    const prefix=text.slice(0,question.index),between=text.slice(question.index+question[0].length,rule.index).trim();
    // Stored records recheck the condition with a separately supplied target.
    const stored=/^Will the price of Bitcoin be at or above the \$([\d,.]+) target price\? $/.exec(prefix);
    if(stored){
      if(normalizeThreshold(stored[1])!==threshold||text!==prefix+question[0]+' '+rule[0])return null;
    }else{
      if(prefix!==''&&prefix!=='About ')return null;
      // Chromium can insert whitespace between the inline RTI link and its period.
      const source=between.replace('Real Time Index (RTI) .','Real Time Index (RTI).')
        .replace('[Real Time Index (RTI)](https://www.cfbenchmarks.com/data/indices/BRTI)','Real Time Index (RTI)');
      if(source!=="The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI).")return null;
      const tail=text.slice(rule.index+rule[0].length);
      const notice=' Get $1 for every contract you own if your prediction is correct. Or close your position before the event resolves. Additional fees apply. Read the full ';
      if(tail&&tail!==notice+'contract terms and conditions'
        &&tail!==notice+'[contract terms and conditions](https://publicfiles.rotheramarkets.com/contract_terms/BTC-T&C.pdf)')return null;
    }
    const endDate=Date.parse(rule[4]+' 00:00:00 UTC');
    if(!Number.isFinite(endDate))return null;
    const date={year:'numeric',month:'long',day:'numeric'};
    const startDate=new Intl.DateTimeFormat('en-US',{...date,timeZone:'UTC'}).format(endDate-(rule[1]==='12:00 AM'?86400000:0));
    const parsed=windowUtc(startDate,'BTC 15 min · '+question[2]+'–'+question[3]+' '+question[4]);
    const displayed=windowUtc(startDate,title);
    if(!parsed||displayed?.start!==parsed.start||displayed.end!==parsed.end
      ||window&&(window.start!==parsed.start||window.end!==parsed.end))return null;
    const end=new Intl.DateTimeFormat('en-US',{...date,weekday:'long',timeZone:'America/New_York',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
    const parts=Object.fromEntries(end.formatToParts(Date.parse(parsed.end)).map(part=>[part.type,part.value]));
    if(parts.weekday!==rule[3]||parts.month+' '+parts.day+', '+parts.year!==rule[4]
      ||parts.hour+':'+parts.minute+' '+parts.dayPeriod!==rule[1]||parts.timeZoneName!==rule[2])return null;
    return {window:parsed,threshold,...(question[1]!==threshold?{displayThreshold:question[1]}:{}),
      source:"CF Benchmarks' BRTI",condition:question[0]+' '+rule[0],averaging:'simple average of the sixty seconds',
      cutoff:rule[1]+' '+rule[2]+' on '+rule[3]+', '+rule[4],provenance:'About'};
  }
  function parseAbout(about, title, window) {
    if (typeof about !== 'string' || about.length > 5000) return null;
    if(about.includes('Will BTC')||about.includes('Contracts resolve based on'))return parseClosingTarget(about,title,window);
    const target = /Will the price of Bitcoin be at or above the \$([\d,]+(?:\.\d{1,2})?) target price/.exec(about);
    const rule = /If the simple average of the sixty seconds of CF Benchmarks' BRTI before (\d{1,2}:\d{2} [AP]M (?:EST|EDT)) on ([A-Za-z]+ \d{1,2}, \d{4}) is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before (\d{1,2}:\d{2} [AP]M (?:EST|EDT)) on ([A-Za-z]+ \d{1,2}, \d{4}), then the market resolves to Yes\./.exec(about);
    if (!target || !rule || !normalizeThreshold(target[1])) return null;
    const months={Jan:'January',Feb:'February',Mar:'March',Apr:'April',May:'May',Jun:'June',Jul:'July',Aug:'August',Sep:'September',Oct:'October',Nov:'November',Dec:'December'};
    const expand = date => date.replace(/^[A-Za-z]+/,m => months[m] || m);
    const zone = /(EST|EDT)$/.exec(rule[1])?.[1];
    if (!zone || !rule[3].endsWith(zone)) return null;
    const reconstructed = 'BTC 15 min · ' + rule[3].replace(/ (EST|EDT)$/,'') + '–' + rule[1];
    const parsed = windowUtc(expand(rule[4]),reconstructed);
    const titleWindow = windowUtc(expand(rule[4]),title);
    if (!parsed || !titleWindow || parsed.start !== titleWindow.start || parsed.end !== titleWindow.end) return null;
    const endParts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',
      year:'numeric',month:'long',day:'numeric',timeZoneName:'short'}).formatToParts(Date.parse(parsed.end)).map(part=>[part.type,part.value]));
    if (`${endParts.month} ${Number(endParts.day)}, ${endParts.year}`!==expand(rule[2]) || endParts.timeZoneName!==zone) return null;
    if (window && (parsed.start !== window.start || parsed.end !== window.end)) return null;
    const threshold=normalizeThreshold(target[1]);
    return {window:parsed,threshold,...(target[1]!==threshold?{displayThreshold:target[1]}:{}),source:"CF Benchmarks' BRTI",condition:rule[0],averaging:'simple average of the sixty seconds',cutoff:rule[1]+' on '+rule[2],provenance:'About'};
  }
  function settlementFamily(snapshot) {
    const terms=snapshot?.terms;
    if(typeof terms?.threshold!=='string'||typeof terms.condition!=='string'||terms.condition.length>=1500
      ||snapshot.thresholdProvenance!=='About'||snapshot.threshold!==terms.threshold)return null;
    const times=[...terms.condition.matchAll(/before (\d{1,2}:\d{2} [AP]M (?:EST|EDT)) on /g)].map(match=>match[1]);
    const target=/^Will BTC be at or above .+? window \((\d{1,2}:\d{2} [AP]M) - /.exec(terms.condition);
    if(times.length!==(target?1:2))return null;
    const opening=target?target[1]:times[1].replace(/ (EST|EDT)$/,'');
    const title='BTC 15 min · '+opening+'–'+times[0];
    const parsed=parseAbout('Will the price of Bitcoin be at or above the $'+terms.threshold+' target price? '+terms.condition,title,snapshot.window);
    if(!parsed||['threshold','source','condition','averaging','cutoff','provenance'].some(key=>terms[key]!==parsed[key])
      ||[snapshot.window,terms.window].some(w=>w?.start!==parsed.window.start||w?.end!==parsed.window.end)
      ||!snapshot.roundKey||snapshot.roundKey!==roundKey(parsed.window,parsed.threshold,snapshot.eventUrl))return null;
    return target?'closing_brti_at_least_target':'closing_brti_at_least_opening_brti';
  }
  function matchesQuoteSymbol(symbol, terms) {
    if(typeof symbol!=='string')return false;
    if(terms&&typeof terms.condition!=='string')return false;
    if(!terms?.condition.startsWith('Will BTC be at or above '))return /^KXBTC15M-[A-Z0-9-]{1,64}$/.test(symbol);
    const end=Date.parse(terms.window?.end);
    if(!Number.isFinite(end))return false;
    const format=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'2-digit',month:'short',
      day:'2-digit',hour:'2-digit',hourCycle:'h23',minute:'2-digit'});
    const p=Object.fromEntries(format.formatToParts(end).map(part=>[part.type,part.value]));
    return symbol==='BTC15M-'+p.year+p.month.toUpperCase()+p.day+p.hour+p.minute+'-'+p.minute;
  }
  function publicEventUrl(href) {
    try {
      const url=new URL(href,'https://robinhood.com');
      return url.origin==='https://robinhood.com'&&!url.username&&!url.password&&/^\/events\/[A-Za-z0-9-]+$/.test(url.pathname)
        &&!url.searchParams.getAll('source').includes('event_contract_position');
    } catch { return false; }
  }
  function discoveryCandidate(href, label) {
    return publicEventUrl(href)&&/BTC 15 min ·/.test(label||'');
  }
  function validDestination(previous, next, now) {
    const oldEnd=Date.parse(previous?.end), start=Date.parse(next?.start), end=Date.parse(next?.end);
    return [oldEnd,start,end].every(Number.isFinite) && end-start===900000 && start%900000===0 && start>=oldEnd && now>=start && now<end;
  }
  function quoteValues(label, bid, ask) {
    const side = /^(Yes|No) · \$([\d,]+(?:\.\d{1,2})?) (or above|or below)$/.exec(label || '');
    const valid = value => value === null || typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
    if (!side || !normalizeThreshold(side[2]) || !valid(bid) || !valid(ask)
      || bid !== null && ask !== null && bid > ask) return null;
    return {side:side[1].toUpperCase(),threshold:normalizeThreshold(side[2]),condition:side[3],bid,ask};
  }
  function quotePair(label, quote) {
    const side = /^(Yes|No) · \$([\d,]+(?:\.\d{1,2})?) (or above|or below)$/.exec(label || '');
    const q = /^Bid (\d+(?:\.\d+)?)¢ · Ask (\d+(?:\.\d+)?)¢$/.exec(quote || '');
    if (!side || !q || !normalizeThreshold(side[2]) || Number(q[1]) > 100 || Number(q[2]) > 100 || Number(q[1]) > Number(q[2])) return null;
    return {side:side[1].toUpperCase(),threshold:normalizeThreshold(side[2]),condition:side[3],bid:Number(q[1]),ask:Number(q[2])};
  }
  function roundKey(window, threshold, sourceUrl) {
    threshold=normalizeThreshold(threshold);
    let url;
    try { url = new URL(sourceUrl); } catch { return null; }
    if (url.origin !== 'https://robinhood.com' || !/^\/events\/[A-Za-z0-9-]+$/.test(url.pathname) || !/^[\d,]+\.\d{2}$/.test(threshold || '')) return null;
    const start=Date.parse(window?.start), end=Date.parse(window?.end);
    if (!Number.isFinite(start) || end-start !== 900000 || start%900000!==0) return null;
    return [url.origin+url.pathname,new Date(start).toISOString(),new Date(end).toISOString(),threshold].join('|');
  }
  function assess(input, now = Date.now()) {
    const reasons = [];
    const o = input?.observation, f = input?.forecast, fees = input?.fees;
    const observed = Date.parse(o?.observedAt), start = Date.parse(o?.window?.start), end = Date.parse(o?.window?.end);
    if (input?.entryHold !== false) reasons.push('Entry hold active or unknown');
    if (![observed,start,end].every(Number.isFinite) || end - start !== 900000 || now < start || now >= end) reasons.push('Current window unavailable or expired');
    if (!Number.isFinite(observed) || observed < start || observed >= end || observed > now || now - observed > 30000) reasons.push('Quote unavailable or stale');
    if (!o?.terms || !['source','condition','averaging','cutoff'].every(k => typeof o.terms[k] === 'string' && o.terms[k].trim())) reasons.push('Settlement terms incomplete');
    if (!f || f.kind !== 'uncalibrated' || !['YES','NO'].includes(f.side) || !Number.isFinite(f.probability) || f.probability < 0 || f.probability > 1 || typeof f.method !== 'string' || !f.method.trim() || typeof f.version !== 'string' || !f.version.trim() || !Array.isArray(f.assumptions) || !f.assumptions.length || f.assumptions.some(x => typeof x !== 'string' || !x.trim())) reasons.push('Experimental outcome forecast unavailable');
    if (!fees || !['actual','scenario'].includes(fees.kind) || !Number.isFinite(fees.cents) || fees.cents < 0 || fees.cents > 100 || (fees.kind === 'scenario' && (typeof fees.label !== 'string' || !fees.label.trim()))) reasons.push('Fees unavailable');
    if (!Number.isFinite(input?.marginCents) || input.marginCents < 0 || input.marginCents > 100) reasons.push('Margin unavailable');
    const ask = o?.asks?.[f?.side];
    if (!Number.isFinite(ask) || ask < 0 || ask > 100) reasons.push('Executable ask unavailable');
    const expiry = [end, observed + 30000].every(Number.isFinite) ? new Date(Math.min(end,observed + 30000)).toISOString() : null;
    if (reasons.length) return {action:'WAIT',strength:1,side:null,limitCents:null,reasons,expiry,method:null};
    const limit = Math.floor((f.probability * 100 - fees.cents - input.marginCents) * 100) / 100;
    if (limit < ask || limit <= 0) return {action:'WAIT',strength:1,side:null,limitCents:null,reasons:['Ask exceeds the experimental maximum'],expiry,method:f.method + ' ' + f.version};
    const strength = Math.min(10, Math.max(1, 1 + Math.floor((limit - ask) / 2)));
    return {action:'BUY ' + f.side,strength,side:f.side,limitCents:Math.min(limit,99),netEdgeCents:f.probability * 100 - fees.cents - ask,reasons:['Uncalibrated forecast; ' + (fees.kind === 'scenario' ? 'fee scenario: ' + fees.label : 'actual fees'), ...f.assumptions],expiry,method:f.method + ' ' + f.version};
  }
  function recommend(input, now = Date.now()) {
    const forecasts = input?.forecasts;
    if (input?.entryState !== 'none' || !Array.isArray(forecasts) || forecasts.length !== 2 || !forecasts.some(f=>f?.side === 'YES') || !forecasts.some(f=>f?.side === 'NO') || !['YES','NO'].every(side => Number.isFinite(input?.observation?.asks?.[side]))) {
      const result=assess({...input,forecast:null},now);
      result.reasons.push(input?.entryState === 'filled' ? 'Entry already reported for this round' : 'Both side forecasts and entry state are required');
      return result;
    }
    const candidates=forecasts.map(forecast=>assess({...input,forecast},now));
    if (candidates.some(c => c.reasons.includes('Experimental outcome forecast unavailable') || c.reasons.includes('Executable ask unavailable'))) return {...candidates[0],action:'WAIT',side:null,limitCents:null,reasons:['Both sides require valid forecasts and quotes']};
    const eligible=candidates.filter(c=>c.action !== 'WAIT').sort((a,b)=>b.netEdgeCents-a.netEdgeCents);
    if (!eligible.length) return {...candidates[0],action:'WAIT',side:null,limitCents:null};
    const best=eligible[0];
    if (best.strength < 6) return {...best,action:'WAIT',side:null,limitCents:null,reasons:['Strength below watch threshold',...best.reasons]};
    if (best.strength === 6) return {...best,action:'WAIT',displayAction:'WATCH '+best.side,candidateSide:best.side,candidateLimitCents:best.limitCents,side:null,limitCents:null,reasons:['Watch only; entry threshold not met',...best.reasons]};
    return best;
  }
  function wait(observation, now = Date.now()) {
    return recommend({observation,entryHold:true,entryState:"unknown"},now);
  }
  function hypotheticalNet(entryCents, exitCents, closing = true) {
    if (![entryCents, exitCents].every(x => Number.isFinite(x) && x >= 0 && x <= 100)) throw new Error('invalid cents');
    return exitCents - entryCents - 2 - (closing ? 2 : 0);
  }
  function intervalSeconds(value,fallback=1) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 60
      ? value : fallback;
  }
  const api = {normalizeThreshold,windowUtc, parseAbout, settlementFamily, matchesQuoteSymbol, publicEventUrl, discoveryCandidate, validDestination, quotePair, quoteValues, roundKey, recommend, wait, hypotheticalNet, intervalSeconds};
  if (typeof module !== 'undefined') module.exports = api;
  root.Market = api;
})(globalThis);
