'use strict';
const {randomUUID} = require('node:crypto');
const {WebSocketServer, WebSocket} = require('ws');

function captureDiagnostics(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null;
  const results=['missing','pending','wrong_tab','discarded','frozen','document_changed','captured','incomplete',
    'coalesced','inactive','context_invalidated','unavailable','timeout'];
  const sources=['fresh','stale','missing','unknown'],pairs=['paired','incomplete','stale','skewed','unavailable'];
  const bounded=(key,max)=>Number.isInteger(value[key])&&value[key]>=0&&value[key]<=max?value[key]:null;
  return {...Object.fromEntries(Object.entries({eventResult:results,spotResult:results,eventSource:sources,spotSource:sources,pairStatus:pairs})
    .map(([key,allowed])=>[key,allowed.includes(value[key])?value[key]:key.endsWith('Source')?'unknown':'unavailable'])),
    ...Object.fromEntries(['networkMs','refreshMs','eventCaptureMs','spotCaptureMs'].map(key=>[key,bounded(key,60000)])),
    ...Object.fromEntries(['eventAttempts','spotAttempts'].map(key=>[key,bounded(key,3)])),
    ...Object.fromEntries(['retryRole','rereadRole'].map(key=>[key,['none','event','spot'].includes(value[key])?value[key]:null])),
    automaticState:['disarmed','armed','submitting','paused','completed'].includes(value.automaticState)?value.automaticState:null};
}

function attachObserver(server, {origin, providerRunning, getSafety=()=>null, now=Date.now, intervalMs=1000}) {
  const sockets = new WebSocketServer({noServer:true, maxPayload:1024, perMessageDeflate:false});
  let client=null, generation=null, cycleId=0, pending=null, timer=null, lastReceipt=null;
  const issued=new Map();
  function sendCycle() {
    if (!client || client.readyState!==WebSocket.OPEN) return;
    if (pending) {
      if (now()-pending.at>=5000) client.terminate();
      return;
    }
    pending={id:++cycleId,at:now()};
    issued.set(cycleId,pending.at);
    for(const [id,at]of issued)if(issued.size>64||pending.at-at>=30000)issued.delete(id);
    const safety=getSafety();
    client.send(JSON.stringify({type:'collect',generation,cycleId,at:new Date(pending.at).toISOString(),jevRunning:providerRunning(),safety}));
  }
  server.on('upgrade', (request, socket, head) => {
    if (request.url!=='/observer' || request.headers.origin!==origin
      || request.headers.host!==`127.0.0.1:${server.address()?.port}`
      || !['127.0.0.1','::ffff:127.0.0.1','::1'].includes(request.socket.remoteAddress)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    sockets.handleUpgrade(request,socket,head,connection=>sockets.emit('connection',connection));
  });
  sockets.on('connection', connection => {
    client?.terminate();
    client=connection; generation=randomUUID(); cycleId=0; pending=null;lastReceipt=null;issued.clear();
    if (timer) clearInterval(timer);
    timer=setInterval(sendCycle,intervalMs); timer.unref?.();
    connection.on('message', bytes => {
      if (connection!==client) return;
      try {
        const value=JSON.parse(bytes.toString());
        if (value.type!=='cycle'||value.generation!==generation||value.cycleId!==pending?.id
          ||typeof value.status!=='string'||! /^[a-z_]{1,40}$/.test(value.status)) return;
        const diagnostics=captureDiagnostics(value.diagnostics);
        lastReceipt={at:new Date(now()).toISOString(),cycleId:value.cycleId,status:value.status,...(diagnostics?{diagnostics}:{})}; pending=null;
      } catch {connection.close(1008,'Invalid observer message');}
    });
    connection.on('error',()=>{});
    connection.on('close',()=>{
      if (connection!==client) return;
      client=null;pending=null;generation=null;issued.clear();
      clearInterval(timer);timer=null;
    });
    sendCycle();
  });
  server.on('close',()=>{clearInterval(timer);client?.terminate();sockets.close();});
  return {
    status:()=>({connected:client?.readyState===WebSocket.OPEN,generation,lastReceipt,pendingCycle:pending?.id||null,latestCycle:cycleId}),
    accepts:acquisition=>client?.readyState===WebSocket.OPEN && acquisition?.generation===generation
      && Number.isSafeInteger(acquisition.cycleId) && acquisition.cycleId>0 && acquisition.cycleId===cycleId,
    acceptsRecord:acquisition=>{
      if(client?.readyState!==WebSocket.OPEN||acquisition?.generation!==generation
        ||!Number.isSafeInteger(acquisition?.cycleId)||!issued.has(acquisition.cycleId))return false;
      const at=now(),started=issued.get(acquisition.cycleId),captured=Date.parse(acquisition.capturedAt);
      const reads=[acquisition.eventReadAt,acquisition.spotReadAt].map(Date.parse);
      return at>=started&&at-started<30000&&Number.isFinite(captured)&&captured>=started&&captured<=at
        &&reads.every(time=>Number.isFinite(time)&&time>=started&&time<=captured&&at-time<30000);
    },
  };
}
module.exports={attachObserver};
