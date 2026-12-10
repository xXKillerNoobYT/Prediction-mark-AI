'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {validatePng,validateImage,MAX_IMAGE_BYTES} = require('../companion/screenshot.cjs');
const {forecastRequest} = require('../companion/forecast.cjs');
const {createProviderSession} = require('../companion/provider-session.cjs');
const {createHistory} = require('../companion/market-context.cjs');
const {createServer} = require('../companion/server.cjs');
const PublicRecords = require('../extension/public-records.js');
const Market = require('../extension/market.js');
const {WebSocket}=require('ws');

const BASE = Date.parse('2026-11-14T23:34:00Z');
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type,data) {
  const out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length);out.write(type,4,'ascii');data.copy(out,8);
  out.writeUInt32BE(crc32(out.subarray(4,-4)),out.length-4);return out;
}
function png(width=280,height=280,{noise=false,metadata=false,shortPixels=false}={}) {
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6;
  const pixels=Buffer.alloc((width*4+1)*height);
  if(noise) {
    let seed=42;for(let i=0;i<pixels.length;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;pixels[i]=seed>>>24;}
    for(let y=0;y<height;y++) pixels[y*(width*4+1)]=0;
  }
  return 'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),
    ...(metadata?[chunk('tEXt',Buffer.from('private\0never forward this'))]:[]),
    chunk('IDAT',zlib.deflateSync(shortPixels?pixels.subarray(0,20):pixels)),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}
function response() {
  return {model:'typesafe/jev-1.14',usage:{cost:0.001,input_tokens:100},answers:{
    action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},
    settlement_yes:{type:'noul',noul:.806},
    strength:{type:'score',score:7,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))}}};
}
function fixture() {
  let now=BASE;
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const about="Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms=Market.parseAbout(about,title,null);
  let spot={price:'$63,800.00',observedAt:new Date(now).toISOString()};
  let current=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/image-fixture',
    observedAt:new Date(now).toISOString(),title,window:terms.window,terms,pairs:[],spotContext:spot});
  const history=createHistory();
  for(const time of [now-1000,now]) history.ingest({type:'observation',at:new Date(time).toISOString(),
    evidenceReceivedAt:new Date(time).toISOString(),observation:{...current,observedAt:new Date(time).toISOString()}});
  const getContext=settings=>history.packet(current,spot,now,settings);
  return {now:()=>now,getContext,advance(ms){now+=ms;},
    mutate(fn){({current,spot}=fn({current,spot}));},current:()=>current,spot:()=>spot,
    image(dataUrl=png()){return {dataUrl,capturedAt:new Date(now).toISOString(),roundKey:current.roundKey,
      sourceUrl:current.sourceUrl,kind:'about-settlement-terms'};}};
}
function start(f,fetchImpl,records=[]) {
  const s=createProviderSession({getContext:f.getContext,now:f.now,fetchImpl,
    getEligibility:()=>({state:'none',hold:false}),appendForecast(record){records.push(PublicRecords.sanitize(record));}});
  s.configure({key:'fake-image-test-key',commandId:1});s.control({action:'start',commandId:2});
  s.updateSettings({intervalSeconds:1,screenshotEnabled:true,missingScanThreshold:2});return s;
}
function upload(s,f) {
  return s.acceptImage({...f.image(),captureToken:s.status().screenshot.captureToken});
}

test('PNG validation enforces canonical base64, actual pixels, dimensions, byte budget, and excludes metadata',()=>{
  const valid=validatePng(png());assert.equal(valid.width,280);assert.equal(valid.height,280);
  assert.match(valid.imageHash,/^[a-f0-9]{64}$/);
  for(const value of [png(256,256),png(255,400),png(1025,280),png(280,280,{shortPixels:true}),
    png(280,280,{metadata:true}),png()+'\n',png().replace('image/png','image/jpeg'),
    'data:image/png;base64,'+Buffer.alloc(MAX_IMAGE_BYTES+1).toString('base64')]) assert.throws(()=>validatePng(value));
  assert.equal(validatePng(png(1024,1024)).height,1024);
  const corrupt=Buffer.from(png().slice(22),'base64');corrupt[20]^=1;
  assert.throws(()=>validatePng('data:image/png;base64,'+corrupt.toString('base64')));
});

test('image binding requires current exact event, verified terms, fresh spot and a strictly current 15-second capture',()=>{
  const f=fixture();assert.equal(validateImage(f.image(),f.getContext({}),f.now()).metadata.kind,'about-settlement-terms');
  for(const change of [b=>b.roundKey='wrong',b=>b.sourceUrl='https://robinhood.com/events/wrong',
    b=>b.kind='full-page',b=>b.capturedAt=new Date(BASE+1).toISOString(),b=>b.capturedAt=new Date(BASE-15000).toISOString()]) {
    const body=f.image();change(body);assert.throws(()=>validateImage(body,f.getContext({}),f.now()));
  }
  f.mutate(({current,spot})=>({current:{...current,terms:null},spot}));
  assert.throws(()=>validateImage(f.image(),f.getContext({}),f.now()));
});

