'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const {WebSocket}=require('ws');
const {attachObserver}=require('../companion/observer-transport.cjs');
const next=socket=>new Promise((resolve,reject)=>{socket.once('message',data=>resolve(JSON.parse(data)));socket.once('error',reject);});

test('workflow receipts preserve bounded Auto failure codes and redact unexpected reasons',()=>{
  const {workflowHealth}=require('../companion/observer-transport.cjs');
  for(const reason of ['jev_or_safety_paused','current_market_unverified','observation_session_changed',
    'observer_tab_changed','observer_disconnected','settings_or_session_changed']){
    const clean=workflowHealth({mode:'auto',state:'paused',reason});
    assert.equal(clean.reason,reason);
  }
  assert.equal(workflowHealth({mode:'auto',state:'paused',reason:'jev_or_safety_paused PRIVATE_CANARY'}).reason,'blocked');
});

test('workflow receipts preserve the Auto loss stop reason without loss amounts',()=>{
  const {workflowHealth}=require('../companion/observer-transport.cjs');
  const stopped={mode:'auto',state:'stopped',reason:'loss_limit_reached',lossCents:73};
  const result=workflowHealth(stopped);
  assert.equal(result.reason,'loss_limit_reached');
  assert.equal(Object.hasOwn(result,'lossCents'),false);
  assert.equal(workflowHealth({...stopped,mode:'manual'}).reason,'blocked');
  assert.equal(workflowHealth({...stopped,reason:'loss_limit_reached PRIVATE_CANARY'}).reason,'blocked');
});

test('only stopped Manual preflight exposes approved app-entry refusal codes',()=>{
  const {workflowHealth}=require('../companion/observer-transport.cjs');
  const stopped={mode:'manual',state:'stopped',stopPending:false,recoveryPending:false,deadline:null};
  for(const reason of ['declared_pool_required','own_ledger_unavailable','own_fees_unknown','own_contract_conflict',
    'own_opposite_positions','declared_cap_exceeded','run_cap_exceeded']){
    assert.equal(workflowHealth({...stopped,reason}).reason,reason);
    for(const changed of [{mode:'auto'},{state:'running'},{stopPending:true},{recoveryPending:true},{reason:reason+' PRIVATE_CANARY'}])
      assert.equal(workflowHealth({...stopped,reason,...changed}).reason,'blocked');
  }
});
test('workflow diagnostics public receipt retains only typed enums and original elapsed values',()=>{
  const {workflowHealth}=require('../companion/observer-transport.cjs');
  const diagnostic={operation:'start',sequence:7,stage:'native_pause',code:'owned_event_tab_unavailable',elapsedMs:31,
    providerStop:'off',nativePause:'owned_event_tab_unavailable',pauseElapsedMs:20,clock:'valid'};
  const health={state:'paused',mode:'manual',reason:'stop_unconfirmed',recoveryPending:false,stopPending:true,cycleLimit:5,remainingCycles:5,deadline:null};
  const clean=workflowHealth({...health,diagnostic:{...diagnostic,orderId:'PRIVATE_CANARY',snapshot:'PRIVATE_CANARY'}});
  assert.deepEqual(clean,{...health,diagnostic});assert.doesNotMatch(JSON.stringify(clean),/PRIVATE_CANARY/);
  const pauseRoute={stage:'delivery',failure:'rejected',cancel:'unverified'};
  const routeHealth=route=>workflowHealth({...health,diagnostic:{...diagnostic,pauseRoute:route}}).diagnostic;
  assert.deepEqual(routeHealth({...pauseRoute,raw:'PRIVATE_CANARY'}),{...diagnostic,pauseRoute});
  for(const key of Object.keys(pauseRoute))assert.deepEqual(routeHealth({...pauseRoute,[key]:'PRIVATE_CANARY'}),diagnostic);
  for(const change of [{code:'PRIVATE_CANARY'},{stage:'PRIVATE_CANARY'},{nativePause:'PRIVATE_CANARY'},{providerStop:'PRIVATE_CANARY'},
    {operation:'auto'},{sequence:0},{sequence:'1'},{elapsedMs:-1},{elapsedMs:60001},{pauseElapsedMs:NaN},{clock:'PRIVATE_CANARY'}]){
    assert.deepEqual(workflowHealth({...health,diagnostic:{...diagnostic,...change}}),health);
  }
  for(const invalid of [[],null,'PRIVATE_CANARY'])assert.deepEqual(workflowHealth({...health,diagnostic:invalid}),health);
  const stopped={...diagnostic,operation:'stop',stage:'stop_confirmation',code:null};
  for(const transitionReason of ['provider_purpose_changed','observer_replaced','countdown_anchor_changed',
    'private_state_unverified','context_read_stale','automatic_context_unavailable','private_read_unavailable','order_pending'])
    assert.deepEqual(workflowHealth({...health,diagnostic:{...stopped,transitionReason}}).diagnostic,{...stopped,transitionReason});
  assert.deepEqual(workflowHealth({...health,diagnostic:{...stopped,transitionReason:'PRIVATE_CANARY'}}).diagnostic,stopped);
  const entryRefusal='promotion_scope_persistence';
  assert.deepEqual(workflowHealth({...health,diagnostic:{...stopped,entryRefusal}}).diagnostic,{...stopped,entryRefusal});
  assert.deepEqual(workflowHealth({...health,diagnostic:{...stopped,entryRefusal:'PRIVATE_CANARY'}}).diagnostic,stopped);
  const f=offlineTransport(),socket=f.connect(),cycle=socket.messages[0];
  socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'received',diagnostics:{workflow:{...health,diagnostic}}})));
  assert.deepEqual(JSON.parse(JSON.stringify(f.transport.status().lastReceipt.diagnostics.workflow)),{...health,diagnostic});
});

