const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {windowUtc,wait,hypotheticalNet} = require('../extension/market.js');
const {sanitize,parseDecision,createServer} = require('../companion/server.cjs');
test('UTC windows reject invalid dates, timezone and duration', () => {
  assert.deepEqual(windowUtc('November 14, 2026','BTC 15 min · 6:15–6:30 PM EST'),{start:'2026-11-14T23:15:00.000Z',end:'2026-11-14T23:30:00.000Z'});
  assert.equal(windowUtc('November 14, 2026','BTC 15 min · 6:15–6:30 PM EDT'),null);
  assert.equal(windowUtc('February 30, 2026','BTC 15 min · 6:15–6:30 PM EST'),null);
  assert.equal(windowUtc('November 14, 2026','BTC 15 min · 6:15–6:45 PM EST'),null);
});
test('hold and unknown inputs never yield an entry', () => {
  assert.equal(wait(null).action,'WAIT');
  const r=wait({observedAt:'2026-11-14T23:15:00Z',window:{end:'2026-11-14T23:30:00Z'}},Date.parse('2026-11-14T23:31:00Z'));
  assert.equal(r.limitCents,null); assert.match(r.reasons.join(' '),/expired/);
});
test('hypothetical fees count both transactions',()=>{assert.equal(hypotheticalNet(40,60),16); assert.equal(hypotheticalNet(40,100,false),58); assert.throws(()=>hypotheticalNet(-1,20));});
test('records discard unrecognized and private fields',()=>{
  const rec=sanitize({type:'observation',at:'2026-11-14T23:15:00Z',observation:{sourceUrl:'https://robinhood.com/events/abc',observedAt:'2026-11-14T23:15:00Z',labels:['secret-token','Yes · $63,703.82 or above'],quotes:['Bid 34¢ · Ask 35¢'],unknownGaps:['private'],balance:'secret'}});
  assert.deepEqual(rec.observation.labels,['Yes · $63,703.82 or above']); assert.doesNotMatch(JSON.stringify(rec),/secret|private/);
  assert.throws(()=>sanitize({type:'buy',at:'2026-11-14T23:15:00Z'}));
});
test('provider response validation is offline',()=>{
  const response={model:'~typesafe/jev-latest',usage:{cost:0},answers:{action:{type:'choice',choice:'WAIT',confidence:.7,probabilities:{WAIT:.7,YES:.2,NO:.1}}}};
  assert.equal(parseDecision(response).choice,'WAIT'); response.usage.cost=-1; assert.throws(()=>parseDecision(response));
});
test('loopback rejects wrong origin and buy route and deduplicates', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-')); const id='a'.repeat(32); const server=createServer({extensionId:id,logFile:path.join(dir,'log')});
  await new Promise(resolve=>server.listen(8765,'127.0.0.1',resolve)); t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const post=(url,origin,body)=>fetch('http://127.0.0.1:8765'+url,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify(body)});
  const record={type:'signal',at:'2026-11-14T23:15:00Z',action:'WAIT'};
  assert.equal((await post('/records','https://evil.example',record)).status,403);
  assert.equal((await post('/buy','chrome-extension://'+id,record)).status,404);
  assert.equal((await post('/records','chrome-extension://'+id,record)).status,201);
  assert.equal((await post('/records','chrome-extension://'+id,record)).status,200);
  assert.equal(fs.readFileSync(path.join(dir,'log'),'utf8').trim().split('\n').length,1);
});

test('mock provider receives structured request and cannot lift the hold', async()=>{
  const {offlineDecision}=require('../companion/jev.cjs');
  const result=await offlineDecision({window:null,quotes:[]}, async request=>{
    assert.equal(request.model,'~typesafe/jev-latest');
    assert.equal(request.questions.action.type,'choice');
    return {model:'~typesafe/jev-latest',usage:{cost:0},answers:{action:{type:'choice',choice:'YES',confidence:.8,probabilities:{WAIT:.1,YES:.8,NO:.1}}}};
  });
  assert.equal(result.effectiveAction,'WAIT');
  await assert.rejects(offlineDecision({},null));
});