test('multimodal and text envelopes use the same bounded market projection',()=>{
  const f=fixture(),packet=f.getContext({}),image=validateImage(f.image(),packet,f.now());
  const request=forecastRequest(packet,image);
  assert.equal(request.state.length,2);assert.equal(JSON.parse(request.state[0]).schemaVersion,'btc-context/v1');
  assert.deepEqual(request.state[1],{type:'image_url',image_url:{url:image.dataUrl}});
  assert.equal(JSON.stringify(forecastRequest(packet).state),request.state[0]);
  assert.equal(forecastRequest(packet).state.priceHistory,undefined);
  assert.throws(()=>forecastRequest({...packet,tooMuch:'x'.repeat(49152)},image));
});

test('image is session gated, default off, threshold gated, RAM-only, and cooldown bounded',()=>{
  const f=fixture();let calls=0;
  const s=createProviderSession({getContext:f.getContext,now:f.now,fetchImpl:async()=>{calls++;},appendForecast(){}});
  assert.throws(()=>s.acceptImage(f.image()));
  assert.equal(s.status().screenshot.optedIn,false);
  s.configure({key:'fake-image-test-key',commandId:1});assert.throws(()=>s.acceptImage(f.image()));
  s.control({action:'start',commandId:2});
  s.updateSettings({intervalSeconds:1,screenshotEnabled:true,missingScanThreshold:3});
  assert.equal(s.status().screenshot.requested,false);assert.throws(()=>s.acceptImage(f.image()));
  s.updateSettings({intervalSeconds:1,screenshotEnabled:true,missingScanThreshold:2});
  assert.equal(s.status().screenshot.requested,true);
  const ready=upload(s,f);assert.equal(ready.screenshot.available,true);assert.equal(calls,0);
  assert.equal(ready.screenshot.metadata.width,280);assert.throws(()=>s.acceptImage(f.image()));
  assert.doesNotMatch(JSON.stringify(ready),/data:image|base64|fake-image-test-key/);
  f.advance(15000);assert.equal(s.status().screenshot.available,false);
});

test('incomplete image research freezes metadata and expiry, sends real image, and never cures missing quote',async()=>{
  const f=fixture(),records=[];let envelope;
  const s=start(f,async(_url,options)=>{envelope=JSON.parse(options.body);return new Response(JSON.stringify(response()));},records);
  upload(s,f);assert.equal((await s.tick()).status,'forecast_recorded');
  const packet=JSON.parse(envelope.state[0]),forecast=records[0].forecast;
  assert.match(envelope.state[1].image_url.url,/^data:image\/png;base64,/);
  assert.equal(packet.current.usable,false);assert.equal(packet.screenshot.researchOnly,true);
  assert.equal(forecast.recommendation.action,'WAIT');assert.equal(forecast.researchOnly,true);
  assert.equal(forecast.expiresAt,new Date(BASE+15000).toISOString());
  assert.equal(forecast.inputHash,crypto.createHash('sha256').update(envelope.state[0]).digest('hex'));
  assert.equal(forecast.image.imageHash,packet.screenshot.metadata.imageHash);
  assert.equal(s.status().screenshot.available,false);assert.equal(s.status().recommendation,null);
  assert.doesNotMatch(JSON.stringify(records)+JSON.stringify(s.status())+JSON.stringify(f.getContext({})),/data:image|base64|fake-image-test-key/);
  const shorter=PublicRecords.sanitize({...records[0],forecast:{...forecast,expiresAt:new Date(BASE+7000).toISOString()}});
  assert.equal(shorter.forecast.expiresAt,new Date(BASE+7000).toISOString());
  f.advance(16000);assert.equal(s.status().recommendation,null);
});

test('missing or stale required context blocks image analysis and makes no provider call',async()=>{
  for(const mutate of [({current,spot})=>({current,spot:{...spot,observedAt:new Date(BASE-30000).toISOString()}}),
    ({current,spot})=>({current:{...current,observedAt:new Date(BASE-30000).toISOString()},spot}),
    ({current,spot})=>({current:{...current,terms:null},spot})]) {
    const f=fixture();let calls=0;const s=start(f,async()=>{calls++;});f.mutate(mutate);
    assert.throws(()=>s.acceptImage(f.image()));assert.equal((await s.tick()).status,'waiting_for_current_data');assert.equal(calls,0);
  }
});

