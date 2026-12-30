'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),Module=require('node:module'),crypto=require('node:crypto');
const Startup=require('../extension/companion-startup.js');
const T=Date.parse('2026-11-27T04:00:00Z'),ID='11111111-1111-4111-8111-111111111111',SOURCE='a'.repeat(64);
function listeners(){const list=[];return {addListener:fn=>list.push(fn),emit:value=>{for(const fn of list)fn(value);}};}
function fixture(respond,store={},onDelay=()=>{}){
  let at=T,sequence=1;const ports=[],sent=[],timers=new Map(),changes=[],ready=[],unavailable=[],writes=[];
  const session={async get(key){return {[key]:structuredClone(store[key])};},async set(value){writes.push(structuredClone(value));Object.assign(store,structuredClone(value));}};
  const chrome={storage:{session},runtime:{connectNative(name){assert.equal(name,Startup.HOST);const p={onMessage:listeners(),onDisconnect:listeners(),
    disconnect(){p.closed=true;},postMessage(value){sent.push(structuredClone(value));queueMicrotask(()=>respond?.(value,p,chrome));},closed:false};ports.push(p);return p;}}};
  const make=()=>Startup.create({chrome,now:()=>at,randomId:()=>`11111111-1111-4111-8111-${String(sequence++).padStart(12,'0')}`,
    delay:async ms=>{at+=ms;onDelay();},setTimer:(fn,ms)=>{const id=sequence++;timers.set(id,{fn,ms});return id;},clearTimer:id=>timers.delete(id),
    onChange:value=>changes.push(value),onReady:value=>ready.push(value),onUnavailable:value=>unavailable.push(value)});
  const client=make();
  return {client,make,chrome,ports,sent,timers,store,writes,changes,ready,unavailable,advance:ms=>{at+=ms;},setNow:value=>{at=value;},now:()=>at};
}
const reply=(m,overrides={})=>({v:1,requestId:m.requestId,state:'ready_started',code:'COMPANION_READY',instanceId:ID,sourceHash:SOURCE,...overrides});
const flush=()=>new Promise(setImmediate);

test('only a previously collecting Observer can retry a timed-out refresh across worker wakes',async()=>{
  const f=fixture((m,p)=>{if(f.sent.length!==2)p.onMessage.emit(reply(m,{state:'ready_preserved'}));});
  await f.client.ensure();
  f.client.collected(7);
  f.advance(135000);
  const lost=f.client.ensure({refresh:true});await flush();
  const old=f.sent[1],oldPort=f.ports.at(-1);
  f.advance(20000);[...f.timers.values()][0].fn();
  assert.equal((await lost).code,'STARTUP_TIMEOUT');
  f.client.dispose();
  const wake=f.make();
  const pulse=command=>wake.ensure({observerCommand:command});
  await pulse(7);
  f.advance(10000);
  await wake.ensure();await pulse(8);await pulse(null);
  assert.equal(f.sent.length,2);
  const [a,b]=await Promise.all([pulse(7),pulse(7)]);
  assert.equal(a.state,'ready_preserved');assert.deepEqual(a,b);
  assert.equal(f.sent.length,3);assert.notEqual(old.requestId,f.sent[2].requestId);
  assert.equal(Date.parse(f.sent[2].expiresAt)-f.now(),20000);
  oldPort.onMessage.emit(reply(old));assert.equal(f.ready.length,2);
  assert.equal(f.sent.every(m=>m.op==='ENSURE_STATUS'),true);
});

test('DEC25 reconnect survives suspension before close and honors Stop at native dispatch',async()=>{
  const f=fixture((m,p)=>p.onMessage.emit(f.sent.length===2?
    {v:1,requestId:m.requestId,state:'blocked',code:'STARTUP_TIMEOUT'}:reply(m)));
  await f.client.ensure();
  const writes=f.writes.length;
  f.client.collected(7);f.client.collected(7);await flush();
  assert.equal(f.writes.length,writes+1);
  f.client.dispose();
  f.advance(90000);
  const wake=f.make();
  assert.equal((await wake.ensure()).code,'STARTUP_TIMEOUT');
  const before=structuredClone(f.store[Startup.KEY]);
  let enabled=true;
  const session=f.chrome.storage.session,save=session.set;
  session.set=async value=>{await save(value);enabled=false;};
  f.advance(30000);
  await wake.ensure({observerCommand:7,stillCurrent:()=>enabled});
  assert.equal(f.sent.length,2);
  assert.deepEqual(f.store[Startup.KEY],before);
  assert.equal((await wake.ensure({observerCommand:8})).state,'blocked');
  assert.equal(f.sent.length,2);
});

test('DEC25 reconnect joins a simultaneous boot lookup without losing the alarm or duplicating the check',async t=>{
  for(const enabled of [true,false]){
    const record={v:1,incidentId:ID,attempts:1,openedAt:T,deadlineAt:T+30000,state:'blocked',
      code:'STARTUP_TIMEOUT',readyAt:null,reconnect:{command:7,step:0}};
    const f=fixture((m,p)=>p.onMessage.emit(reply(m)),{[Startup.KEY]:record});
    t.after(()=>f.client.dispose());f.advance(30000);
    const alarm=()=>f.client.ensure({observerCommand:7,stillCurrent:()=>enabled});
    const [boot,a,b]=await Promise.all([f.client.ensure(),alarm(),alarm()]);
    assert.equal(boot.cached,true);assert.deepEqual(a,b);
    assert.equal(a.state,enabled?'ready_started':'blocked');
    assert.equal(f.sent.length,enabled?1:0);
  }
});

test('DEC25 reconnect cannot resume an interrupted automatic attempt without the same enabled command',async t=>{
  for(const state of ['starting','blocked']){
    const record={v:1,incidentId:ID,attempts:1,openedAt:T,deadlineAt:T+30000,state,
      code:state==='starting'?'STARTUP_BUSY':'HOST_DISCONNECTED',readyAt:null,reconnect:{command:7,step:1}};
    const f=fixture((m,p)=>p.onMessage.emit(reply(m)),{[Startup.KEY]:record});
    t.after(()=>f.client.dispose());
    await f.client.ensure();await f.client.ensure({observerCommand:8});
    await f.client.ensure({observerCommand:7,stillCurrent:()=>false});
    assert.equal(f.sent.length,0);assert.deepEqual(f.store[Startup.KEY],record);
    assert.equal((await f.client.ensure({observerCommand:7})).state,'ready_started');
    assert.equal(f.sent.length,1);
  }
});

