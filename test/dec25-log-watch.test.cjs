'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const {createLogWatch,validLogWatchEvent}=require('../companion/repair-dispatcher.cjs');

function fixture(t){
  const root=path.resolve(__dirname,'../.test-artifacts');
  fs.mkdirSync(root,{recursive:true});
  const folder=fs.mkdtempSync(path.join(root,'log-watch-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  let time=Date.parse('2026-12-25T04:00:00Z');
  const workflow={mode:'manual',state:'stopped',reason:'execution_uncertain',remainingCycles:3,
    stopPending:false,recoveryPending:false,deadline:null,entry:{phase:'held',reason:'own_submission_unresolved'}};
  const diagnostics={pairStatus:'paired',automaticState:'disarmed',workflow};
  const receipt={status:'paired',diagnostics};
  const input={stopped:false,phase:'observing',logStatus:'recording',safety:{ratingsOnlyReady:true},
    connection:{connected:true,lastReceipt:receipt,lastReceiptStale:false},
    snapshot:{liveUsable:true,status:'fresh',spotStatus:'fresh',eventUrl:'private-fixture'}};
  const start=()=>createLogWatch({folder,now:()=>time});
  let watch=start();
  const sample=async(ms=1000)=>{
    time+=ms;
    receipt.at=new Date(time).toISOString();
    await watch.tick(input);
    return watch.status();
  };
  return {input,workflow,diagnostics,sample,folder,file:path.join(folder,'observer-alerts.json'),
    enable:(text='pmai-loopback-v1')=>fs.writeFileSync(path.join(folder,'observer-alerts.enabled'),text),
    restart(){watch.close();watch=start();},status:()=>watch.status()};
}

test('Manual refusal is debounced, persists once and requires evidence of recovery',async t=>{
  const f=fixture(t);
  await f.sample();
  assert.deepEqual((await f.sample()).active,[]);
  const before=structuredClone(f.input);
  const result=await f.sample(2000);
  assert.deepEqual(result.active,['manual_start_mismatch']);
  assert.deepEqual(f.workflow,before.connection.lastReceipt.diagnostics.workflow);
  assert.equal(result.webhookEnabled,false);
  f.restart();
  for(let i=0;i<30;i++)await f.sample();
  f.input.stopped=true;
  f.workflow.reason='user_stopped';
  await f.sample();await f.sample(5000);
  f.input.stopped=false;
  f.input.connection.lastReceiptStale=true;
  Object.assign(f.workflow,{state:'running',deadline:'2026-12-25T04:10:00.000Z'});
  await f.sample();await f.sample(5000);
  assert.deepEqual(f.status().active,['manual_start_mismatch']);
  f.input.connection.lastReceiptStale=false;
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,[]);
  assert.deepEqual(f.status().recent.map(e=>e.state),['opened','recovered']);
  assert.doesNotMatch(fs.readFileSync(f.file,'utf8')+JSON.stringify(f.status()),/private-fixture|own_submission|execution_uncertain/);
});

test('an expired countdown leaves fresh capture diagnostics usable without clearing a Manual refusal',async t=>{
  const f=fixture(t);
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,['manual_start_mismatch']);
  Object.assign(f.workflow,{state:'completed',reason:'countdown_complete',remainingCycles:0,deadline:'2026-12-25T04:00:04.000Z'});
  Object.assign(f.input.connection,{lastReceiptStale:true,receiptCountdownExpired:true});
  f.input.phase='recovery_failed';
  f.diagnostics.pairStatus='incomplete';
  f.input.snapshot.liveUsable=false;
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active.sort(),['incomplete_data','manual_start_mismatch','recovery_fault']);
  f.diagnostics.pairStatus='stale';
  await f.sample();await f.sample(3000);
  assert.ok(f.status().active.includes('stale_data'));
  f.diagnostics.pairStatus='paired';
  f.input.snapshot.liveUsable=true;
  f.input.phase='observing';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,['manual_start_mismatch']);
  assert.deepEqual(f.status().recent.filter(e=>e.state==='recovered').map(e=>e.code).sort(),
    ['incomplete_data','recovery_fault','stale_data']);
});

test('old and future receipts stay invalid even when the countdown expired',async t=>{
  const f=fixture(t);
  const connection=f.input.connection;
  Object.assign(f.workflow,{state:'completed',reason:'countdown_complete',remainingCycles:0,deadline:'2026-12-25T03:59:00.000Z'});
  Object.assign(connection,{lastReceiptStale:true,receiptCountdownExpired:true});
  const receipt=connection.lastReceipt;
  connection.lastReceipt={...receipt,at:'2026-12-25T03:59:56.000Z'};
  f.diagnostics.pairStatus='incomplete';
  f.input.phase='recovery_failed';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,['transport_fault']);
  connection.lastReceipt.at='2026-12-25T04:01:00.000Z';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,['transport_fault']);
  connection.lastReceipt=receipt;
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active.sort(),['incomplete_data','recovery_fault']);
});