test('Stop, Disconnect, opt-out, and round changes invalidate a pending image and late response',async()=>{
  for(const invalidate of [(s)=>s.control({action:'stop',commandId:3}),
    s=>s.control({action:'disconnect',commandId:3}),
    s=>s.updateSettings({intervalSeconds:1,screenshotEnabled:false,missingScanThreshold:2}),
    (s,f)=>{f.mutate(({current,spot})=>({current:{...current,sourceUrl:'https://robinhood.com/events/next'},spot}));s.reconcileContext();}]) {
    const f=fixture(),records=[];let resolve,signal;
    const s=start(f,(_url,options)=>{signal=options.signal;return new Promise(done=>{resolve=done;});},records);
    upload(s,f);const pending=s.tick();invalidate(s,f);
    assert.equal(signal.aborted,true);assert.equal(s.status().screenshot.available,false);
    resolve(new Response(JSON.stringify(response())));
    assert.equal((await pending).status,'discarded');assert.equal(records.length,0);
  }
});

test('image endpoint keeps Origin/custom-header gates and cannot bypass production paired-data requirements',async t=>{
  const f=fixture(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'image-http-'));
  const logFile=path.join(dir,'records.jsonl'),id='i'.repeat(32);let calls=0;
  const server=createServer({extensionId:id,logFile,now:f.now,fetchImpl:async()=>{calls++;return new Response(JSON.stringify(response()));}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const post=(route,body,origin='chrome-extension://'+id,custom='1')=>fetch(base+route,{method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json','X-Market-Observer':custom,Connection:'close'},body:JSON.stringify(body)});
  assert.equal((await post('/provider/image',f.image(),'https://evil.example')).status,403);
  assert.equal((await post('/provider/image',f.image(),'chrome-extension://'+id,'0')).status,404);
  await post('/provider/key',{key:'fake-image-test-key',commandId:1});
  assert.equal((await(await post('/provider/control',{action:'start',commandId:2})).json()).running,false);
  await post('/provider/settings',{intervalSeconds:1,screenshotEnabled:true,missingScanThreshold:2});
  await post('/records',{type:'spot',at:new Date(BASE).toISOString(),spot:f.spot()});
  for(const at of [BASE-1000,BASE]) await post('/records',{type:'observation',at:new Date(at).toISOString(),observation:{...f.current(),observedAt:new Date(at).toISOString()}});
  const imageStatus=await (await fetch(base+'/provider/status',{headers:{Connection:'close'}})).json();
  const large={...f.image(png(280,280,{noise:true})),captureToken:imageStatus.screenshot.captureToken};assert.ok(JSON.stringify(large).length>8192);
  assert.equal((await post('/provider/image',large)).status,400,'an image cannot bypass missing paired live data');
  assert.equal((await (await post('/provider/tick',{})).json()).status,'not_started');assert.equal(calls,0);
  const socket=new WebSocket(base.replace('http:','ws:')+'/observer',{origin:'chrome-extension://'+id});
  t.after(()=>socket.terminate());
  let cycle=await new Promise((resolve,reject)=>{socket.once('message',bytes=>resolve(JSON.parse(bytes)));socket.once('error',reject);});
  async function paired(sourceStatus){
    f.advance(1);const at=new Date(f.now()).toISOString();
    const health={sourceStatus,lastReadAt:at,lastSourceUpdateAt:new Date(f.now()-(sourceStatus==='fresh'?0:5000)).toISOString()};
    const observation={...f.current(),observedAt:at,sourceHealth:health,spotContext:{...f.spot(),observedAt:at,...health},
      acquisition:{generation:cycle.generation,cycleId:cycle.cycleId,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
      pairs:[{side:'YES',threshold:'63,713.28',condition:'or above',bid:59,ask:60},{side:'NO',threshold:'63,713.28',condition:'or above',bid:39,ask:40}]};
    assert.equal((await post('/records',{type:'observation',at,observation})).status,201);
  }
  await paired('fresh');
  const started=await(await post('/provider/control',{action:'start',commandId:3})).json();
  assert.equal(started.running,true);assert.equal(started.safety.ready,true);
  const accepted=await post('/provider/image',{...f.image(png(280,280,{noise:true})),captureToken:started.screenshot.captureToken});
  assert.equal(accepted.status,200);assert.equal((await accepted.json()).screenshot.available,true);assert.equal(calls,0);
  await paired('stale');
  const blocked=await (await fetch(base+'/provider/status',{headers:{Connection:'close'}})).json();
  assert.equal(blocked.screenshot.available,false);assert.equal(blocked.state,'waiting_for_current_data');
  assert.equal(blocked.running,true);assert.equal(blocked.safety.ready,false);assert.equal(blocked.safety.acquisitionGrace,true);
  assert.equal((await post('/provider/image',{...f.image(),captureToken:started.screenshot.captureToken})).status,400);
  assert.equal((await (await post('/provider/tick',{})).json()).status,'waiting_for_current_data');assert.equal(calls,0);
  f.advance(15000);
  // A new issued cycle avoids depending on wall-clock scheduling after advancing the fake clock past the heartbeat timeout.
  socket.terminate();
  const renewed=new WebSocket(base.replace('http:','ws:')+'/observer',{origin:'chrome-extension://'+id});
  t.after(()=>renewed.terminate());
  cycle=await new Promise((resolve,reject)=>{renewed.once('message',bytes=>resolve(JSON.parse(bytes)));renewed.once('error',reject);});
  await paired('fresh');
  const reconnected=await(await fetch(base+'/provider/status',{headers:{Connection:'close'}})).json();
  assert.equal(reconnected.running,false,'a changed observer generation cannot resume the previous run');assert.equal(calls,0);
  const resumed=await(await post('/provider/control',{action:'start',commandId:4,acknowledgedIncidentId:reconnected.safety.incidentId})).json();
  assert.equal(resumed.running,true);
  assert.equal((await post('/provider/image',{...f.image(),captureToken:resumed.screenshot.captureToken})).status,200);
  assert.equal((await(await post('/provider/tick',{})).json()).status,'forecast_recorded');
  for(let i=0;i<20;i++){
    const status=await(await fetch(base+'/provider/status',{headers:{Connection:'close'}})).json();
    if(status.lastForecast&&!status.requestInFlight)break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(calls,1);
  for(const route of ['/provider/status','/context','/snapshot','/export']) {
    const value=await fetch(base+route,{headers:{Connection:'close'}});assert.doesNotMatch(await value.text(),/data:image|base64|fake-image-test-key/);
  }
  assert.doesNotMatch(fs.readFileSync(logFile,'utf8'),/data:image|base64|fake-image-test-key/);
  assert.match(fs.readFileSync(logFile,'utf8'),/about-settlement-terms/);
});

test('capture tokens reject delayed uploads after Stop/restart, key replacement, opt-out/re-enable and round return',()=>{
  for(const change of [(s)=>{s.control({action:'stop',commandId:3});s.control({action:'start',commandId:4});},
    s=>{s.configure({key:'fake-replacement-key',commandId:3});s.control({action:'start',commandId:4});},
    s=>{s.updateSettings({intervalSeconds:1,screenshotEnabled:false,missingScanThreshold:2});
      s.updateSettings({intervalSeconds:1,screenshotEnabled:true,missingScanThreshold:2});},
    (s,f)=>{const original=f.current();f.mutate(({current,spot})=>({current:{...current,sourceUrl:'https://robinhood.com/events/token-next'},spot}));
      s.reconcileContext();f.mutate(({spot})=>({current:original,spot}));s.reconcileContext();}]) {
    const f=fixture();const s=start(f,async()=>new Response(JSON.stringify(response())));
    const first=s.status().screenshot.captureToken;
    assert.match(first,/^[a-f0-9]{64}$/);assert.equal(s.status().screenshot.captureToken,first);
    const delayed={...f.image(),captureToken:first};change(s,f);
    const next=s.status().screenshot.captureToken;assert.notEqual(next,first);
    assert.throws(()=>s.acceptImage(delayed),/capture token/);
    assert.equal(s.acceptImage({...f.image(),captureToken:next}).screenshot.available,true);
  }
});

test('capture grant expires, cannot be omitted or reused, and token is not in forecast/context exports',async()=>{
  const f=fixture(),records=[];let envelope;
  const s=start(f,async(_url,options)=>{envelope=JSON.parse(options.body);return new Response(JSON.stringify(response()));},records);
  const old=s.status().screenshot.captureToken;
  assert.throws(()=>s.acceptImage(f.image()),/capture token/);
  f.advance(15000);const token=s.status().screenshot.captureToken;assert.notEqual(token,old);
  assert.throws(()=>s.acceptImage({...f.image(),captureToken:old}),/capture token/);
  const body={...f.image(),captureToken:token};s.acceptImage(body);
  assert.throws(()=>s.acceptImage(body));assert.equal(s.status().screenshot.captureToken,null);
  assert.equal((await s.tick()).status,'forecast_recorded');
  assert.doesNotMatch(JSON.stringify(records)+JSON.stringify(f.getContext({}))+JSON.stringify(envelope),new RegExp(token+'|captureToken'));
});