test('Observer reconnect backs off and never retries a cold timeout or a hard refusal',async()=>{
  for(const problem of ['cold','PORT_OWNER_UNVERIFIED','SOURCE_MISMATCH','MAINTENANCE_HOLD','HOST_RESPONSE_UNVERIFIED','STARTUP_TIMEOUT']){
    const f=fixture((m,p)=>{
      if(f.sent.length===1&&problem!=='cold')p.onMessage.emit(reply(m));
      else if(!['cold','STARTUP_TIMEOUT'].includes(problem))p.onMessage.emit({v:1,requestId:m.requestId,state:'blocked',code:problem});
    });
    if(problem!=='cold'){await f.client.ensure();f.client.collected(7);f.advance(35000);}
    const fail=async task=>{
      await flush();
      if(f.timers.size){
        const [id,timer]=f.timers.entries().next().value;
        f.timers.delete(id);f.advance(timer.ms);timer.fn();
      }
      assert.equal((await task).state,'blocked');
    };
    await fail(f.client.ensure({refresh:true}));
    const pulse=()=>fail(f.client.ensure({observerCommand:7}));
    if(problem==='STARTUP_TIMEOUT'){
      f.advance(10000);await pulse();assert.equal(f.sent.length,3);
      f.advance(39999);await pulse();assert.equal(f.sent.length,3);
      f.advance(1);await pulse();assert.equal(f.sent.length,4);
      for(const delay of [120000,240000,300000,300000]){
        const count=f.sent.length;
        f.advance(delay-20001);await pulse();assert.equal(f.sent.length,count);
        f.advance(1);await pulse();assert.equal(f.sent.length,count+1);
      }
    }else{
      const count=f.sent.length;f.advance(600000);await pulse();assert.equal(f.sent.length,count,problem);
    }
  }
});

test('a cached port incident retains the verification time and a simultaneous deliberate retry checks once',async t=>{
  const f=fixture((m,p)=>p.onMessage.emit(f.sent.length===1?
    {v:1,requestId:m.requestId,state:'blocked',code:'PORT_OWNER_UNVERIFIED'}:reply(m)));
  t.after(()=>f.client.dispose());
  const first=await f.client.ensure();assert.equal(first.code,'PORT_OWNER_UNVERIFIED');
  const wake=f.make();t.after(()=>wake.dispose());f.advance(60000);
  const background=wake.ensure({refresh:true}),retry=wake.ensure({retry:true}),repeat=wake.ensure({retry:true});
  const cached=await background;
  assert.equal((await retry).code,'COMPANION_READY');assert.equal((await repeat).code,'COMPANION_READY');
  assert.equal(f.sent.length,2);assert.equal(cached.checkedAt,first.checkedAt);assert.equal(cached.cached,true);
  assert.equal(wake.status().checkedAt,new Date(f.now()).toISOString());assert.equal(wake.status().cached,false);
});

test('legacy blocked records have no invented verification time, retry also rechecks an open ready port',async t=>{
  const f=fixture((m,p)=>p.onMessage.emit(reply(m)),{[Startup.KEY]:{v:1,incidentId:ID,attempts:1,
    openedAt:T,deadlineAt:T+30000,state:'blocked',code:'PORT_OWNER_UNVERIFIED',readyAt:null}});
  t.after(()=>f.client.dispose());
  assert.equal((await f.client.ensure()).checkedAt,null);
  await f.client.ensure({retry:true});await f.client.ensure({retry:true});assert.equal(f.sent.length,2);
});

test('a simultaneous explicit retry cannot inherit a sleeping worker’s spent launch budget',async t=>{
  const f=fixture((m,p)=>p.onMessage.emit(reply(m)),{[Startup.KEY]:{v:1,incidentId:ID,attempts:3,
    openedAt:T,deadlineAt:T+30000,state:'starting',code:'STARTUP_BUSY',readyAt:null}});
  t.after(()=>f.client.dispose());f.advance(30001);
  const wake=f.client.ensure({refresh:true}),retry=f.client.ensure({retry:true});
  assert.equal((await wake).code,'STARTUP_BUDGET_EXHAUSTED');
  assert.equal((await retry).code,'COMPANION_READY');assert.equal(f.sent.length,1);
});
test('S1 startup coalesces concurrent ensures and sends only the fixed native operation',async t=>{
  let held;const f=fixture((m,p)=>{held=()=>p.onMessage.emit(reply(m));});t.after(()=>f.client.dispose());
  const first=f.client.ensure(),second=f.client.ensure();assert.equal(first,second);await flush();
  assert.equal(f.sent.length,1);assert.equal(f.writes[0][Startup.KEY].attempts,1);assert.equal(f.client.status().state,'starting');held();
  assert.equal((await first).state,'ready_started');assert.equal(f.ready.length,1);assert.deepEqual(Object.keys(f.sent[0]),['v','op','requestId','expiresAt']);
  assert.equal(f.sent[0].op,'ENSURE_STATUS');assert.equal(Date.parse(f.sent[0].expiresAt),T+Startup.REQUEST_MS);
  assert.equal((await f.client.ensure()).state,'ready_started');assert.equal(f.sent.length,1);assert.equal(f.ports[0].closed,false);
});

const expired=m=>({v:1,requestId:m.requestId,state:'blocked',code:'HOST_REQUEST_EXPIRED'});

for(const retry of [false,true])test('independent '+(retry?'settings retry':'passive bootstrap')+' keeps its transient budget after native expiry',async t=>{
  const f=fixture((message,port)=>{
    if(f.sent.length===1){
      f.advance(19999);
      port.onMessage.emit(expired(message));
    }else if(f.sent.length===2){
      port.onMessage.emit({v:1,requestId:message.requestId,state:'starting',code:'STARTUP_BUSY'});
    }else port.onMessage.emit(reply(message,{state:'ready_preserved'}));
  });
  t.after(()=>f.client.dispose());
  assert.equal((await f.client.ensure({retry})).state,'ready_preserved');
  assert.equal(f.sent.length,3);
  assert.equal(Date.parse(f.sent[2].expiresAt),T+30000);
});

