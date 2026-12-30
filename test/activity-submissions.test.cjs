'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {submissionIntervalReport:report}=require('../extension/own-execution.js');
const duration=900000, start=Date.parse('2026-12-19T23:00:00Z'), iso=ms=>new Date(ms).toISOString();
function order(n,remaining,patch={}){
  const open=start+n*duration,end=open+duration;
  return {submittedAt:remaining===null?null:end-remaining,marketWindow:{start:iso(open),end:iso(end)},
    state:'PENDING',confirmed:true,side:'YES',quantity:2,filledQuantity:0,limitCents:39,actual:null,...patch};
}
const bucket=(rows,secondsLeft)=>rows.find(row=>row.secondsLeft===secondsLeft);
test('dispatch time stays in the original bucket across confirmation, fill, late payout and restart',()=>{
  const attempted=order(0,241000,{state:'UNKNOWN',confirmed:false});
  const provedNoSend=order(0,241001,{state:'NO_CLICK',confirmed:false});
  const exact=order(1,240000);
  const waiting=report([attempted,provedNoSend,exact]);
  assert.deepEqual([bucket(waiting.rows,270).entries,bucket(waiting.rows,270).unconfirmed],[0,1]);
  assert.equal(bucket(waiting.rows,240).entries,1);
  const canceled=order(2,241000,{state:'CANCELED'});
  const filled=order(0,241000,{state:'FILLED',filledQuantity:2,filledAt:start+670000});
  const afterFill=report([filled,canceled,exact]);
  assert.equal(bucket(afterFill.rows,270).states.CANCELED,1);
  assert.equal(bucket(afterFill.rows,270).states.FILLED,1);
  assert.equal(bucket(afterFill.rows,270).netCents,null);
  assert.equal(bucket(afterFill.rows,240).entries,1);
  const settled={...filled,state:'SETTLED',settledAt:start+8*duration,actual:{priceCents:39,feeCents:2,netCents:120,payoutCents:200}};
  const restarted=JSON.parse(JSON.stringify([settled,canceled,exact]));
  const resolved=bucket(report(restarted).rows,270);
  assert.deepEqual([resolved.entries,resolved.states.CANCELED,resolved.canceledUnfilled,resolved.closedWithoutFill,resolved.wins,resolved.losses,resolved.netCents,resolved.feeCents],[2,1,1,1,1,0,120,2]);
  assert.deepEqual(report(restarted),report([settled,canceled,exact]));
});
test('keeps only the latest 100 confirmed submissions per bucket and withholds unknown timing',()=>{
  const lost=order(0,241000,{state:'SETTLED',filledQuantity:2,actual:{priceCents:39,feeCents:2,netCents:-80,payoutCents:0}});
  const entries=Array.from({length:98},(_,i)=>order(i+1,241000));
  const canceledPartial=order(99,241000,{state:'CANCELED',filledQuantity:1});
  const newest=order(100,241000,{state:'EXPIRED'});
  const result=report([newest,lost,...entries,canceledPartial,order(101,1),order(102,900000),
    order(103,null,{state:'FILLED',filledQuantity:2,filledAt:start+103*duration+60000}),order(104,0),
    order(105,null,{state:'UNKNOWN',confirmed:false}),order(106,241000,{state:'DISPATCHED',confirmed:false})]);
  const main=bucket(result.rows,270);
  assert.equal(result.rows.length,30);
  assert.deepEqual([result.unassigned,result.unassignedUnconfirmed],[2,1]);
  assert.deepEqual([main.entries,main.states.CANCELED,main.states.EXPIRED,main.canceledUnfilled,main.expiredUnfilled,main.closedWithoutFill,main.unresolvedContracts],[100,1,1,0,1,1,1]);
  assert.deepEqual([main.wins,main.losses,main.netCents,main.feeCents],[0,0,null,null]);
  assert.equal(bucket(result.rows,30).entries,1);
  assert.equal(bucket(result.rows,900).entries,1);
});
