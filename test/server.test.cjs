'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {createServer,createStartupTiming,BOOTSTRAP_SOURCE_HASH}=require('../companion/server.cjs');
const extensionId='a'.repeat(32),origin='chrome-extension://'+extensionId;
async function fixture(t,{timing=null,credentialStore=null,now=Date.now}={}){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'startup-timing-test-'));let calls=0;
 const server=createServer({extensionId,logFile:path.join(directory,'records.jsonl'),healthIntervalMs:60000,startupTiming:timing,credentialStore,now,
  fetchImpl:async()=>{calls++;throw Error('unexpected synthetic provider request');},publicFetchImpl:async()=>{calls++;throw Error('unexpected synthetic public request');},
  settlementReaderFactory:()=>({close(){},read:async()=>{calls++;throw Error('unexpected settlement request');}}),
  shadowLedgerFactory:()=>({observe(){},resolvePending:async()=>{},close(){},status:()=>({status:'waiting'}),export:()=>({records:[]})})});
 timing?.mark('listen','begin','pending');await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));assert.equal(calls,0);assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(directory,{recursive:true,force:true});});
 const request=(route,{method='GET',headers={},body=null}={})=>new Promise((resolve,reject)=>{
  const requestHeaders=Object.fromEntries(Object.entries({Origin:origin,Connection:'close',...headers}).filter(([,v])=>v!==undefined));
  const req=http.request({hostname:'127.0.0.1',port,path:route,method,headers:requestHeaders},res=>{let text='';res.on('data',x=>text+=x);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));});req.on('error',reject);if(body!==null)req.write(body);req.end();});
 return {request,port};
}
test('startup timing imported server is explicitly unavailable while bootstrap payload is unchanged',async t=>{
 const f=await fixture(t),trace=await f.request('/diagnostics/startup-timing');assert.equal(trace.status,200);assert.equal(trace.body.unavailable,true);assert.equal(trace.body.moduleEnteredAt,null);assert.deepEqual(trace.body.entries,[]);
 const boot=await f.request('/bootstrap/status');assert.equal(boot.status,200);assert.deepEqual(Object.keys(boot.body).sort(),['version','instanceId','pid','sourceHash','buildVersion','ready','provider'].sort());
 assert.equal(boot.body.ready,true);assert.equal(boot.body.sourceHash,BOOTSTRAP_SOURCE_HASH);assert.deepEqual(boot.body.provider,{running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false});
});
test('startup timing route binds exact server identity and does not mutate on a diagnostic read',async t=>{
 let at=Date.parse('2026-11-30T00:00:00Z'),ns=0n;const timing=createStartupTiming({now:()=>at,monotonic:()=>ns}),f=await fixture(t,{timing});
 const first=await f.request('/diagnostics/startup-timing');assert.equal(first.status,200);assert.equal(first.body.unavailable,false);assert.ok(first.body.entries.some(e=>e.phase==='provider_create'&&e.edge==='end'));assert.ok(first.body.entries.some(e=>e.phase==='listen'&&e.edge==='end'));
 assert.deepEqual((await f.request('/diagnostics/startup-timing')).body,first.body);
 at+=3;ns+=3000000n;const boot=await f.request('/bootstrap/status');const closed=(await f.request('/diagnostics/startup-timing')).body;
 assert.equal(closed.pid,boot.body.pid);assert.equal(closed.instanceId,boot.body.instanceId);assert.equal(closed.sourceHash,boot.body.sourceHash);assert.equal(closed.frozen,true);assert.equal(closed.entries.at(-1).phase,'first_bootstrap');assert.equal(closed.entries.at(-1).result,'finished');
 at+=100;ns+=100000000n;await f.request('/bootstrap/status');assert.deepEqual((await f.request('/diagnostics/startup-timing')).body,closed);
 assert.doesNotMatch(JSON.stringify(closed),/records\.jsonl|private|savedKey|credential|Authorization/i);assert.ok(Buffer.byteLength(JSON.stringify(closed))<=8192);
});
test('startup timing exact route rejects foreign Origin, wrong Host, method, query and body',async t=>{
 const f=await fixture(t);assert.equal((await f.request('/diagnostics/startup-timing')).status,200);
 for(const [route,options]of [['/diagnostics/startup-timing',{headers:{Origin:'https://foreign.example'}}],['/diagnostics/startup-timing',{headers:{Host:'foreign.example'}}],['/diagnostics/startup-timing',{method:'POST'}],['/diagnostics/startup-timing?secret=PRIVATE',{}],['/diagnostics/startup-timing',{headers:{'Content-Length':'1'},body:'x'}]])assert.notEqual((await f.request(route,options)).status,200);
 assert.equal((await f.request('/diagnostics/startup-timing',{headers:{Origin:undefined}})).status,200);
});
test('startup timing provider restoration keeps a synthetic store result private and preserves stopped state',async t=>{
 let loads=0;const timing=createStartupTiming(),f=await fixture(t,{timing,credentialStore:{supported:true,load(){loads++;return 'SYNTHETIC_PRIVATE_CANARY';}}});
 const v=(await f.request('/diagnostics/startup-timing')).body;assert.equal(loads,1);assert.equal(v.entries.filter(e=>e.phase==='provider_create'&&e.edge==='end').length,1);assert.doesNotMatch(JSON.stringify(v),/SYNTHETIC_PRIVATE_CANARY/);
 assert.deepEqual((await f.request('/bootstrap/status')).body.provider,{running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false});
});
test('startup timing uses independent diagnostic clocks without extra injected control-clock reads',async t=>{
 const samples=[[],[]];
 for(const [i,timing]of [null,createStartupTiming({now:()=>1234567890000,monotonic:()=>0n})].entries()){
  const f=await fixture(t,{timing,now:()=>{samples[i].push(1234567890000);return 1234567890000;}});
  await f.request('/bootstrap/status');await f.request('/diagnostics/startup-timing');
 }
 assert.ok(samples[0].length>0);assert.deepEqual(samples[1],samples[0]);
});