test('a worker wake cannot dispatch a third request for a suspended explicit timeout recheck',async t=>{
  const f=fixture((message,port)=>{
    if(f.sent.length>=3)port.onMessage.emit(reply(message,{state:'ready_preserved'}));
  });
  t.after(()=>f.client.dispose());
  const started=f.client.ensure({retry:true,pendingStart:()=>true});
  await flush();
  f.advance(20000);
  [...f.timers.values()][0].fn();
  await flush();
  assert.equal(f.sent.length,2);
  f.client.dispose();
  await started;
  const wake=f.make();
  t.after(()=>wake.dispose());
  const boot=await wake.ensure();
  assert.equal(f.sent.length,2,'a passive wake cannot continue the previous Start’s recheck');
  assert.equal(boot.code,'STARTUP_TIMEOUT');
  assert.equal((await wake.ensure({retry:true})).state,'ready_preserved');
  assert.equal(f.sent.length,3,'an independent settings retry can open its own incident');
});

test('first native expiry rechecks readiness once inside the original incident',async t=>{
  const f=fixture((m,p)=>{
    if(f.sent.length===1){f.advance(19999);p.onMessage.emit(expired(m));}
    else{
      f.ports[0].onMessage.emit(reply(f.sent[0]));
      p.onMessage.emit(reply(m,{state:'ready_preserved'}));
    }
  });
  t.after(()=>f.client.dispose());
  const task=f.client.ensure({retry:true});
  assert.equal(f.client.ensure({retry:true}),task);
  assert.equal((await task).state,'ready_preserved');
  assert.deepEqual(f.sent.map(m=>m.op),['ENSURE_STATUS','ENSURE_STATUS']);
  assert.notEqual(f.sent[0].requestId,f.sent[1].requestId);
  assert.equal(f.ports[0].closed,true);
  assert.deepEqual(f.sent.map(m=>Date.parse(m.expiresAt)),[T+20000,T+30000]);
  assert.ok(f.writes.every(w=>w[Startup.KEY].incidentId===f.store[Startup.KEY].incidentId&&w[Startup.KEY].deadlineAt===T+30000));
  assert.equal(f.store[Startup.KEY].attempts,2);
  assert.equal(f.ready.length,1);
  assert.ok(!f.changes.some(value=>value.state==='blocked'));
});

test('DEC25 reconnect handles an exact deadline expiry before the timeout callback, never late success',async t=>{
  for(const mode of ['deadline','late','wrong-id','extra','ready']){
    const f=fixture((m,p)=>{
      if(f.sent.length!==2)return p.onMessage.emit(reply(m));
      f.advance(mode==='deadline'?20000:20001);
      const response=mode==='ready'?reply(m):expired(m);
      if(mode==='wrong-id')response.requestId=ID;
      if(mode==='extra')response.instanceId=ID;
      p.onMessage.emit(response);
    });
    t.after(()=>f.client.dispose());
    await f.client.ensure();f.client.collected(7);f.advance(60000);
    const recoverable=['deadline','late'].includes(mode);
    const refusal=await f.client.ensure({refresh:true});
    assert.equal(refusal.code,recoverable?'STARTUP_TIMEOUT':'HOST_RESPONSE_UNVERIFIED',mode);
    assert.equal(f.ready.length,1);assert.equal(f.sent.length,2);
    f.advance(30000);
    await f.client.ensure({observerCommand:7});
    assert.equal(f.sent.length,recoverable?3:2,mode);
    assert.equal(f.ready.length,recoverable?2:1,mode);
  }
});

test('DEC25 reconnect refuses malformed native failures without spending another budget',async t=>{
  for(const code of ['HOST_DISCONNECTED','STARTUP_TIMEOUT','STARTUP_BUDGET_EXHAUSTED','STARTUP_BUSY']){
    const f=fixture((m,p)=>p.onMessage.emit(f.sent.length===1?reply(m):
      {v:1,requestId:m.requestId,state:'blocked',code,...(code==='STARTUP_BUSY'?{}:{instanceId:ID})}));
    t.after(()=>f.client.dispose());
    await f.client.ensure();f.client.collected(7);f.advance(60000);
    assert.equal((await f.client.ensure({refresh:true})).code,'HOST_RESPONSE_UNVERIFIED',code);
    f.advance(300000);await f.client.ensure({observerCommand:7});
    assert.equal(f.sent.length,2,code);
  }
});

test('DEC25 reconnect rechecks Stop after reserving the silent socket verification',async()=>{
  const f=fixture((m,p)=>p.onMessage.emit(reply(m)));
  await f.client.ensure();f.client.collected(7);f.advance(35000);
  let enabled=true;
  const session=f.chrome.storage.session,save=session.set;
  session.set=async value=>{await save(value);enabled=false;};
  assert.equal((await f.client.ensure({refresh:true,observerCommand:7,stillCurrent:()=>enabled})).state,'blocked');
  f.advance(60000);await f.client.ensure();
  assert.equal(f.sent.length,1);
});

test('a second native expiry stays blocked across worker wakes',async t=>{
  const f=fixture((m,p)=>p.onMessage.emit(expired(m)));
  t.after(()=>f.client.dispose());
  assert.equal((await f.client.ensure()).code,'HOST_REQUEST_EXPIRED');
  assert.equal(f.sent.length,2);
  const wake=f.make();t.after(()=>wake.dispose());
  assert.equal((await wake.ensure({refresh:true})).cached,true);
  assert.equal(f.sent.length,2);
  assert.equal(f.ready.length,0);
});

test('native expiry recheck rejects wrong correlation, proof fields, late replies and expired incidents',async t=>{
  for(const mode of ['correlation','proof','late','sleep','dispose']){
    const f=fixture((m,p)=>{
      if(mode==='late')f.advance(20000);
      const response=expired(m);
      if(mode==='correlation')response.requestId=ID;
      if(mode==='proof')response.instanceId=ID;
      p.onMessage.emit(response);
    },{},()=>{
      if(mode==='sleep')f.advance(30000);
      if(mode==='dispose')f.client.dispose();
    });
    t.after(()=>f.client.dispose());
    const result=await f.client.ensure();
    assert.equal(result.code,mode==='sleep'?'STARTUP_BUDGET_EXHAUSTED':mode==='dispose'?'HOST_TRANSPORT_UNAVAILABLE':'HOST_RESPONSE_UNVERIFIED',mode);
    assert.equal(f.sent.length,1);
    assert.equal(f.ready.length,0);
  }
});