test('transient, inactive and startup gaps stay quiet, persistent capture and transport faults recover',async t=>{
  const f=fixture(t);
  f.input.safety.ratingsOnlyReady=false;
  const connection=f.input.connection;
  f.input.phase='waiting';
  f.input.connection={connected:false,disconnectSequence:0};
  await f.sample();await f.sample(5000);
  f.input.connection=connection;
  f.input.phase='observing';
  f.diagnostics.pairStatus='stale';
  await f.sample();
  f.diagnostics.pairStatus='paired';
  await f.sample(3000);
  assert.deepEqual(f.status().recent,[]);
  f.diagnostics.pairStatus='incomplete';
  f.input.phase='recovery_failed';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active.sort(),['incomplete_data','recovery_fault']);
  f.input.connection={connected:false,disconnectSequence:1};
  await f.sample();await f.sample(3000);
  assert.ok(f.status().active.includes('transport_fault'));
  f.input.connection=connection;
  f.input.phase='observing';
  f.diagnostics.pairStatus='stale';
  await f.sample();await f.sample(3000);
  assert.ok(f.status().active.includes('stale_data'));
  f.diagnostics.pairStatus='paired';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,[]);
  assert.equal(f.status().recent.filter(e=>e.state==='recovered').length,4);
});

test('normal bounded restore and Stop are quiet, actual archive failure needs recording to clear',async t=>{
  const f=fixture(t);
  f.input.logStatus='restore_partial';
  f.workflow.reason='user_stopped';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,[]);
  f.workflow.reason='execution_uncertain';
  f.workflow.stopPending=true;
  f.input.logStatus='unavailable';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,['log_unavailable']);
  f.input.logStatus='restore_partial';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().active,['log_unavailable']);
  f.input.logStatus='recording';
  await f.sample();await f.sample(3000);
  assert.deepEqual(f.status().recent.map(e=>e.state),['opened','recovered']);
});

test('bounded state and malformed outbox fail closed',async t=>{
  const f=fixture(t);
  const received=await receiver(t,f,[]);
  f.input.safety.ratingsOnlyReady=false;
  for(let i=0;i<42;i++){
    f.input.logStatus=i%2?'recording':'unavailable';
    await f.sample();await f.sample(3000);
  }
  assert.equal(f.status().recent.length,32);
  const raw=JSON.parse(fs.readFileSync(f.file,'utf8'));
  raw.recent[0].event.detail='private-fixture';
  fs.writeFileSync(f.file,JSON.stringify(raw));
  f.enable();f.restart();
  await f.sample();
  assert.equal(f.status().persistence,'unavailable');
  assert.equal(f.status().webhookEnabled,false);
  assert.doesNotMatch(JSON.stringify(f.status()),/private-fixture/);
  fs.writeFileSync(f.file,'{');
  f.restart();
  assert.equal((await f.sample()).persistence,'unavailable');
  assert.equal(received.length,0);
});

async function receiver(t,f,replies){
  const received=[];
  const server=http.createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    const state=JSON.parse(fs.readFileSync(f.file,'utf8'));
    received.push({body:JSON.parse(body),headers:req.headers,method:req.method,path:req.url,
      pending:state.recent.find(r=>r.delivery==='pending')});
    res.writeHead(replies.shift()??204,{Location:'/forbidden'});
    res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  // Only translate the fixed destination port to the test's exclusive ephemeral socket.
  const request=http.request;
  t.mock.method(http,'request',(options,callback)=>{
    assert.deepEqual([options.host,options.port,options.path],['127.0.0.1',18765,'/pmai/v1/incident']);
    return request({...options,port:server.address().port},callback);
  });
  return received;
}

test('only new opt-in events POST, no redirect or credentials, stable pending id across restart',async t=>{
  const f=fixture(t),received=await receiver(t,f,[307,204]);
  f.enable('pmai-loopback-v1\n');
  await f.sample();await f.sample(3000);
  assert.equal(f.status().recent[0].delivery,'disabled');
  f.enable();
  await f.sample();
  assert.equal(f.status().webhookEnabled,true);
  assert.equal(received.length,0);
  f.input.logStatus='unavailable';
  await f.sample();
  await Promise.all([f.sample(3000),f.sample(0)]);
  assert.equal(received.length,1);
  const {body,headers,method,path:route,pending}=received[0];
  assert.equal(method,'POST');
  assert.equal(route,'/pmai/v1/incident');
  assert.equal(headers['content-type'],'application/json');
  assert.equal(headers.authorization,undefined);
  assert.equal(headers.cookie,undefined);
  assert.deepEqual(body,{version:1,id:body.id,at:'2026-12-25T04:00:09.000Z',code:'log_unavailable',state:'opened'});
  assert.equal(validLogWatchEvent(body),true);
  for(const bad of [{extra:'raw'},{code:'unknown'},{state:'off'},{at:'today'},{id:'no'}, {id:[body.id]}])
    assert.equal(validLogWatchEvent({...body,...bad}),false);
  assert.deepEqual(pending.event,body);
  assert.equal(pending.attempts,1);
  f.restart();
  await f.sample(9999);
  assert.equal(received.length,1);
  await f.sample(1);
  assert.deepEqual(received[1].body,body);
  assert.equal(f.status().recent.at(-1).delivery,'sent');
  f.restart();
  await f.sample(60000);
  assert.equal(received.length,2);
  f.input.logStatus='recording';
  await f.sample();await f.sample(3000);
  assert.equal(received[2].body.state,'recovered');
  assert.notEqual(received[2].body.id,body.id);
});