test('entry diagnostics keep distinct rollover markers and strip order material from observer receipts',()=>{
  const {workflowHealth}=require('../companion/observer-transport.cjs');
  const entry={phase:'held',reason:'prior_order_proof_refused',threshold:9,YES:'eligible',NO:'below_threshold',lastSubmission:'pending_receipt',lastReceipt:'filled_receipt'};
  assert.deepEqual(workflowHealth({entry:{lastSubmission:'execution_uncertain',lastReceipt:'PRIVATE_CANARY'}}).entry,{lastSubmission:'execution_uncertain'});
  assert.equal(workflowHealth({entry:{lastReceipt:'filled_receipt'}}).entry,undefined);
  const rollover={windowGap:false,marketBoundary:true,providerWait:false};
  const raw={state:'paused',mode:'auto',entry:{...entry,orderId:'PRIVATE_CANARY'},rollover:{...rollover,market:'PRIVATE_CANARY'}};
  const health=workflowHealth(raw);
  assert.deepEqual(health.entry,entry);assert.deepEqual(health.rollover,rollover);
  assert.doesNotMatch(JSON.stringify(health),/PRIVATE_CANARY/);
  assert.deepEqual(workflowHealth({entry:{phase:'held',reason:'promotion_scope_history'}}).entry,{phase:'held',reason:'promotion_scope_history'});
  assert.deepEqual(workflowHealth({entry:{phase:'held',reason:'PRIVATE_CANARY'}}).entry,{phase:'held',reason:'other_gate'});
  assert.equal(workflowHealth({entry:{threshold:11,YES:'eligible',NO:'eligible',lastSubmission:'PRIVATE_CANARY'}}).entry,undefined);
  assert.equal(workflowHealth({rollover:{...rollover,windowGap:'false'}}).rollover,undefined);
});

