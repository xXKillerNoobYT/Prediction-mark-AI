'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const PORT = 8765;
const MAX_BODY = 8192;
const allowedTypes = new Set(['observation','signal','acknowledgment','user_reported_outcome','review']);
function sanitize(record) {
  if (!record || !allowedTypes.has(record.type) || typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) throw Error('invalid record');
  const out = {type:record.type, at:new Date(record.at).toISOString()};
  if (record.type === 'observation') {
    const o = record.observation;
    if (!o || !/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(o.sourceUrl) || !Number.isFinite(Date.parse(o.observedAt))) throw Error('invalid observation');
    out.observation = {sourceUrl:o.sourceUrl, observedAt:o.observedAt, eventId:o.sourceUrl.split('/').pop(), window: validWindow(o.window), labels:strings(o.labels, /^(Yes|No) · \$[\d,.]+ (?:or above|or below)$/), quotes:strings(o.quotes, /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/), pairs: Array.isArray(o.pairs) ? o.pairs.filter(p => p && ['YES','NO'].includes(p.side) && /^[\d,]+(?:\.\d{2})?$/.test(p.threshold || '') && ['or above','or below'].includes(p.condition) && Number.isFinite(p.bid) && Number.isFinite(p.ask) && p.bid >= 0 && p.ask <= 100 && p.bid <= p.ask).slice(0,2).map(p=>({side:p.side,threshold:p.threshold,condition:p.condition,bid:p.bid,ask:p.ask})) : [], spotContext: /^\$[\d,]+(?:\.\d{2})?$/.test(o.spotContext?.price || '') && Number.isFinite(Date.parse(o.spotContext?.observedAt)) ? {price:o.spotContext.price,observedAt:new Date(o.spotContext.observedAt).toISOString()} : null, unknownGaps:['Settlement rules and exchange identifier not verified','Actual fees and probability edge unknown']};
  } else if (record.type === 'signal') {
    if (record.action !== 'WAIT') throw Error('only WAIT is enabled');
    out.action = 'WAIT'; out.method = 'deterministic hold'; if (typeof record.reference === 'string' && /^[a-f0-9]{64}$/.test(record.reference)) out.reference = record.reference;
  } else {
    if (!/^[a-f0-9]{64}$/.test(record.reference || '')) throw Error('invalid reference');
    out.reference = record.reference;
    if (record.type === 'user_reported_outcome') {
      if (!['win','loss','unknown'].includes(record.outcome)) throw Error('invalid outcome');
      out.outcome = record.outcome; out.evidence = 'user_reported';
    }
  }
  return out;
}
function strings(v, pattern) { return Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.length <= 120 && pattern.test(x)).slice(0,2) : []; }
function validWindow(w) { return w && Number.isFinite(Date.parse(w.start)) && Number.isFinite(Date.parse(w.end)) && Date.parse(w.end)-Date.parse(w.start)===900000 ? {start:new Date(w.start).toISOString(),end:new Date(w.end).toISOString()} : null; }
function parseDecision(data) {
  const a = data?.answers?.action;
  if (!data || typeof data.model !== 'string' || !data.model || !Number.isFinite(data.usage?.cost) || data.usage.cost < 0 || a?.type !== 'choice' || !['WAIT','YES','NO'].includes(a.choice) || !Number.isFinite(a.confidence) || a.confidence < 0 || a.confidence > 1 || !a.probabilities || !['WAIT','YES','NO'].every(k => Number.isFinite(a.probabilities[k]) && a.probabilities[k] >= 0 && a.probabilities[k] <= 1) || Math.abs(Object.values(a.probabilities).reduce((x,y)=>x+y,0)-1) > 0.001) throw Error('invalid decision');
  return {choice:a.choice, confidence:a.confidence, probabilities:a.probabilities, model:data.model, cost:data.usage.cost};
}
function createServer({extensionId, logFile, providerEnabled=false, providerKey="", fetchImpl, now=Date.now}) {
  if (!/^[a-p]{32}$/.test(extensionId || '')) throw Error('EXTENSION_ID must be a 32-character extension ID');
  const origin = `chrome-extension://${extensionId}`;
  const seen = new Set();
  const signals = new Set();
  let latest = null;
  let collectorStopped = false;
  const decide = require('./jev.cjs').createAdapter({enabled:providerEnabled,key:providerKey,fetchImpl});
  return http.createServer((req,res) => {
    const reply = (code, body) => { res.writeHead(code, {'Content-Type':'application/json','Cache-Control':'no-store', ...(req.headers.origin === origin ? {'Access-Control-Allow-Origin':origin,'Vary':'Origin'} : {})}); res.end(JSON.stringify(body)); };
    if (req.headers.host !== `127.0.0.1:${PORT}`) return reply(403,{error:'forbidden'});
    if (req.method === 'GET' && req.url === '/snapshot' && (!req.headers.origin || req.headers.origin === origin)) {
      if (!latest) return reply(200,{status:'unavailable',collector:'unknown',missing:['event','window','threshold','selected quote','spot']});
      const ageMs=now()-Date.parse(latest.observedAt);
      const end=Date.parse(latest.window?.end);
      const expiry=Math.min(Date.parse(latest.observedAt)+30000,Number.isFinite(end)?end:Infinity);
      const current=latest.window && now()>=Date.parse(latest.window.start) && now()<end;
      const fresh=!collectorStopped && ageMs>=0 && ageMs<30000 && current && Date.parse(latest.observedAt)>=Date.parse(latest.window.start);
      const selected=latest.pairs?.length === 1 ? latest.pairs[0] : null;
      const missing=[];
      if (!latest.window) missing.push('window');
      if (!selected) missing.push('selected quote or threshold');
      const spotAgeMs=latest.spotContext ? now()-Date.parse(latest.spotContext.observedAt) : null;
      const spotFresh=spotAgeMs !== null && spotAgeMs>=0 && spotAgeMs<30000;
      if (!spotFresh) missing.push('fresh spot');
      return reply(200,{status:fresh?'fresh':'stale',collector:collectorStopped?'stopped':fresh?'recent':'unconfirmed',
        observedAt:latest.observedAt,ageMs,expiresAt:Number.isFinite(expiry)?new Date(expiry).toISOString():null,
        eventUrl:latest.sourceUrl,window:latest.window,threshold:selected?.threshold || null,
        selectedQuote:selected,spotContext:latest.spotContext,spotAgeMs,spotStatus:spotFresh?'fresh':latest.spotContext?'stale':'unavailable',missing});
    }
    if (req.headers.origin !== origin) return reply(403,{error:'forbidden'});
    if (req.method === 'OPTIONS' && ['/records','/decisions','/collector'].includes(req.url) && req.headers['access-control-request-headers']?.toLowerCase().split(/\s*,\s*/).every(x => ['content-type','x-market-observer'].includes(x))) { res.writeHead(204,{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Content-Type, X-Market-Observer','Vary':'Origin'}); return res.end(); }
    if (req.method !== 'POST' || !['/records','/decisions','/collector'].includes(req.url) || req.headers['x-market-observer'] !== '1' || req.headers['content-type'] !== 'application/json') return reply(404,{error:'not found'});
    let body = ''; let size = 0;
    req.setTimeout(3000, () => req.destroy());
    req.on('data', chunk => { size += chunk.length; if (size > MAX_BODY) req.destroy(); else body += chunk; });
    req.on('end', async () => { try {
      const incoming=JSON.parse(body);
      if (req.url === '/collector') { if (incoming.active !== false) throw Error('invalid'); collectorStopped=true; return reply(200,{status:'stopped'}); }
      const record = sanitize(incoming);
      if (req.url === '/decisions') { if (record.type !== 'observation') throw Error('invalid'); try { return reply(200,await decide(record.observation)); } catch { return reply(503,{error:'provider unavailable'}); } }
      if (record.type === 'user_reported_outcome' && !signals.has(record.reference)) throw Error('signal required');
      const line = JSON.stringify(record); const hash = crypto.createHash('sha256').update(line).digest('hex');
      if (seen.has(hash)) return reply(200,{status:'duplicate'});
      fs.mkdirSync(path.dirname(logFile),{recursive:true}); fs.appendFileSync(logFile,line+'\n',{mode:0o600}); if (record.type === 'signal' && record.reference) signals.add(record.reference); if (record.type === 'observation') { latest=record.observation; collectorStopped=false; } seen.add(hash); if (seen.size > 1000) seen.delete(seen.values().next().value);
      return reply(201,{status:'recorded'});
    } catch { return reply(400,{error:'invalid record'}); } });
  });
}
if (require.main === module) {
  try { createServer({extensionId:process.env.EXTENSION_ID,logFile:path.join(__dirname,'..','runtime','records.jsonl'),providerEnabled:process.env.JEV_PROVIDER_ENABLED === '1',providerKey:process.env.OPENROUTER_API_KEY || ''}).listen(PORT,'127.0.0.1',()=>console.log('Offline companion listening on 127.0.0.1:8765')); }
  catch { console.error('Invalid companion configuration'); process.exitCode=1; }
}
module.exports = {sanitize,parseDecision,createServer};
