'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const Acquisition = require('../extension/acquisition.js');
const Records = require('../extension/public-records.js');
const {createPublicBtcReader,PAIR_ID} = require('../companion/public-btc.cjs');

const start = Date.parse('2026-12-30T12:00:00.000Z');
const iso = time => new Date(time).toISOString();

function observationAt(time) {
  const at = iso(time);
  const health = {lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
  const spot = {price:'$63,800.00',observedAt:at,...health};
  const observation = {observedAt:at,sourceHealth:health,spotContext:spot,threshold:'$63,800.00',terms:{},conflicts:[],
    window:{start:iso(start),end:iso(start+900000)},selectedSide:'YES',
    pairs:[{side:'YES',bid:.45,ask:.46,observedAt:at},{side:'NO',bid:.54,ask:.55,observedAt:at}]};
  return {spot,observation};
}

function capture(seconds, eventTime, spotTime, now, spotChange = {}) {
  const request = {generation:'synthetic-observer',cycleId:7,intervalSeconds:seconds};
  const event = {kind:'event',generation:request.generation,cycleId:7,documentId:'event-doc',status:'captured',readAt:iso(eventTime),
    observation:observationAt(eventTime).observation};
  const spot = {kind:'spot',generation:request.generation,cycleId:7,documentId:'spot-doc',status:'captured',readAt:iso(spotTime),
    spot:observationAt(spotTime).spot,...spotChange};
  return Acquisition.pair(event,spot,request,now);
}

for (const [seconds,limit] of [[1,5000],[2,10000],[3,15000],[5,15000],[15,15000]]) {
  test(`${seconds}s observations retain the coherent pair through exactly ${limit}ms`, () => {
    const read = start+100;
    const result = capture(seconds,read,read,read);
    assert.equal(result.status,'paired');
    const snapshot = time => Records.snapshot(result.observation,result.spot,false,'unknown',time,limit);
    assert.equal(snapshot(read+limit-1).liveUsable,true);
    assert.equal(snapshot(read+limit).liveUsable,true);
    assert.equal(snapshot(read+limit+1).liveUsable,false);
    assert.equal(snapshot(read-1).liveUsable,false);
    assert.equal(snapshot(read+limit).observedAt,iso(read));
  });

  test(`${seconds}s captures permit the original timestamp skew through exactly ${limit}ms`, () => {
    const read = start+100;
    assert.equal(capture(seconds,read,read+limit-1,read+limit-1).status,'paired');
    assert.equal(capture(seconds,read,read+limit,read+limit).status,'paired');
    assert.notEqual(capture(seconds,read,read+limit+1,read+limit+1).status,'paired');
    assert.notEqual(capture(seconds,read,read+1,read).status,'paired');
    assert.equal(capture(seconds,read,read+1,read+1,{cycleId:6}).status,'incomplete');
    assert.equal(capture(seconds,read,read+1,read+1,{generation:'older-connection'}).status,'incomplete');
  });
}

test('unverified cadence cannot widen the admissible pairing window', () => {
  const read = start+100;
  for(const invalid of [null,0,16,60,1.5,NaN,Infinity,'3','']){
    assert.notEqual(capture(invalid,read,read+3000,read+3000).status,'paired');
  }
});

test('the current limit reevaluates the original source age and the exact market window', () => {
  const read = start+100;
  const result = capture(3,read,read,read);
  const later = read+6000;
  const spot = {...result.spot,observedAt:iso(later),lastReadAt:iso(later)};
  const observation = {...result.observation,observedAt:iso(later),spotContext:spot,
    sourceHealth:{...result.observation.sourceHealth,lastReadAt:iso(later)},
    acquisition:{...result.observation.acquisition,capturedAt:iso(later),eventReadAt:iso(later),spotReadAt:iso(later)}};
  const snapshot = (time,limit,stopped=false) => Records.snapshot(observation,spot,stopped,'unknown',time,limit);
  assert.equal(snapshot(later,15000).liveUsable,true);
  assert.equal(snapshot(later,5000).liveUsable,false);
  assert.equal(snapshot(later,null).liveUsable,false);
  assert.equal(snapshot(later,15000,true).liveUsable,false);
  assert.equal(snapshot(read+15001,15000).liveUsable,false);
  const cutoff = start+900000;
  const closing = capture(3,cutoff-100,cutoff-100,cutoff-100);
  assert.equal(Records.snapshot(closing.observation,closing.spot,false,'unknown',cutoff,15000).liveUsable,false);
  const oldSpot={...result.spot,lastSourceUpdateAt:iso(start-1)};
  assert.equal(capture(3,read,read,read,{spot:oldSpot}).status,'incomplete');
});

function sampler() {
  let clock=0,wall=start,sockets;
  const timers=new Set();
  class SocketServer extends EventEmitter { constructor(){super();sockets=this;} }
  const context={module:{exports:{}},require:id=>id==='ws'?{WebSocketServer:SocketServer,WebSocket:{OPEN:1}}:require(id),
    setInterval(callback,period){const timer={callback,period,due:clock+period,unref(){}};timers.add(timer);return timer;},
    clearInterval:timer=>timers.delete(timer)};
  vm.runInNewContext(fs.readFileSync(require.resolve('../companion/observer-transport.cjs'),'utf8'),context);
  const transport=context.module.exports.attachObserver(new EventEmitter(),{origin:'chrome-extension://synthetic',providerRunning:()=>false,now:()=>wall});
  function connect(){
    const socket=new EventEmitter();socket.readyState=1;socket.collect=[];socket.settings=[];socket.ack=true;
    socket.terminate=()=>{socket.readyState=3;socket.emit('close');};
    socket.send=wire=>{
      const message=JSON.parse(wire);
      if(message.type==='sampling_interval'){socket.settings.push(message.intervalSeconds);return;}
      socket.collect.push(clock);
      if(socket.ack)socket.emit('message',Buffer.from(JSON.stringify({type:'cycle',generation:message.generation,cycleId:message.cycleId,status:'received'})));
    };
    sockets.emit('connection',socket,'11111111-1111-4111-8111-111111111111');
    let revision=0;
    socket.configure=intervalSeconds=>socket.emit('message',Buffer.from(JSON.stringify({type:'sampling_interval',intervalSeconds,revision:++revision})));
    return socket;
  }
  function advance(amount){
    const until=clock+amount;
    while(true){
      const timer=[...timers].sort((a,b)=>a.due-b.due)[0];
      if(!timer||timer.due>until)break;
      wall+=timer.due-clock;clock=timer.due;timer.due+=timer.period;timer.callback();
    }
    wall+=until-clock;clock=until;
  }
  return {transport,connect,advance,setWall:value=>{wall=value;}};
}

test('connected background sampler applies Settings in both directions and on reconnect',()=>{
  const {transport,connect,advance,setWall}=sampler();
  const socket=connect();
  assert.deepEqual(socket.collect,[0]);
  socket.configure(3);
  assert.deepEqual(socket.settings,[3]);
  advance(2999);assert.deepEqual(socket.collect,[0]);
  setWall(start-2000);
  advance(1);assert.deepEqual(socket.collect,[0,3000]);
  socket.configure(1);advance(1000);assert.deepEqual(socket.collect,[0,3000,4000]);
  socket.configure(16);socket.configure(60);socket.configure(1.5);socket.configure('');
  advance(1000);assert.deepEqual(socket.collect,[0,3000,4000,5000]);
  assert.deepEqual(socket.settings,[3,1]);
  const replacement=connect();replacement.configure(15);
  advance(14999);assert.deepEqual(replacement.collect,[5000]);
  advance(1);assert.deepEqual(replacement.collect,[5000,20000]);
  assert.equal(transport.status().intervalSeconds,15);
  replacement.configure(null);advance(15000);assert.deepEqual(replacement.collect,[5000,20000]);
  assert.equal(transport.status().intervalSeconds,null);
  replacement.configure(2);advance(2000);assert.deepEqual(replacement.collect,[5000,20000,37000]);
});

test('slow observation scheduling does not extend the transport ACK deadline',()=>{
  const {transport,connect,advance}=sampler();
  const socket=connect();socket.configure(15);socket.ack=false;
  advance(15000);assert.deepEqual(socket.collect,[0,15000]);
  advance(4999);assert.equal(transport.status().connected,true);
  advance(1);assert.equal(transport.status().lastDisconnectReason,'capture_ack_timeout');
});

test('a public BTC reread keeps its original source age and a same-time conflict invalidates it',async()=>{
  let now=start+14000,updated=start,price='63800.00',limit=15000;
  const reader=createPublicBtcReader({now:()=>now,observationMaxAge:()=>limit,fetchImpl:async()=>new Response(JSON.stringify({
    results:[{id:PAIR_ID,symbol:'BTCUSD',updated_at:iso(updated),mark_price:price}],
  }),{headers:{'Content-Type':'application/json'}})});
  const first=await reader.read();
  assert.equal(first.status,'fresh');
  assert.equal(first.spot.lastSourceUpdateAt,iso(start));
  now=start+15000;
  assert.equal((await reader.read()).spot.lastSourceUpdateAt,iso(start));
  now++;
  assert.equal((await reader.read()).status,'unavailable');
  now+=1000;updated=now;
  assert.equal((await reader.read()).status,'fresh');
  limit=5000;
  now+=1000;price='63800.01';
  assert.equal((await reader.read()).reason,'conflicting_quote');
  now+=2000;updated=now;
  assert.equal((await reader.read()).spot.lastSourceUpdateAt,iso(now));
});