function offlineTransport({safetyDelayMs=0}={}){
  const vm=require('node:vm'),fs=require('node:fs'),{EventEmitter}=require('node:events');
  let now=Date.parse('2026-11-14T23:34:00Z'),sockets,advanceCycle;
  class SocketServer extends EventEmitter{constructor(){super();sockets=this;}close(){}}
  const context={module:{exports:{}},require:id=>id==='ws'?{WebSocketServer:SocketServer,WebSocket:{OPEN:1}}:require(id),
    setInterval(fn){advanceCycle=fn;return {unref(){}};},clearInterval(){}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../companion/observer-transport.cjs'),'utf8'),context);
  const server=new EventEmitter();server.address=()=>({port:12345});
  const transport=context.module.exports.attachObserver(server,{origin:'chrome-extension://synthetic',providerRunning:()=>false,now:()=>now,
    getSafety:()=>{now+=safetyDelayMs;return {state:'stopped'};}});
  function connect(instanceId=null){const socket=new EventEmitter();socket.readyState=1;socket.messages=[];
    socket.close=code=>{socket.readyState=2;socket.closeCode=code;};
    socket.send=value=>socket.messages.push(JSON.parse(value));socket.terminate=()=>{socket.readyState=3;socket.emit('close');};
    sockets.emit('connection',socket,instanceId);return socket;}
  const capture=cycle=>({generation:cycle.generation,cycleId:cycle.cycleId,capturedAt:cycle.at,eventReadAt:cycle.at,spotReadAt:cycle.at});
  return {transport,connect,capture,advance(ms){now+=ms;},poll:()=>advanceCycle(),issueNext(socket){const cycle=socket.messages.at(-1);
    socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'received'})));advanceCycle();return socket.messages.at(-1);}};
}

test('ACK timeout records a public reason and reconnect retains only the same RAM worker identity',()=>{
  const f=offlineTransport(),instanceId='11111111-1111-4111-8111-111111111111',first=f.connect(instanceId),old=first.messages[0];
  assert.equal(f.transport.status().instanceId,instanceId);f.advance(5000);f.poll();
  assert.equal(f.transport.status().connected,false);assert.equal(f.transport.status().lastDisconnectReason,'capture_ack_timeout');
  assert.equal(f.transport.status().instanceId,instanceId);assert.equal(f.transport.status().generation,null);
  const second=f.connect(instanceId),current=second.messages[0];assert.notEqual(current.generation,old.generation);
  assert.equal(f.transport.status().instanceId,instanceId);assert.equal(f.transport.acceptsRecord(f.capture(old)),false);
  assert.equal(f.transport.acceptsRecord(f.capture(current)),true);
});

test('safety reconciliation before dispatch does not consume the capture ACK budget',()=>{
  const f=offlineTransport({safetyDelayMs:4800}),socket=f.connect('worker'),first=socket.messages[0];
  assert.equal(first.jevRunning,false);
  assert.equal(first.safety.state,'stopped');
  f.advance(300);
  const second=f.issueNext(socket);
  const status=f.transport.status();
  assert.equal(status.connected,true,'an ACK received 300 ms after dispatch must keep the socket open');
  assert.equal(status.lastReceipt.cycleId,1);
  assert.equal(status.lastReceipt.status,'received');
  assert.equal(second.cycleId,2);
  assert.equal(second.generation,first.generation);
  f.advance(5000);f.poll();
  assert.equal(f.transport.status().connected,false);
  assert.equal(f.transport.status().lastDisconnectReason,'capture_ack_timeout');
  assert.equal(f.transport.status().lastReceiptStale,true);
});

test('a disconnected receipt remains historical when its original countdown reaches zero',()=>{
  const f=offlineTransport(),socket=f.connect('worker'),cycle=socket.messages[0];
  const workflow={mode:'manual',state:'paused',reason:'pending_next_cycle',remainingCycles:2,cycleLimit:2,
    deadline:'2026-11-15T00:00:00.000Z',recoveryPending:true,stopPending:false};
  socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'received',diagnostics:{workflow}})));
  const original=JSON.parse(JSON.stringify(f.transport.status().lastReceipt));
  assert.equal(f.transport.status().lastReceiptStale,false);
  assert.equal(f.transport.status().receiptCountdownExpired,false);
  f.poll();f.advance(5000);f.poll();
  assert.equal(f.transport.status().lastReceiptStale,true);
  assert.equal(f.transport.status().receiptCountdownExpired,false);
  f.advance(26*60000-5000);
  assert.equal(f.transport.status().receiptCountdownExpired,true);
  assert.deepEqual(JSON.parse(JSON.stringify(f.transport.status().lastReceipt)),original);
  f.connect('worker');
  assert.equal(f.transport.status().lastReceiptStale,null);
  assert.equal(f.transport.status().receiptCountdownExpired,null);
});

