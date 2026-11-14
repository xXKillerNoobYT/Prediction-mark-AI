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
    out.observation = {sourceUrl:o.sourceUrl, observedAt:o.observedAt, contractId:o.sourceUrl.split('/').pop(), window: validWindow(o.window), labels:strings(o.labels, /^(Yes|No) · \$[\d,.]+ (?:or above|or below)$/), quotes:strings(o.quotes, /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/), unknownGaps:['Settlement rules not verified','Actual fees and probability edge unknown']};
  } else if (record.type === 'signal') {
    if (record.action !== 'WAIT') throw Error('only WAIT is enabled');
    out.action = 'WAIT'; out.method = 'deterministic hold';
  } else {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(record.reference || '')) throw Error('invalid reference');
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
function createServer({extensionId, logFile}) {
  if (!/^[a-p]{32}$/.test(extensionId || '')) throw Error('EXTENSION_ID must be a 32-character extension ID');
  const origin = `chrome-extension://${extensionId}`;
  const seen = new Set();
  return http.createServer((req,res) => {
    const reply = (code, body) => { res.writeHead(code, {'Content-Type':'application/json','Cache-Control':'no-store', ...(req.headers.origin === origin ? {'Access-Control-Allow-Origin':origin,'Vary':'Origin'} : {})}); res.end(JSON.stringify(body)); };
    if (req.headers.host !== `127.0.0.1:${PORT}` || req.headers.origin !== origin) return reply(403,{error:'forbidden'});
    if (req.method === 'OPTIONS' && req.url === '/records' && req.headers['access-control-request-headers']?.toLowerCase().split(/\s*,\s*/).every(x => ['content-type','x-market-observer'].includes(x))) { res.writeHead(204,{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Content-Type, X-Market-Observer','Vary':'Origin'}); return res.end(); }
    if (req.method !== 'POST' || req.url !== '/records' || req.headers['x-market-observer'] !== '1' || req.headers['content-type'] !== 'application/json') return reply(404,{error:'not found'});
    let body = ''; let size = 0;
    req.setTimeout(3000, () => req.destroy());
    req.on('data', chunk => { size += chunk.length; if (size > MAX_BODY) req.destroy(); else body += chunk; });
    req.on('end', () => { try {
      const record = sanitize(JSON.parse(body)); const line = JSON.stringify(record); const hash = crypto.createHash('sha256').update(line).digest('hex');
      if (seen.has(hash)) return reply(200,{status:'duplicate'});
      fs.mkdirSync(path.dirname(logFile),{recursive:true}); fs.appendFileSync(logFile,line+'\n',{mode:0o600}); seen.add(hash); if (seen.size > 1000) seen.delete(seen.values().next().value);
      return reply(201,{status:'recorded'});
    } catch { return reply(400,{error:'invalid record'}); } });
  });
}
if (require.main === module) {
  try { createServer({extensionId:process.env.EXTENSION_ID,logFile:path.join(__dirname,'..','runtime','records.jsonl')}).listen(PORT,'127.0.0.1',()=>console.log('Offline companion listening on 127.0.0.1:8765')); }
  catch { console.error('Invalid companion configuration'); process.exitCode=1; }
}
module.exports = {sanitize,parseDecision,createServer};
