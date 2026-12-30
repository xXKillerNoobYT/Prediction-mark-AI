'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {estimateEvHistory,validateEvHistory}=require('../extension/auto-policy.js');

test('EV100 replaces the oldest alternating win or loss first and caps only the effective rate',()=>{
  for(const [wins,losses,totalWins,estimate,cap] of [
    [0,0,50,.50,.50],[1,0,50,.50,.50],[0,1,49,.49,.49],
    [2,0,51,.51,.50],[0,2,49,.49,.49],[1,2,49,.49,.49],[0,4,48,.48,.48],
    [9,20,44,.44,.44],[9,21,44,.44,.44],[70,0,85,.85,.50],
    [0,98,1,.01,.01],[0,99,0,0,0],[49,50,49,.49,.49],
    [0,100,0,0,0],[42,58,42,.42,.42],[100,0,100,1,.50]
  ]){
    const settled=wins+losses,actualRate=settled?wins/settled:null;
    const raw=Object.freeze({wins,losses,settled,pending:3,actualRate,evRate:settled?Math.min(.5,actualRate):null,
      unmatchedPayouts:4,ambiguous:1,unverified:5,netCents:-25,complete:false});
    assert.deepEqual(estimateEvHistory(raw),{wins:totalWins,losses:100-totalWins,estimatedRate:estimate,evRate:cap});
    assert.equal(validateEvHistory(raw),raw);
  }
});

test('EV100 rejects absent or inconsistent samples and refuses estimated rates on the raw wire',()=>{
  const raw={wins:0,losses:1,settled:1,pending:0,actualRate:0,evRate:0};
  assert.deepEqual(estimateEvHistory(raw),{wins:49,losses:51,estimatedRate:.49,evRate:.49});
  for(const value of [undefined,null,{status:'unavailable'},[],{...raw,pending:-1},{...raw,losses:0},
    {...raw,losses:101,settled:101},{...raw,actualRate:.49},{...raw,evRate:.49}]){
    assert.equal(estimateEvHistory(value),null);
    assert.equal(validateEvHistory(value),null);
  }
});