test('a late ACK arriving before the timeout poll cannot publish a workflow receipt',()=>{
  const f=offlineTransport(),socket=f.connect('worker'),cycle=socket.messages[0];
  f.advance(5000);
  socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'received'})));
  assert.equal(f.transport.status().lastDisconnectReason,'capture_ack_timeout');
  assert.equal(f.transport.status().connected,false);
  assert.equal(f.transport.status().lastReceipt,null);
});

test('an ACK timeout invalidates the old generation before the asynchronous socket close',()=>{
  const f=offlineTransport(),socket=f.connect('worker'),cycle=socket.messages[0];
  socket.terminate=()=>{socket.readyState=2;};
  f.advance(5000);f.poll();
  const pendingClose=f.transport.status();
  assert.equal(pendingClose.connected,false);
  assert.equal(pendingClose.generation,null);
  assert.equal(pendingClose.lastDisconnectReason,'capture_ack_timeout');
  assert.equal(f.transport.acceptsRecord(f.capture(cycle)),false);
  socket.emit('close');
  assert.equal(f.transport.status().disconnectSequence,1);
});

test('a temporary worker replacement cannot hide behind the old worker reconnecting',()=>{
  const f=offlineTransport();
  f.connect('original').terminate();
  f.connect('other').terminate();
  f.connect('original');
  assert.equal(f.transport.status().instanceId,'original');
  assert.equal(f.transport.status().hardDisconnectSequence,2);
});

test('a hard protocol fault survives same-worker supersession and another soft disconnect before safety polling',()=>{
  const f=offlineTransport(),worker='11111111-1111-4111-8111-111111111111',first=f.connect(worker);
  first.emit('message',Buffer.from('invalid JSON'));
  assert.equal(first.readyState,2);assert.equal(first.closeCode,1008);
  assert.equal(f.transport.status().hardDisconnectSequence,1);
  const second=f.connect(worker);assert.equal(f.transport.status().hardDisconnectSequence,1);
  second.terminate();assert.equal(f.transport.status().lastDisconnectReason,'socket_closed');
  f.connect(worker);assert.equal(f.transport.status().hardDisconnectSequence,1);
});

test('upgrade validates a RAM worker protocol tag before the first capture and rejects malformed tags',async t=>{
  const server=http.createServer(),origin='chrome-extension://'+'c'.repeat(32),instanceId='22222222-2222-4222-8222-222222222222';
  const transport=attachObserver(server,{origin,providerRunning:()=>false});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
  const url=`ws://127.0.0.1:${server.address().port}/observer`;
  const socket=new WebSocket(url,['pmai-observer-v1','instance-'+instanceId],{origin});
  t.after(()=>socket.terminate());await next(socket);assert.equal(transport.status().instanceId,instanceId);
  for(const protocols of [['pmai-observer-v1'],['pmai-observer-v1','instance-PRIVATE_CANARY'],['pmai-observer-v1','instance-'+instanceId,'extra']]){
    const rejected=new WebSocket(url,protocols,{origin});
    const error=await new Promise(resolve=>rejected.once('error',resolve));assert.match(error.message,/403/);
  }
  assert.doesNotMatch(JSON.stringify(transport.status()),/PRIVATE_CANARY/);
});

test('issued records remain accepted after a later cycle while provider acceptance stays exact-current',()=>{
  const f=offlineTransport(),socket=f.connect(),first=socket.messages[0],capture=f.capture(first);
  assert.equal(f.transport.acceptsRecord(capture),true);f.advance(1000);const second=f.issueNext(socket);
  assert.equal(f.transport.acceptsRecord(capture),true);assert.equal(f.transport.accepts(capture),false);
  assert.equal(f.transport.accepts(f.capture(second)),true);
});

test('record acceptance rejects unissued, expired, reconnected and temporally inconsistent captures',()=>{
  const f=offlineTransport(),socket=f.connect(),first=socket.messages[0],capture=f.capture(first);
  for(const invalid of [
    {...capture,cycleId:0},{...capture,cycleId:2},{...capture,generation:'unknown'},
    {...capture,eventReadAt:new Date(Date.parse(first.at)-1).toISOString()},
    {...capture,spotReadAt:new Date(Date.parse(first.at)+1).toISOString()},
    {...capture,capturedAt:new Date(Date.parse(first.at)+1).toISOString()},
    {...capture,capturedAt:'invalid'},
  ])assert.equal(f.transport.acceptsRecord(invalid),false);
  f.advance(29999);assert.equal(f.transport.acceptsRecord(capture),true);
  f.advance(1);assert.equal(f.transport.acceptsRecord(capture),false);
  const replacement=f.connect();assert.equal(f.transport.acceptsRecord(capture),false);
  assert.equal(f.transport.acceptsRecord(f.capture(replacement.messages[0])),true);
  replacement.terminate();assert.equal(f.transport.acceptsRecord(f.capture(replacement.messages[0])),false);
});

