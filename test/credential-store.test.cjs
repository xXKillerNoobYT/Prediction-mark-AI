const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createProviderSession} = require('../companion/provider-session.cjs');
const {createCredentialStore} = require('../companion/credential-store.cjs');
function store() {
  let value = null, fail = false;
  return {supported:true, load:()=>value, save:key=>{if(fail) throw Error(key); value=key;},
    forget:()=>{if(fail) throw Error(value); value=null;}, failure:x=>{fail=x;}, value:()=>value};
}
function session(credentialStore) {return createProviderSession({credentialStore,getContext:()=>null,appendForecast:()=>{}});}
test('remember, restart stopped, replace, forget and stale commands',async()=>{
  const db=store(), a=session(db), one='synthetic-key-one', two='synthetic-key-two';
  a.configure({key:one,remember:true,commandId:1});
  assert.equal(db.value(),one); assert.equal(a.status().running,false);
  const b=session(db); assert.equal(b.status().state,'configured_stopped');
  assert.equal((await b.tick()).status,'not_started');
  b.configure({key:two,remember:true,commandId:2}); assert.equal(db.value(),two);
  b.forget({commandId:3}); assert.equal(db.value(),null); assert.equal(b.status().configured,true);
  b.configure({key:one,remember:true,commandId:2}); assert.equal(db.value(),null);
  assert.equal(session(db).status().configured,false);
  assert.doesNotMatch(JSON.stringify(b.status()),/synthetic-key/);
});
test('failure preserves previous key and status never includes exception data',()=>{
  const db=store(), s=session(db); s.configure({key:'synthetic-key-one',remember:true,commandId:1});
  db.failure(true); assert.throws(()=>s.configure({key:'synthetic-key-two',remember:true,commandId:2}),/credential storage unavailable/);
  assert.equal(db.value(),'synthetic-key-one'); assert.equal(s.status().savedKey.reason,'save_failed');
  assert.throws(()=>s.forget({commandId:3}),/credential storage unavailable/);
  assert.equal(db.value(),'synthetic-key-one'); assert.doesNotMatch(JSON.stringify(s.status()),/synthetic-key/);
});
test('unsupported storage fails closed and session-only remains available',()=>{
  const db=createCredentialStore({platform:'linux'}), s=session(db);
  assert.equal(db.supported,false); assert.throws(()=>s.configure({key:'synthetic-key-one',remember:true,commandId:1}));
  s.configure({key:'synthetic-key-one',commandId:2}); assert.equal(s.status().configured,true);
});
test('Windows PowerShell loads the DPAPI type before the synthetic store test', {skip:process.platform!=='win32'},()=>{
  // Measure the hosted runner's first PowerShell launch separately. Each actual
  // store operation still starts its own process with the production timeout.
  const type=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; [Console]::Out.Write([Security.Cryptography.ProtectedData].FullName)"],
    {encoding:'utf8',windowsHide:true,timeout:30000,stdio:['ignore','pipe','pipe']});
  assert.equal(type,'System.Security.Cryptography.ProtectedData');
});
test('Windows DPAPI protects and replaces only an isolated synthetic credential', {skip:process.platform!=='win32'},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-key-test-'));
  try {
    const db=createCredentialStore({directory:dir}); db.save('synthetic-key-one');
    const file=path.join(dir,'PredictionMarketAI','jev-key.dpapi');
    assert.doesNotMatch(fs.readFileSync(file,'utf8'),/synthetic-key-one/); assert.equal(db.load(),'synthetic-key-one');
    db.save('synthetic-key-two'); assert.equal(db.load(),'synthetic-key-two'); db.forget(); assert.equal(db.load(),null);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('HTTP persistence is guarded and returns no credential',async t=>{
  const {createServer}=require('../companion/server.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-http-key-')), db=store(), id='a'.repeat(32);
  const server=createServer({extensionId:id,logFile:path.join(dir,'records'),credentialStore:db});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${server.address().port}`;
  const post=(route,body,origin=`chrome-extension://${id}`)=>fetch(base+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},body:JSON.stringify(body)});
  assert.equal((await post('/provider/key',{key:'synthetic-http-key',remember:true,commandId:1},'https://evil.example')).status,403);
  let result=await post('/provider/key',{key:'synthetic-http-key',remember:true,commandId:1});
  let text=await result.text(); assert.equal(result.status,200); assert.doesNotMatch(text,/synthetic-http-key/);
  assert.equal(JSON.parse(text).savedKey.saved,true);
  result=await post('/provider/forget',{commandId:2}); text=await result.text();
  assert.equal(JSON.parse(text).savedKey.saved,false); assert.equal(JSON.parse(text).configured,true);
  assert.doesNotMatch(text,/synthetic-http-key/); assert.equal(db.value(),null);
});