test('repeated failures exhaust three attempts, marker removal cancels a pending event',async t=>{
  const f=fixture(t),received=await receiver(t,f,[200,503,503,503]);
  f.enable();
  await f.sample();await f.sample(3000);
  f.restart();await f.sample(10000);
  f.restart();await f.sample(59999);
  assert.equal(received.length,2);
  await f.sample(1);
  f.restart();
  for(let i=0;i<10;i++)await f.sample(60000);
  assert.equal(f.status().recent[0].delivery,'failed');
  assert.equal(received.length,3);
  f.input.logStatus='unavailable';
  await f.sample();await f.sample(3000);
  assert.equal(f.status().pending,1);
  f.enable('http://127.0.0.1:1234/');
  await f.sample(10000);
  f.enable();await f.sample(60000);
  assert.equal(f.status().pending,0);
  assert.equal(received.length,4);
});

test('an interrupted third attempt cannot spend a fourth attempt on restart',async t=>{
  const f=fixture(t),received=await receiver(t,f,[503]);
  f.enable();
  await f.sample();await f.sample(3000);
  const state=JSON.parse(fs.readFileSync(f.file,'utf8'));
  assert.equal(state.recent[0].delivery,'pending');
  state.recent[0].attempts=3;
  fs.writeFileSync(f.file,JSON.stringify(state));
  f.restart();
  const result=await f.sample(60000);
  assert.equal(result.recent[0].delivery,'failed');
  assert.equal(received.length,1);
});

test('server health tick tracks a synthetic worker, GET returns status without dispatching repairs',async t=>{
  const {createServer}=require('../companion/server.cjs');
  const {WebSocket}=require('ws');
  // Register before the fixture cleanup so the cycle database is closed first.
  let socket,server;
  t.after(async()=>{socket?.terminate();if(server)await new Promise(resolve=>server.close(resolve));});
  const f=fixture(t),extensionId='a'.repeat(32);
  let time=Date.parse('2026-12-25T04:00:00Z'),calls=0;
  const offline=async()=>{calls++;throw Error('offline');};
  server=createServer({extensionId,logFile:path.join(f.folder,'records.jsonl'),now:()=>time,
    fetchImpl:offline,publicFetchImpl:offline,healthIntervalMs:25,repairControlStore:{folder:f.folder,load:()=>null}});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address='127.0.0.1:'+server.address().port;
  socket=new WebSocket('ws://'+address+'/observer',{origin:'chrome-extension://'+extensionId});
  const [bytes]=await once(socket,'message');
  const {cycleId,generation}=JSON.parse(bytes.toString());
  socket.send(JSON.stringify({type:'cycle',cycleId,generation,status:'incomplete',diagnostics:{pairStatus:'incomplete'}}));
  const get=async route=>(await fetch('http://'+address+route)).json();
  const waitFor=async predicate=>{
    for(let i=0;i<100;i++){
      if(await predicate())return;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.fail('health tick timeout');
  };
  await waitFor(async()=>!!(await get('/snapshot')).observerConnection.lastReceipt);
  await new Promise(resolve=>setTimeout(resolve,100));
  time+=3100;
  await waitFor(()=>fs.existsSync(f.file));
  const snapshot=await get('/snapshot'),safety=await get('/safety');
  assert.deepEqual(snapshot.logWatch.active,['incomplete_data']);
  assert.deepEqual(safety.logWatch,snapshot.logWatch);
  assert.equal(snapshot.logWatch.pending,0);
  assert.equal(snapshot.providerRunning,false);
  assert.equal(calls,0);
});

test('a blocked Manual start and its recovery reach the real local inbox exactly once',async t=>{
  const {listener,inbox}=require('../scripts/observer-alerts.cjs');
  const f=fixture(t),server=listener(f.folder);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const request=http.request;
  t.mock.method(http,'request',(options,callback)=>{
    assert.deepEqual([options.host,options.port,options.path],['127.0.0.1',18765,'/pmai/v1/incident']);
    return request({...options,port:server.address().port},callback);
  });
  f.enable();
  await f.sample();await f.sample(3000);
  f.restart();
  await f.sample();await f.sample(3500);
  assert.deepEqual(f.status().active,['manual_start_mismatch']);
  assert.equal(f.status().recent[0].delivery,'sent');
  assert.deepEqual(inbox(f.folder).map(row=>row.code),['manual_start_mismatch']);
  Object.assign(f.workflow,{state:'running',reason:'ratings_only',deadline:'2026-12-25T05:00:00.000Z'});
  await f.sample();await f.sample(3000);
  assert.deepEqual(inbox(f.folder).map(row=>row.state),['opened','recovered']);
  assert.equal(f.status().pending,0);
});