test('issued record registry retains at most sixty-four cycles',()=>{
  const f=offlineTransport(),socket=f.connect(),first=f.capture(socket.messages[0]);
  for(let cycle=1;cycle<64;cycle++){f.advance(1);f.issueNext(socket);}
  assert.equal(f.transport.acceptsRecord(first),true);
  f.advance(1);f.issueNext(socket);assert.equal(f.transport.acceptsRecord(first),false);
  assert.equal(f.transport.acceptsRecord(f.capture(socket.messages[1])),true);
});

test('capture diagnostics are public enums bound to the acknowledged cycle and reset on reconnect',()=>{
  const f=offlineTransport(),socket=f.connect(),first=socket.messages[0];
  const send=(cycle,diagnostics)=>socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'incomplete',diagnostics})));
  const diagnostic={eventResult:'captured',spotResult:'timeout',eventSource:'missing',spotSource:'unknown',pairStatus:'incomplete',private:'PRIVATE_FIXTURE'};
  send({...first,cycleId:first.cycleId+1},diagnostic);
  assert.equal(f.transport.status().lastReceipt,null);
  send(first,diagnostic);
  const receipt=JSON.parse(JSON.stringify(f.transport.status().lastReceipt));
  assert.deepEqual(receipt.diagnostics,{eventResult:'captured',spotResult:'timeout',eventSource:'missing',spotSource:'unknown',pairStatus:'incomplete',automaticState:null,
    networkMs:null,refreshMs:null,eventCaptureMs:null,spotCaptureMs:null,eventAttempts:null,spotAttempts:null,retryRole:null,rereadRole:null,workflow:null});
  assert.equal(receipt.cycleId,first.cycleId);
  assert.equal(JSON.stringify(receipt).includes('PRIVATE'),false);
  f.connect();assert.equal(f.transport.status().lastReceipt,null);
});

test('automatic state telemetry is explicit and unknown never becomes disarmed',()=>{
  for(const value of ['disarmed','armed','submitting','paused','completed',undefined,null,'PRIVATE_FIXTURE',{state:'disarmed'}]){
    const f=offlineTransport(),socket=f.connect(),first=socket.messages[0];
    socket.emit('message',Buffer.from(JSON.stringify({...first,type:'cycle',status:'received',diagnostics:{automaticState:value,orders:'PRIVATE_FIXTURE'}})));
    const expected=['disarmed','armed','submitting','paused','completed'].includes(value)?value:null;
    assert.equal(f.transport.status().lastReceipt.diagnostics.automaticState,expected);
    assert.equal(JSON.stringify(f.transport.status()).includes('PRIVATE_FIXTURE'),false);
  }
});
test('capture timing diagnostics accept bounded numbers and roles without private payloads',()=>{
  for(const input of [0,1,60000,-1,60001,1.5,'PRIVATE_FIXTURE',null,undefined]){
    const f=offlineTransport(),socket=f.connect(),cycle=socket.messages[0];
    const diagnostics={networkMs:input,refreshMs:input,eventCaptureMs:input,spotCaptureMs:input,
      eventAttempts:input,spotAttempts:input,retryRole:'spot',rereadRole:'event',details:'PRIVATE_FIXTURE'};
    socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'received',diagnostics})));
    const saved=f.transport.status().lastReceipt.diagnostics;
    for(const key of ['networkMs','refreshMs','eventCaptureMs','spotCaptureMs'])
      assert.equal(saved[key],Number.isInteger(input)&&input>=0&&input<=60000?input:null);
    for(const key of ['eventAttempts','spotAttempts'])assert.equal(saved[key],Number.isInteger(input)&&input>=0&&input<=3?input:null);
    assert.equal(saved.retryRole,'spot');assert.equal(saved.rereadRole,'event');assert.equal(JSON.stringify(saved).includes('PRIVATE'),false);
  }
  for(const role of ['none','event','spot','PRIVATE_FIXTURE',null,undefined]){
    const f=offlineTransport(),socket=f.connect(),cycle=socket.messages[0];
    socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'received',diagnostics:{retryRole:role,rereadRole:role}})));
    const d=f.transport.status().lastReceipt.diagnostics,expected=['none','event','spot'].includes(role)?role:null;
    assert.equal(d.retryRole,expected);assert.equal(d.rereadRole,expected);
  }
});