test('cold handoff accepts a verified launch after slow restore within the original incident',async t=>{
  const f=fixture((m,p)=>{
    if(f.sent.length===1){
      f.advance(1350);
      p.onMessage.emit({v:1,requestId:m.requestId,state:'starting',code:'STARTUP_BUSY'});
      return;
    }
    const readyAt=T+24500;
    const deadline=Date.parse(m.expiresAt);
    f.setNow(Math.min(readyAt,deadline));
    if(readyAt>=deadline)[...f.timers.values()][0].fn();
    else p.onMessage.emit(reply(m));
  });
  t.after(()=>f.client.dispose());
  const result=await f.client.ensure();
  assert.equal(result.code,'COMPANION_READY');
  assert.equal(result.state,'ready_started');
  assert.equal(f.ready.length,1);
  assert.equal(f.sent.length,2);
  assert.equal(Date.parse(f.sent[1].expiresAt),T+30000);
  assert.equal(f.store[Startup.KEY].deadlineAt,T+30000);
  assert.ok(!f.changes.some(value=>value.state==='blocked'));
});

test('a worker waking during launch waits for the same bounded check and refuses late readiness',async t=>{
  const record={v:1,incidentId:ID,attempts:1,openedAt:T,deadlineAt:T+30000,state:'starting',code:'STARTUP_BUSY',readyAt:null};
  const f=fixture(null,{[Startup.KEY]:record});
  t.after(()=>f.client.dispose());
  f.advance(2100);
  const task=f.client.ensure();await flush();
  const deadline=Date.parse(f.sent[0].expiresAt);
  assert.equal(deadline,T+30000);
  assert.ok(deadline-f.now()<=20000);
  assert.equal(f.store[Startup.KEY].incidentId,ID);
  f.setNow(deadline);[...f.timers.values()][0].fn();
  assert.equal((await task).code,'STARTUP_TIMEOUT');
  f.ports[0].onMessage.emit(reply(f.sent[0]));
  assert.equal(f.ready.length,0);
  assert.equal(f.sent.length,1);
});

test('disposal or sleep past the cold deadline prevents another native request',async t=>{
  for(const dispose of [true,false]){
    const record={v:1,incidentId:ID,attempts:1,openedAt:T,deadlineAt:T+30000,state:'starting',code:'STARTUP_BUSY',readyAt:null};
    const f=fixture(()=>assert.fail('unexpected host request'),{[Startup.KEY]:record},()=>{
      if(dispose)f.client.dispose();
      else f.setNow(T+30001);
    });
    t.after(()=>f.client.dispose());
    const result=await f.client.ensure();
    assert.equal(result.code,dispose?'HOST_TRANSPORT_UNAVAILABLE':'STARTUP_BUDGET_EXHAUSTED');
    assert.equal(f.sent.length,0);
    assert.equal(f.ready.length,0);
  }
});

test('S1 missing host is explicit and worker wakes do not reset its failure budget',async t=>{
  const f=fixture((m,p,c)=>{c.runtime.lastError={message:'Specified native messaging host not found.'};p.onDisconnect.emit();delete c.runtime.lastError;});t.after(()=>f.client.dispose());
  assert.equal((await f.client.ensure()).code,'HOST_NOT_INSTALLED');assert.equal(f.sent.length,1);
  const next=f.make();t.after(()=>next.dispose());assert.equal((await next.ensure()).code,'HOST_NOT_INSTALLED');assert.equal(f.sent.length,1);
  assert.equal((await next.ensure({retry:true})).code,'HOST_NOT_INSTALLED');assert.equal(f.sent.length,2);
});

test('S1 transient failures have three total attempts across repeated ensures and replacement workers',async t=>{
  const f=fixture((m,p)=>p.onDisconnect.emit());t.after(()=>f.client.dispose());
  const result=await f.client.ensure();assert.equal(result.code,'STARTUP_BUDGET_EXHAUSTED');assert.equal(f.sent.length,3);
  assert.equal(f.store[Startup.KEY].attempts,3);assert.equal(f.now(),T+4000);
  for(let i=0;i<3;i++){const next=f.make();assert.equal((await next.ensure()).code,'STARTUP_BUDGET_EXHAUSTED');next.dispose();}
  assert.equal(f.sent.length,3);
});

test('S1 clock reversal and malformed durable startup records cannot call the host',async t=>{
  for(const changed of ['attempts','deadlineAt','openedAt']){
    const record={v:1,incidentId:ID,attempts:1,openedAt:T,deadlineAt:T+30000,state:'starting',code:'STARTUP_BUSY',readyAt:null};
    record[changed]=changed==='attempts'?'1':changed==='deadlineAt'?T+30001:T+1;
    const f=fixture(()=>assert.fail('host called'),{[Startup.KEY]:record});t.after(()=>f.client.dispose());assert.equal((await f.client.ensure()).code,'HOST_STATE_UNAVAILABLE');assert.equal(f.sent.length,0);
  }
});

test('S1 deadline closes pending startup and ignores late success without financial side effects',async t=>{
  let late;const f=fixture((m,p)=>{late=()=>p.onMessage.emit(reply(m));});t.after(()=>f.client.dispose());
  const started=f.client.ensure();await flush();assert.equal(f.timers.size,1);f.advance(20001);[...f.timers.values()][0].fn();
  assert.equal((await started).code,'STARTUP_TIMEOUT');late();assert.equal(f.ready.length,0);assert.equal(f.client.status().state,'blocked');assert.equal(f.ports[0].closed,true);
});

test('S1 native replies reject added data contradictions unknown codes and mismatched correlations',async t=>{
  const mutations=[v=>({...v,path:'private-canary'}),v=>({...v,requestId:'other'}),v=>({...v,sourceHash:'short'}),v=>({...v,code:'UNKNOWN_PRIVATE_CANARY'}),
    v=>({...v,state:'blocked'}),v=>({...v,state:'starting',code:'COMPANION_READY'})];
  for(const change of mutations){const f=fixture((m,p)=>p.onMessage.emit(change(reply(m))));t.after(()=>f.client.dispose());assert.equal((await f.client.ensure()).code,'HOST_RESPONSE_UNVERIFIED');assert.equal(f.ready.length,0);assert.doesNotMatch(JSON.stringify(f.client.status()),/private-canary|PRIVATE_CANARY/);}
});

test('S1 an old native port cannot restore readiness after a newer failed attempt',async t=>{
  let old;const f=fixture((m,p)=>{if(!old){old={m,p};p.onMessage.emit(reply(m));}else p.onMessage.emit({v:1,requestId:m.requestId,state:'blocked',code:'SOURCE_MISMATCH'});});t.after(()=>f.client.dispose());
  assert.equal((await f.client.ensure()).state,'ready_started');old.p.onDisconnect.emit();assert.equal(f.unavailable.length,1);
  assert.equal((await f.client.ensure()).code,'SOURCE_MISMATCH');old.p.onMessage.emit(reply(old.m));assert.equal(f.client.status().code,'SOURCE_MISMATCH');assert.equal(f.ready.length,1);
});

