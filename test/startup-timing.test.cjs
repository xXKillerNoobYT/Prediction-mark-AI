'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createStartupTiming}=require('../companion/server.cjs');
const ID={pid:1234,instanceId:'11111111-1111-4111-8111-111111111111',sourceHash:'a'.repeat(64)},T=Date.parse('2026-11-30T00:00:00.000Z');
function fixture(){let at=T,ns=0n;const timing=createStartupTiming({now:()=>at,monotonic:()=>ns});return{timing,advance(ms,wall=ms){at+=wall;ns+=BigInt(ms)*1000000n;},view:()=>timing.snapshot(ID)};}
test('startup timing preserves original UTC and monotonic durations in a detached exact projection',()=>{
 const f=fixture();f.timing.mark('dependencies','begin','pending');f.advance(23);f.timing.mark('dependencies','end','returned');
 const v=f.view();assert.equal(v.schema,'companion-startup-timing/v1');assert.equal(v.moduleEnteredAt,'2026-11-30T00:00:00.000Z');
 assert.deepEqual(v.entries,[{sequence:1,phase:'dependencies',edge:'begin',at:'2026-11-30T00:00:00.000Z',elapsedUs:0,result:'pending'},
 {sequence:2,phase:'dependencies',edge:'end',at:'2026-11-30T00:00:00.023Z',elapsedUs:23000,result:'returned'}]);
 v.entries[0].phase='PRIVATE';assert.equal(f.view().entries[0].phase,'dependencies');assert.equal(v.unavailable,false);
 assert.deepEqual(Object.keys(v).sort(),['schema','pid','instanceId','sourceHash','moduleEnteredAt','entries','droppedCount','expired','clockRegressed','frozen','unavailable'].sort());
});
test('startup timing preserves both original return values and thrown objects',()=>{
 const f=fixture(),value={synthetic:'return'},error={get message(){throw Error('must not inspect error');}};
 assert.equal(f.timing.measure('shadow_restore',()=>{f.advance(7);return value;}),value);
 assert.throws(()=>f.timing.measure('provider_create',()=>{throw error;}),e=>e===error);
 assert.deepEqual(f.view().entries.map(e=>[e.phase,e.edge,e.result]),[['shadow_restore','begin','pending'],['shadow_restore','end','returned'],['provider_create','begin','pending'],['provider_create','end','threw']]);
});
test('startup timing expires at120s without adding a late record and remains immutable',()=>{
 const f=fixture();f.timing.mark('listen','begin','pending');f.advance(119999);f.timing.mark('listen','end','returned');assert.equal(f.view().expired,false);
 f.advance(1);f.timing.mark('first_bootstrap','begin','pending');const closed=f.view();assert.equal(closed.expired,true);assert.equal(closed.frozen,true);assert.equal(closed.entries.length,2);
 f.advance(2000);f.timing.mark('first_bootstrap','end','finished');assert.deepEqual(f.view(),closed);
});
test('startup timing first bootstrap finish freezes original facts and ignores later callbacks',()=>{
 const f=fixture();f.timing.mark('first_bootstrap','begin','pending');f.advance(4);f.timing.mark('first_bootstrap','end','finished');const closed=f.view();
 assert.equal(closed.frozen,true);assert.equal(closed.entries[1].elapsedUs,4000);f.advance(120000);f.timing.mark('listen','end','returned');assert.deepEqual(f.view(),closed);
});
test('startup timing retains the first32 records and never exceeds8192 UTF8 bytes',()=>{
 const f=fixture();for(let i=0;i<40;i++){f.advance(1);f.timing.mark('dependencies',i%2?'end':'begin',i%2?'returned':'pending');}
 const v=f.view();assert.equal(v.entries.length,32);assert.equal(v.entries[0].sequence,1);assert.equal(v.entries.at(-1).sequence,32);assert.equal(v.droppedCount,8);assert.ok(Buffer.byteLength(JSON.stringify(v),'utf8')<=8192);
});
test('startup timing wall regression is explicit while original monotonic durations stay measurable',()=>{
 const f=fixture();f.timing.mark('archive_read','begin','pending');f.advance(5,-1);f.timing.mark('archive_read','end','returned');const v=f.view();
 assert.equal(v.clockRegressed,true);assert.equal(v.entries[1].at,'2026-11-29T23:59:59.999Z');assert.equal(v.entries[1].elapsedUs,5000);
});
test('startup timing negative monotonic time or throwing clocks cannot affect measured work',()=>{
 for(const clocks of [{now:()=>{throw Error('PRIVATE_CLOCK');},monotonic:()=>0n},{now:()=>T,monotonic:()=>-1n},{now:()=>NaN,monotonic:()=>0n}]){
  const timing=createStartupTiming(clocks);assert.equal(timing.measure('listen',()=>42),42);assert.equal(timing.snapshot(ID).unavailable,true);assert.doesNotMatch(JSON.stringify(timing.snapshot(ID)),/PRIVATE_CLOCK/);
 }
 let ns=100n;const timing=createStartupTiming({now:()=>T,monotonic:()=>ns});ns=99n;assert.equal(timing.measure('listen',()=>43),43);assert.equal(timing.snapshot(ID).unavailable,true);
});
test('startup timing rejects unsupported enums and invalid identity without invoking getters or copying canaries',()=>{
 for(const args of [['PRIVATE_PHASE','begin','pending'],['listen','other','pending'],['listen','end','PRIVATE_ERROR'],[{},'begin','pending']]){
  const f=fixture();assert.doesNotThrow(()=>f.timing.mark(...args));assert.equal(f.view().unavailable,true);assert.doesNotMatch(JSON.stringify(f.view()),/PRIVATE_PHASE|PRIVATE_ERROR/);
 }
 const f=fixture(),canary={...ID};Object.defineProperty(canary,'pid',{get(){throw Error('PRIVATE_GETTER');}});
 const v=f.timing.snapshot(canary);assert.equal(v.unavailable,true);assert.equal(v.pid,null);assert.doesNotMatch(JSON.stringify(v),/PRIVATE_GETTER/);
 for(const identity of [{...ID,pid:0},{...ID,instanceId:'private-path'},{...ID,sourceHash:'x'.repeat(9000)},{...ID,secret:'PRIVATE_SECRET'}])assert.equal(f.timing.snapshot(identity).unavailable,true);
 assert.equal(f.view().unavailable,false,'invalid projection does not damage the producer');
});
test('startup timing records a slow restore before listening without extending a caller deadline',()=>{
 const f=fixture(),deadline=T+20000;f.timing.measure('archive_read',()=>f.advance(9000));f.timing.measure('history_replay',()=>f.advance(10000));f.timing.mark('listen','begin','pending');f.advance(1500);f.timing.mark('listen','end','returned');
 const v=f.view();assert.equal(v.entries.at(-1).elapsedUs,20500000);assert.ok(Date.parse(v.entries.at(-1).at)>deadline);assert.equal(v.entries[1].elapsedUs,9000000);assert.equal(deadline,T+20000);
});
