'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomUUID}=require('node:crypto');
const {listener,inbox}=require('../scripts/observer-alerts.cjs');
test('local incident receiver accepts pending codes once, rejects foreign input and retains 32 across restart',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-inbox-'));
  const put=(file,value)=>fs.writeFileSync(path.join(dir,file),value);
  const start=async()=>{
    const server=listener(dir);
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    return server;
  };
  let app=await start();
  t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});
  const url=()=> 'http://127.0.0.1:'+app.address().port+'/pmai/v1/';
  const post=async(event,headers={})=>(await fetch(url()+'incident',{method:'POST',body:JSON.stringify(event),
    headers:{'content-type':'application/json',...headers}})).status;
  const event={version:1,id:randomUUID(),code:'manual_start_mismatch',state:'opened',at:'2026-12-25T05:00:00.000Z'};
  const save=(event,attempts=1)=>put('observer-alerts.json',JSON.stringify({version:1,active:[],recent:[
    {event,delivery:'pending',attempts,nextAt:attempts?Date.now()+10000:0}]}));
  assert.equal((await fetch(url()+'ready')).status,204);
  save(event);
  assert.notEqual(await post(event),204);
  put('observer-alerts.enabled','pmai-loopback-v1');
  assert.equal(await post(event,{origin:'https://example.test'}),403);
  assert.equal(await post({...event,code:'transport_fault'}),403);
  assert.equal(await post({...event,extra:'unexpected'}),400);
  assert.equal(await post({...event,code:'invalid'}),400);
  assert.equal(await post({...event,id:randomUUID()}),403);
  save(event,0);
  assert.equal(await post(event),403);
  assert.deepEqual(inbox(dir),[]);
  save(event,3);
  assert.equal(await post(event),204);
  await new Promise(resolve=>app.close(resolve));
  app=await start();
  assert.equal(await post(event),204);
  assert.deepEqual(inbox(dir),[event]);
  for(let i=0;i<32;i++){
    const update={...event,id:randomUUID(),state:i%2?'opened':'recovered'};
    save(update);
    assert.equal(await post(update),204);
  }
  assert.equal(inbox(dir).length,32);
  assert.equal(inbox(dir).some(e=>e.id===event.id),false);
  put('observer-inbox.json','{}');
  save(event);
  assert.equal(await post(event),503);
  assert.equal(fs.readFileSync(path.join(dir,'observer-inbox.json'),'utf8'),'{}');
});
