'use strict';
const {randomUUID} = require('node:crypto');
const {WebSocketServer, WebSocket} = require('ws');

function attachObserver(server, {origin, providerRunning, now=Date.now, intervalMs=1000}) {
  const sockets = new WebSocketServer({noServer:true, maxPayload:1024, perMessageDeflate:false});
  let client=null, generation=null, cycleId=0, pending=null, timer=null, lastReceipt=null;
  function sendCycle() {
    if (!client || client.readyState!==WebSocket.OPEN) return;
    if (pending) {
      if (now()-pending.at>=5000) client.terminate();
      return;
    }
    pending={id:++cycleId,at:now()};
    client.send(JSON.stringify({type:'collect',generation,cycleId,at:new Date(now()).toISOString(),jevRunning:providerRunning()}));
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
    client=connection; generation=randomUUID(); cycleId=0; pending=null;
    if (timer) clearInterval(timer);
    timer=setInterval(sendCycle,intervalMs); timer.unref?.();
    connection.on('message', bytes => {
      if (connection!==client) return;
      try {
        const value=JSON.parse(bytes.toString());
        if (value.type!=='cycle'||value.generation!==generation||value.cycleId!==pending?.id
          ||typeof value.status!=='string'||! /^[a-z_]{1,40}$/.test(value.status)) return;
        lastReceipt={at:new Date(now()).toISOString(),cycleId:value.cycleId,status:value.status}; pending=null;
      } catch {connection.close(1008,'Invalid observer message');}
    });
    connection.on('error',()=>{});
    connection.on('close',()=>{
      if (connection!==client) return;
      client=null;pending=null;generation=null;
      clearInterval(timer);timer=null;
    });
    sendCycle();
  });
  server.on('close',()=>{clearInterval(timer);client?.terminate();sockets.close();});
  return {
    status:()=>({connected:client?.readyState===WebSocket.OPEN,generation,lastReceipt,pendingCycle:pending?.id||null,latestCycle:cycleId}),
    accepts:acquisition=>client?.readyState===WebSocket.OPEN && acquisition?.generation===generation
      && Number.isSafeInteger(acquisition.cycleId) && acquisition.cycleId>0 && acquisition.cycleId===cycleId,
  };
}
module.exports={attachObserver};