test('loopback coordinator drives capture cycles without model ticks and rejects stale acknowledgments',async t=>{
  const server=http.createServer();let ticks=0;
  const origin='chrome-extension://'+'a'.repeat(32);
  let safety={state:'healthy',ready:true,reasons:[]};
  const transport=attachObserver(server,{origin,tickProvider:()=>{ticks++;},providerRunning:()=>false,getSafety:()=>safety,intervalMs:20});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/observer`,{origin});
  t.after(()=>{socket.terminate();server.close();});
  const first=await next(socket);assert.equal(first.type,'collect');assert.equal(first.jevRunning,false);assert.equal(ticks,0);
  assert.deepEqual(first.safety,safety);
  assert.equal(transport.accepts(first),true);assert.equal(transport.accepts({...first,generation:'wrong'}),false);
  socket.send(JSON.stringify({type:'cycle',generation:'wrong',cycleId:first.cycleId,status:'completed'}));
  assert.equal(transport.status().pendingCycle,first.cycleId);
  const secondPromise=next(socket);
  safety={state:'paused',ready:false,reasons:['quotes_stale']};
  socket.send(JSON.stringify({...first,type:'cycle',status:'completed'}));
  const second=await secondPromise;assert.equal(second.cycleId,first.cycleId+1);assert.equal(ticks,0);
  assert.deepEqual(second.safety,safety);
  assert.equal(transport.accepts(first),false);assert.equal(transport.accepts(second),true);
});
test('foreign origins cannot connect to observer transport',async t=>{
  const server=http.createServer();attachObserver(server,{origin:'chrome-extension://'+'b'.repeat(32),tickProvider:()=>{},providerRunning:()=>false});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
  const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/observer`,{origin:'https://example.com'});
  const error=await new Promise(resolve=>socket.once('error',resolve));assert.match(error.message,/403/);
});

test('workflow heartbeat health is strictly public and cannot turn missing or malformed fields into success',()=>{
  const f=offlineTransport(),socket=f.connect(),cycle=socket.messages[0];
  const health={state:'paused',mode:'manual',reason:'stop_unconfirmed',recoveryPending:false,stopPending:true,
    cycleLimit:5,remainingCycles:4,deadline:'2026-11-22T22:45:00.000Z',positions:'PRIVATE_CANARY',orders:'PRIVATE_CANARY',spentCents:99};
  socket.emit('message',Buffer.from(JSON.stringify({...cycle,type:'cycle',status:'received',diagnostics:{workflow:health}})));
  const result=f.transport.status().lastReceipt.diagnostics.workflow;
  assert.deepEqual(JSON.parse(JSON.stringify(result)),{state:'paused',mode:'manual',reason:'stop_unconfirmed',recoveryPending:false,
    stopPending:true,cycleLimit:5,remainingCycles:4,deadline:'2026-11-22T22:45:00.000Z'});
  assert.equal(JSON.stringify(result).includes('PRIVATE'),false);assert.equal(Object.hasOwn(result,'spentCents'),false);
  const {workflowHealth}=require('../companion/observer-transport.cjs');
  assert.equal(workflowHealth(undefined),null);
  const unknown=workflowHealth({state:'PRIVATE_CANARY',mode:'PRIVATE_CANARY',reason:'PRIVATE_CANARY',cycleLimit:21,
    remainingCycles:-1,recoveryPending:'yes',stopPending:'no',deadline:'PRIVATE_CANARY'});
  assert.deepEqual(unknown,{state:null,mode:null,reason:'blocked',recoveryPending:null,stopPending:null,cycleLimit:null,remainingCycles:null,deadline:null});
});