function fixtureModule(file,edit,exports){
  const filename=path.join(__dirname,file),m=new Module(filename,module);m.filename=filename;m.paths=Module._nodeModulePaths(__dirname);const original=m.require.bind(m);
  m.require=id=>id==='node:test'?()=>{}:original(id);m._compile(edit(fs.readFileSync(filename,'utf8').replace(/\r\n/g,'\n'))+'\nmodule.exports='+exports+';',filename);return m.exports;
}
function background(probe){
  const {rig}=fixtureModule('auto-background.test.cjs',text=>{
    const change=(from,to)=>{assert.equal(text.split(from).length,2,from);text=text.replace(from,to);};
    change('function rig({workflowWrites=false','function rig({startupProbe,workflowWrites=false');
    change('  const context=vm.createContext({chrome,',"  chrome.storage.session=startupProbe.store;chrome.runtime.connectNative=startupProbe.connectNative;\n  const Startup=require('../extension/companion-startup.js');\n  const CompanionStartup={...Startup,create:options=>Startup.create({...options,...startupProbe.timing})};\n  const context=vm.createContext({chrome,CompanionStartup,");return text;
  },'{rig}');
  return rig({workflowWrites:true,startupProbe:probe});
}

test('one header Start can be stopped before cold host readiness without replaying Auto',async()=>{
  let accept;const store={};const probe={store:{async get(k){return {[k]:store[k]};},async set(v){Object.assign(store,v);}},connectNative(){return {onMessage:{addListener(fn){accept=fn;}},onDisconnect:{addListener(){}},postMessage(m){probe.message=m;},disconnect(){}};}};
  const r=background(probe);await flush();assert.equal(probe.message.op,'ENSURE_STATUS');
  const start=r.invoke({type:'WORKFLOW_START',mode:'auto',cycleLimit:3,limits:r.limits});
  assert.equal((await r.invoke({type:'AUTO_ARM',limits:r.limits})).reason,'companion_not_ready');
  assert.equal(r.writes.some(w=>w.body?.action==='start'),false);assert.equal(r.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
  await r.invoke({type:'WORKFLOW_STOP'});accept(reply(probe.message));assert.equal((await start).state,'stopped');await flush();
  assert.equal(r.writes.some(w=>w.body?.action==='start'),false);assert.equal(r.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
  assert.equal((await r.invoke({type:'WORKFLOW_STATUS'})).state,'stopped');
  const portsBefore=probe.message.requestId;assert.equal(await r.invoke({type:'COMPANION_ENSURE',retry:true},{id:'foreign',url:'https://robinhood.com/events/synthetic'}),null);assert.equal(probe.message.requestId,portsBefore);
});
test('Start Observer alone retries an old port block without Jev or Auto activation',async()=>{
  const saved={},messages=[];
  const r=background({store:{async get(k){return {[k]:saved[k]};},async set(v){Object.assign(saved,v);}},
    connectNative(){let respond;return {onMessage:{addListener(fn){respond=fn;}},onDisconnect:{addListener(){}},
      postMessage(m){messages.push(m);queueMicrotask(()=>respond(messages.length===1?
        {v:1,requestId:m.requestId,state:'blocked',code:'PORT_OWNER_UNVERIFIED'}:reply(m)));},disconnect(){}};}});
  await flush();assert.equal(messages.length,1);
  const observer=await r.invoke({type:'OBSERVER_START'});
  assert.equal(messages.length,2);assert.equal(observer.status,'started');
  assert.equal(r.writes.some(w=>w.body?.action==='start'),false);
  assert.equal(r.events.some(e=>['PREPARE','COMMIT'].includes(e.event)),false);
});

for(const scenario of ['ready','late reply','stop before recheck','stop during recheck','restart',
  'busy recheck','busy recheck after Stop','disconnected recheck','disconnected recheck after Stop',
  'typed expiry then busy','typed expiry then disconnect'])test('Start Observer with a timed-out first native request: '+scenario,async()=>{
  const saved={observerInitialized:true},checks=[],timers=new Set();
  const typedExpiry=scenario.startsWith('typed expiry');
  const failedRecheck=scenario.includes('busy')?'busy':scenario.includes('disconnect')?'disconnected':null;
  let now=T;
  const r=background({store:{async get(key){return {[key]:saved[key]};},async set(value){Object.assign(saved,value);}},
    timing:{now:()=>now,setTimer(fn){timers.add(fn);return fn;},clearTimer:fn=>timers.delete(fn),delay:async ms=>{now+=ms;}},
    connectNative(){let receive,disconnected;const port={closed:false,onMessage:{addListener(fn){receive=fn;}},onDisconnect:{addListener(fn){disconnected=fn;}},
      postMessage(message){
        checks.push({message,port,ready:()=>receive(reply(message)),expire:()=>receive(expired(message)),disconnected,
          busy:()=>receive({v:1,requestId:message.requestId,state:'starting',code:'STARTUP_BUSY'})});
        if(failedRecheck&&checks.length>2)queueMicrotask(()=>receive({v:1,requestId:message.requestId,state:'blocked',code:'PORT_OWNER_UNVERIFIED'}));
      },disconnect(){port.closed=true;}};return port;}});
  Object.assign(r.state,{enabled:false,eventTabId:null,spotTabId:null,collectorReadyCommandId:null,observationBinding:null});
  Object.assign(r.provider,{running:false,configured:false});
  const queries=[],opened=[];
  const stop=['stop during recheck','restart'].includes(scenario)||scenario.endsWith('after Stop');
  const query=r.tabs.query;
  r.tabs.query=async options=>{
    queries.push(options);
    return (await query(options)).filter(tab=>tab.id===1||opened.length>0);
  };
  r.tabs.create=async options=>{opened.push(structuredClone(options));return {id:2};};
  await flush();
  const start=()=>r.invoke({type:'OBSERVER_START'});
  const task=start(),duplicate=start();
  await flush();
  assert.equal(checks.length,1,'the explicit Start joins the pending boot check');
  assert.equal(queries.length,0);
  assert.equal(timers.size,1);
  if(scenario==='stop before recheck')assert.equal((await r.invoke({type:'OBSERVER_CANCEL_START'})).status,'received');
  now=Date.parse(checks[0].message.expiresAt)-(typedExpiry?1:0);
  if(typedExpiry)checks[0].expire();
  else if(scenario==='late reply')checks[0].ready();
  else [...timers][0]();
  await flush();
  if(scenario==='stop before recheck'){
    assert.deepEqual((await Promise.all([task,duplicate])).map(result=>result.reason),['collector_changed','collector_changed']);
    assert.equal(checks.length,1);
    assert.equal(r.state.enabled,false);
    assert.equal(queries.length,0);
    return;
  }
  assert.equal(checks.length,2,'one explicit Start must recheck when the first request times out within its incident');
  assert.equal(checks[0].port.closed,true);
  assert.notEqual(checks[1].message.requestId,checks[0].message.requestId);
  assert.equal(Date.parse(checks[1].message.expiresAt),T+30000);
  checks[0].ready();
  await flush();
  assert.equal(queries.length,0,'an expired request cannot authorize discovery');
  if(stop)assert.equal((await r.invoke({type:'OBSERVER_CANCEL_START'})).status,'received');
  const replacement=scenario==='restart'?start():null;
  if(failedRecheck){
    assert.equal(now,T+(typedExpiry?20999:21000));
    checks[1][failedRecheck]();
    const results=await Promise.all([task,duplicate]);
    assert.equal(checks.length,2,'a timeout recheck refusal must not dispatch a third readiness request');
    assert.deepEqual(results.map(result=>result.status),Array(2).fill(stop?'observations_not_ready':'companion_not_ready'));
    assert.equal(r.state.companionStartup.state,'blocked');
    assert.equal(r.state.companionStartup.code,typedExpiry?'HOST_REQUEST_EXPIRED':'STARTUP_TIMEOUT');
    assert.equal(r.state.enabled,false);
    assert.equal(queries.length,0);
    assert.equal(r.writes.some(w=>w.body.active===true||w.body.action==='start'),false);
    return;
  }
  now=T+24000;
  checks[1].ready();
  const results=await Promise.all([task,duplicate]);
  assert.deepEqual(results.map(result=>result.status),Array(2).fill(stop?'observations_not_ready':'started'));
  assert.equal(queries.length,stop?0:2);
  assert.equal(r.state.enabled,!stop);
  if(replacement){
    await flush();
    assert.equal(checks.length,3,'a new Start must get its own readiness check after Stop');
    assert.equal(queries.length,0);
    checks[2].ready();
    assert.equal((await replacement).status,'started');
  }
  const started=!stop||replacement!==null;
  assert.equal(r.writes.filter(w=>w.url.endsWith('/collector')&&w.body.active===true).length,started?1:0);
  assert.deepEqual(opened,started?[{url:'https://robinhood.com/crypto/BTC',active:false}]:[]);
  if(started){
    assert.equal(r.state.eventTabId,1);
    assert.equal(r.state.spotTabId,2);
    assert.equal(r.state.observationBinding.collectorCommandId,r.state.collectorCommandId);
  }
  assert.equal(r.provider.running,false);
  assert.equal(r.writes.some(w=>w.body?.action==='start'),false);
  assert.equal(r.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
});

for(const scenario of ['canceled cached Start','canceled before dispatch','authorized settings retry','passive bootstrap'])test('Observer Stop during bootstrap lookup: '+scenario,async()=>{
  const lookup=Promise.withResolvers(),reservation=Promise.withResolvers(),release=Promise.withResolvers(),checks=[];
  const previous={v:1,incidentId:ID,attempts:1,openedAt:T-60000,deadlineAt:T-30000,
    state:'blocked',code:'STARTUP_TIMEOUT',readyAt:null};
  const passive=scenario==='passive bootstrap',settings=scenario==='authorized settings retry';
  const beforeDispatch=scenario==='canceled before dispatch';
  const saved={observerInitialized:true};
  let first=true;
  const r=background({store:{async get(key){
    if(key===Startup.KEY&&first){
      first=false;
      await lookup.promise;
      if(!passive)saved[key]=previous;
    }
    return {[key]:saved[key]};
  },async set(value){
    Object.assign(saved,value);
    if(beforeDispatch&&value[Startup.KEY]?.state==='starting'){
      reservation.resolve();
      await release.promise;
    }
  }},timing:{now:()=>T},
  connectNative(){let receive;return {onMessage:{addListener(fn){receive=fn;}},onDisconnect:{addListener(){}},disconnect(){},
    postMessage(message){checks.push(message);queueMicrotask(()=>receive(reply(message)));}};}});
  Object.assign(r.state,{enabled:false,eventTabId:null,spotTabId:null});
  await flush();
  const start=r.invoke({type:'OBSERVER_START'});
  await flush();
  const settingsRetry=settings?r.invoke({type:'COMPANION_ENSURE',retry:true},
    {id:'owned',url:'chrome-extension://owned/settings.html'}):null;
  if(beforeDispatch){lookup.resolve();await reservation.promise;}
  assert.equal((await r.invoke({type:'OBSERVER_CANCEL_START'})).status,'received');
  lookup.resolve();
  release.resolve();
  assert.equal((await start).reason,'collector_changed');
  if(settingsRetry)assert.equal((await settingsRetry).state,'ready_started');
  assert.equal(checks.length,passive||settings?1:0,'Stop can retire only the canceled Start’s lookup continuation');
  assert.equal(r.state.companionStartup.state,passive||settings?'ready_started':'blocked');
  assert.equal(r.state.enabled,false);
  assert.equal(r.writes.some(w=>w.body.active===true||w.body.action==='start'),false);
});
for(const stop of [false,true])test('Manual native expiry recheck '+(stop?'honors Stop':'starts the provider once'),async()=>{
  const saved={},messages=[],recheck=Promise.withResolvers();
  const r=background({store:{async get(k){return {[k]:saved[k]};},async set(v){Object.assign(saved,v);}},
    connectNative(){let respond;return {onMessage:{addListener(fn){respond=fn;}},onDisconnect:{addListener(){}},disconnect(){},
      postMessage(m){
        messages.push(m);
        if(messages.length===1)queueMicrotask(()=>respond(reply(m)));
        else if(messages.length===2)queueMicrotask(()=>respond(expired(m)));
        else recheck.resolve(()=>respond(reply(m)));
      }};}});
  await flush();
  assert.equal(messages.length,1);
  const task=r.invoke({type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits,requireStopped:true});
  const finish=await Promise.race([recheck.promise,task]);
  assert.equal(messages.length,3);
  assert.equal(r.writes.some(w=>w.body?.action==='start'),false);
  if(stop)await r.invoke({type:'WORKFLOW_STOP'});
  finish();
  assert.equal((await task).state,stop?'stopped':'running');
  assert.equal(r.writes.filter(w=>w.body?.action==='start').length,stop?0:1);
  assert.equal(r.events.some(e=>['ARM','PREPARE','COMMIT'].includes(e.event)),false);
});

test('one Manual header Start survives cold host readiness and sends one provider Start',async()=>{
  let accept,request;const saved={};
  const r=background({store:{async get(k){return {[k]:saved[k]};},async set(v){Object.assign(saved,v);}},
    connectNative(){return {onMessage:{addListener(fn){accept=fn;}},onDisconnect:{addListener(){}},postMessage(m){request=m;},disconnect(){}};}});
  await flush();const options={type:'WORKFLOW_START',mode:'manual',cycleLimit:4,limits:r.limits,requireStopped:true};
  const first=r.invoke(options),second=r.invoke(options);await flush();
  assert.equal(r.writes.some(w=>w.body?.action==='start'),false);accept(reply(request));
  assert.equal((await first).state,'running');assert.equal((await second).state,'running');
  assert.equal(r.writes.filter(w=>w.body?.action==='start').length,1);
});

const popup=()=>fixtureModule('popup.test.cjs',text=>{
  const old='        panelMessages.push(message);';assert.equal(text.split(old).length,2);
  return text.replace(old,old+"\n        if(message.type==='COMPANION_ENSURE'){if(options.startupGate)await options.startupGate.promise;return options.startupReply||{state:'ready_preserved',code:'COMPANION_READY'};}");
},'{harness,deferred}');

test('one cold header request carries saved limits and Auto requires confirmation before dispatch',async()=>{
  const {harness}=popup();
  for(const mode of ['manual','auto'])for(const cycleLimit of [3,0]){
    const f=await harness({panel:true,now:T,state:{companionStartup:{state:'starting',code:'STARTUP_BUSY'},workflowPreferences:{mode,cycleLimit,countdownCycles:3}}});
    await f.click('workflowStart');
    if(mode==='auto'){assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);assert.match(f.elements.get('workflowControlResult').textContent,/Confirm Start Auto/);await f.click('workflowStart');}
    const starts=f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
    assert.equal(starts.length,1);assert.equal(starts[0].mode,mode);assert.equal(starts[0].cycleLimit,cycleLimit);
    assert.equal(f.panelMessages.some(m=>m.type==='COMPANION_ENSURE'||m.type==='AUTO_ARM'),false);
  }
});

test('S1 startup status uses whitelisted codes without exposing unknown native data',async()=>{
  const {harness}=popup();const f=await harness({settings:true,offlineSnapshot:true,state:{companionStartup:{state:'blocked',code:'HOST_NOT_INSTALLED'}}});
  assert.match(f.elements.get('companionState').textContent,/HOST_NOT_INSTALLED/);assert.equal(f.elements.get('refreshSettings').textContent,'Retry companion startup');
  await f.setStorage({companionStartup:{state:'blocked',code:'PRIVATE_DATA_CANARY',path:'secret-path'}});f.render();await f.flush();assert.doesNotMatch(f.elements.get('companionState').textContent,/PRIVATE_DATA_CANARY|secret-path/);
});
test('reachable companion Settings exposes a launcher-only retry for a blocked native check',async()=>{
  const {harness}=popup();const f=await harness({settings:true,state:{companionStartup:{state:'blocked',code:'HOST_UNAVAILABLE'}}});
  assert.match(f.elements.get('companionState').textContent,/Companion blocked.*HOST_UNAVAILABLE/);
  assert.equal(f.elements.get('refreshSettings').textContent,'Retry companion startup');
  await f.click('refreshSettings');
  assert.deepEqual(f.panelMessages.filter(m=>m.type==='COMPANION_ENSURE').map(m=>m.retry),[true]);
  assert.match(f.elements.get('companionState').textContent,/Companion reachable/);
  assert.equal(f.elements.get('refreshSettings').textContent,'Refresh status');
  const reads=f.snapshotReads.length;await f.click('refreshSettings');assert.ok(f.snapshotReads.length>reads);
  assert.equal(f.panelMessages.filter(m=>m.type==='COMPANION_ENSURE').length,1);
  assert.equal(f.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM'].includes(m.type)),false);
  assert.equal(f.providerRequests.length,0);assert.equal(f.modelTicks(),0);
});
test('Manual first click delegates blocked launcher recovery and the saved three cycles to one worker request',async()=>{
  const {harness}=popup();
  for(const surface of [{panel:true},{settings:true},{}]){
    const f=await harness({...surface,workflowStatus:{state:'stopped',reason:'not_started',cycleLimit:5,remainingCycles:5},
      state:{companionStartup:{state:'blocked',code:'HOST_UNAVAILABLE'},workflowPreferences:{mode:'manual',cycleLimit:3,countdownCycles:3}}});
    assert.equal(f.elements.get('workflowRemaining').textContent,'3 cycles left');
    assert.equal(f.elements.get('workflowStatus').textContent,'stopped · not started');
    await f.click('workflowStart');
    assert.equal(f.elements.get('workflowStatus').textContent,'Manual running');
    assert.deepEqual(f.panelMessages.filter(m=>['COMPANION_ENSURE','WORKFLOW_START','AUTO_ARM'].includes(m.type))
      .map(m=>[m.type,m.mode,m.cycleLimit,m.limits?.roundLimit,m.requireStopped]),[['WORKFLOW_START','manual',3,3,true]]);
  }
});
for(const outcome of ['ready','blocked','stop','wrong deadline'])test('Manual first click through the worker during launcher recovery: '+outcome,async t=>{
  let finish;
  const host=fixture((m,port)=>{
    const blocked={v:1,requestId:m.requestId,state:'blocked',code:'PORT_OWNER_UNVERIFIED'};
    if(host.sent.length===1)port.onMessage.emit(blocked);
    else finish=()=>port.onMessage.emit(outcome==='blocked'?blocked:reply(m));
  });
  t.after(()=>host.client.dispose());
  const r=background({store:host.chrome.storage.session,connectNative:host.chrome.runtime.connectNative});
  r.provider.running=false;
  const session=r.provider.analysisSession;
  if(outcome!=='wrong deadline')session.deadline=new Date(Date.parse(session.anchorStart)+3*900000).toISOString();
  await flush();
  assert.equal(r.state.companionStartup.code,'PORT_OWNER_UNVERIFIED');
  const f=await popup().harness({panel:true,workflowWorker:r.invoke,state:{companionStartup:r.state.companionStartup,
    workflowPreferences:{mode:'manual',cycleLimit:3,countdownCycles:3}}});
  const starting=f.click('workflowStart');
  await flush();
  assert.equal(host.sent.length,2);
  assert.match(f.elements.get('workflowStatus').textContent,/Manual starting/);
  await f.click('workflowStart');
  if(outcome==='stop')await f.click('workflowStop');
  finish();await starting;
  const status=await r.invoke({type:'WORKFLOW_STATUS'});
  assert.equal(status.automatic.state,'disarmed');
  assert.equal(r.events.some(m=>['ARM','PREPARE','COMMIT'].includes(m.event)),false);
  assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
  assert.equal(r.writes.filter(w=>w.body.action==='start').length,['ready','wrong deadline'].includes(outcome)?1:0);
  if(outcome==='ready'){
    assert.equal(status.state,'running');
    assert.equal(status.remainingCycles,3);
    assert.equal(f.elements.get('workflowStatus').textContent,'Manual running');
  }else if(outcome==='wrong deadline'){
    assert.equal(status.state,'paused');
    assert.equal(status.diagnostic.code,'countdown_unverified');
    assert.match(f.elements.get('workflowHelp').textContent,/countdown_unverified/);
  }else{
    assert.equal(status.state,'stopped');
    assert.match(f.elements.get('workflowControlResult').textContent,outcome==='stop'?/Run stopped/:/PORT_OWNER_UNVERIFIED/);
  }
});
test('blocked Auto headers recover the launcher before a separate deliberate Start',async()=>{
  const {harness,deferred}=popup();
  for(const surface of [{panel:true},{settings:true}]){
    const startupGate=deferred(),f=await harness({...surface,startupGate,state:{companionStartup:{state:'blocked',code:'HOST_UNAVAILABLE'},workflowPreferences:{mode:'auto',cycleLimit:3,countdownCycles:3}}});
    const recovery=f.click('workflowStart');await f.flush();
    assert.match(f.elements.get('workflowControlResult').textContent,/Checking the companion launcher/);
    await f.click('workflowStart');
    assert.deepEqual(f.panelMessages.filter(m=>m.type==='COMPANION_ENSURE').map(m=>m.retry),[true]);
    assert.equal(f.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM'].includes(m.type)),false);
    startupGate.resolve();await recovery;
    assert.match(f.elements.get('workflowControlResult').textContent,/Companion launcher verified.*Press Start again/);
    assert.equal(f.providerRequests.length,0);assert.equal(f.modelTicks(),0);
    assert.equal(f.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM'].includes(m.type)),false);
    await f.click('workflowStart');
    assert.match(f.elements.get('workflowControlResult').textContent,/Confirm Start Auto/);
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);await f.click('workflowStart');
    assert.deepEqual(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').map(m=>m.mode),['auto']);
    assert.equal(f.panelMessages.filter(m=>m.type==='COMPANION_ENSURE').length,1);
  }
});
test('launcher warmup gets a read-only refresh and a failed retry reports the blocker',async()=>{
  const {harness}=popup();const warming=await harness({settings:true,offlineSnapshot:true,state:{companionStartup:{state:'starting',code:'STARTUP_BUSY'}}});
  assert.equal(warming.elements.get('refreshSettings').textContent,'Refresh status');await warming.click('refreshSettings');
  assert.equal(warming.panelMessages.some(m=>m.type==='COMPANION_ENSURE'),false);
  const f=await harness({panel:true,startupReply:{state:'blocked',code:'HOST_UNAVAILABLE'},state:{workflowPreferences:{mode:'auto'},companionStartup:{state:'unavailable',code:'HOST_DISCONNECTED'}}});
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/Companion blocked.*HOST_UNAVAILABLE/);
  assert.equal(f.panelMessages.filter(m=>m.type==='COMPANION_ENSURE').length,1);
  assert.equal(f.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM'].includes(m.type)),false);
});
test('header reports the selected mode, public activation and actual entry blocker together',async()=>{
  const {harness}=popup();
  for(const mode of ['manual','auto']){
    const f=await harness({panel:true,state:{workflowPreferences:{mode,cycleLimit:3,countdownCycles:3}},
      workflowStartPreflight:{observations:'active',status:'app_entry_blocked',reason:'execution_uncertain'}});
    await f.click('workflowStart');if(mode==='auto')await f.click('workflowStart');
    assert.match(f.elements.get('workflowControlResult').textContent,new RegExp('Public observation is enabled.*'+mode+' Start blocked.*execution_uncertain','i'));
    assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'||m.event==='PREPARE'||m.event==='COMMIT'),false);
  }
});

test('S1 actual companion bootstrap status identifies its stopped instance without a model request',async t=>{
  const {createServer,BOOTSTRAP_SOURCE_FILES,BOOTSTRAP_SOURCE_HASH}=require('../companion/server.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-startup-status-'));let modelCalls=0;
  const server=createServer({extensionId:'a'.repeat(32),logFile:path.join(dir,'records.jsonl'),credentialStore:{supported:true,load:()=> 'synthetic-startup-key'},
    fetchImpl:async()=>{modelCalls++;throw Error('unexpected synthetic model call');},publicFetchImpl:async()=>{throw Error('unexpected public call');}});
  t.after(()=>new Promise(resolve=>server.close(resolve)));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}/bootstrap/status`,response=await fetch(url),value=await response.json();assert.equal(response.status,200);
  assert.deepEqual(Object.keys(value),['version','instanceId','pid','sourceHash','buildVersion','ready','provider']);assert.equal(value.version,1);assert.equal(value.pid,process.pid);assert.equal(value.ready,true);
  assert.match(value.instanceId,/^[a-f0-9-]{36}$/);assert.equal(value.sourceHash,BOOTSTRAP_SOURCE_HASH);assert.ok(BOOTSTRAP_SOURCE_FILES.includes('extension/companion-startup.js'));
  assert.deepEqual(value.provider,{running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false});assert.equal(modelCalls,0);assert.doesNotMatch(JSON.stringify(value),/synthetic-startup-key/);
  assert.equal((await fetch(url,{headers:{Origin:'https://untrusted.example'}})).status,403);
  const sources=BOOTSTRAP_SOURCE_FILES.map(file=>file+' '+crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'..',file))).digest('hex')+'\n').join('');
  assert.equal(crypto.createHash('sha256').update(sources,'utf8').digest('hex'),BOOTSTRAP_SOURCE_HASH);
});
