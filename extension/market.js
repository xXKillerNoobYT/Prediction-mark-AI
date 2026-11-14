(function (root) {
  'use strict';
  function windowUtc(date, title) {
    const d = /^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})$/.exec(date || '');
    const t = /^BTC 15 min · (\d{1,2}):(\d{2})\s*(AM|PM)?[–-](\d{1,2}):(\d{2})\s*(AM|PM) (EST|EDT)$/.exec(title || '');
    if (!d || !t) return null;
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const hour = (h, ap) => Number(h) % 12 + (ap === 'PM' ? 12 : 0);
    let endHour = hour(t[4], t[6]);
    let startAp = t[3] || t[6];
    let startHour = hour(t[1], startAp);
    if (!t[3] && endHour === 12 && Number(t[1]) === 11) startHour = 11;
    if (Number(t[1]) < 1 || Number(t[1]) > 12 || Number(t[4]) < 1 || Number(t[4]) > 12 || Number(t[2]) > 59 || Number(t[5]) > 59) return null;
    const offset = t[7] === 'EST' ? 5 : 4;
    const start = Date.UTC(Number(d[3]), months.indexOf(d[1]), Number(d[2]), startHour + offset, Number(t[2]));
    let end = Date.UTC(Number(d[3]), months.indexOf(d[1]), Number(d[2]), endHour + offset, Number(t[5]));
    if (end <= start) end += 86400000;
    if (end - start !== 900000) return null;
    const format = new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
    const parts = Object.fromEntries(format.formatToParts(start).map(x => [x.type,x.value]));
    if (parts.month !== d[1] || Number(parts.day) !== Number(d[2]) || Number(parts.year) !== Number(d[3]) || Number(parts.hour) !== Number(t[1]) || Number(parts.minute) !== Number(t[2]) || parts.timeZoneName !== t[7]) return null;
    return {start: new Date(start).toISOString(), end: new Date(end).toISOString()};
  }
  function wait(observation, now = Date.now()) {
    const reasons = ['Entry hold remains active', 'Probability edge and actual fees are not verified'];
    if (!observation || !observation.window || Date.parse(observation.window.end) <= now) reasons.push('Window unavailable or expired');
    else if (now - Date.parse(observation.observedAt) > 30000 || Date.parse(observation.observedAt) > now) reasons.push('Observation is stale');
    return {action:'WAIT', strength:1, side:null, limitCents:null, reasons, expiry: observation?.window?.end || null, method:'deterministic hold'};
  }
  function hypotheticalNet(entryCents, exitCents, closing = true) {
    if (![entryCents, exitCents].every(x => Number.isFinite(x) && x >= 0 && x <= 100)) throw new Error('invalid cents');
    return exitCents - entryCents - 2 - (closing ? 2 : 0);
  }
  const api = {windowUtc, wait, hypotheticalNet};
  if (typeof module !== 'undefined') module.exports = api;
  root.Market = api;
})(globalThis);
