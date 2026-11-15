'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const {WebSocket}=require('ws');
const {attachObserver}=require('../companion/observer-transport.cjs');
const next=socket=>new Promise((resolve,reject)=>{socket.once('message',data=>resolve(JSON.parse(data)));socket.once('error',reject);});
test('loopback coordinator drives capture cycles without model ticks and rejects stale acknowledgments',async t=>{
  const server=http.createServer();let ticks=0;
  const origin='chrome-extension://'+'a'.repeat(32);
  const transport=attachObserver(server,{origin,tickProvider:()=>{ticks++;},providerRunning:()=>false,intervalMs:20});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/observer`,{origin});
  t.after(()=>{socket.terminate();server.close();});
  const first=await next(socket);assert.equal(first.type,'collect');assert.equal(first.jevRunning,false);assert.equal(ticks,0);
  assert.equal(transport.accepts(first),true);assert.equal(transport.accepts({...first,generation:'wrong'}),false);
  socket.send(JSON.stringify({type:'cycle',generation:'wrong',cycleId:first.cycleId,status:'completed'}));
  assert.equal(transport.status().pendingCycle,first.cycleId);
  const secondPromise=next(socket);
  socket.send(JSON.stringify({...first,type:'cycle',status:'completed'}));
  const second=await secondPromise;assert.equal(second.cycleId,first.cycleId+1);assert.equal(ticks,0);
  assert.equal(transport.accepts(first),false);assert.equal(transport.accepts(second),true);
});
test('foreign origins cannot connect to observer transport',async t=>{
  const server=http.createServer();attachObserver(server,{origin:'chrome-extension://'+'b'.repeat(32),tickProvider:()=>{},providerRunning:()=>false});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
  const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/observer`,{origin:'https://example.com'});
  const error=await new Promise(resolve=>socket.once('error',resolve));assert.match(error.message,/403/);
});
