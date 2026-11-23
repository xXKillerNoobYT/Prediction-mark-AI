const test=require('node:test'),assert=require('node:assert/strict'),S=require('../extension/order-sizing.js');
test('quantity policy defaults Manual one and invalid explicit configuration never defaults silently',()=>{
  assert.deepEqual(S.normalize(undefined),{mode:'manual',manualContracts:1,autoBudgetCents:null,autoMaxContracts:null,revision:0});
  for(const value of [null,{}, {mode:'manual',manualContracts:0,revision:0}])assert.equal(S.normalize(value),null);
  const sized=S.resolve(undefined,{ask:42},40);assert.equal(sized.quantity,1);assert.equal(sized.affordability,'unverified');assert.equal(sized.feesCents,null);
});
test('Auto uses fresh ask, limit, budget and cap with fees unknown until native review',()=>{
  const policy={mode:'auto',manualContracts:1,autoBudgetCents:200,autoMaxContracts:6,revision:1};
  const sizing=S.resolve(policy,{ask:45},40);assert.equal(sizing.quantity,4);assert.equal(sizing.estimatedNotionalCents,160);
  const p={action:'BUY',quantity:4,sizing,limits:{recommendedCents:40}};
  assert.equal(S.reviewError(p,policy,{quantity:4,limitCents:40,feesCents:40}),null);
  assert.equal(S.reviewError(p,policy,{quantity:4,limitCents:40,feesCents:41}),'review_total_exceeds_budget');
  assert.equal(S.reviewError(p,policy,{quantity:4,limitCents:40,feesCents:null}),'actual_fees_unverified');
  assert.equal(S.validateProposal(p,{...policy,revision:2}),'sizing_settings_changed');
  assert.equal(S.resolve({...policy,autoMaxContracts:2},{ask:45},40).quantity,2);
  assert.equal(S.resolve({...policy,autoBudgetCents:20},{ask:45},40).reason,'quantity_outside_budget');
  assert.equal(S.resolve(policy,null,40).reason,'sizing_quote_unavailable');
});

function exposureOrders(side='YES',closed=0){
  const items=[{id:'entry',action:'BUY',side,roundKey:'round',quantity:2,filledQuantity:2,status:'FILLED'}];
  if(closed)items.push({id:'close',action:'CLOSE',side,roundKey:'round',quantity:3,filledQuantity:closed,status:'CANCELED'});
  return {state:'known',filledEntryQuantity:2,filledCloseQuantity:closed,items};
}
for(const side of ['YES','NO'])test(`entry exposure nets only confirmed matching ${side} fills`,()=>{
  const opposite=side==='YES'?'NO':'YES',open=exposureOrders(side),partial=exposureOrders(side,1),flat=exposureOrders(side,2);
  assert.equal(S.entryExposureProblem(open,opposite,'round'),'opposite_entry_fill_unresolved');
  assert.equal(S.entryExposureProblem(open,side,'round'),null);
  assert.equal(S.entryExposureProblem(partial,opposite,'round'),'opposite_entry_fill_unresolved');
  assert.equal(S.entryExposureProblem(flat,opposite,'round'),null);
  assert.equal(flat.items[1].quantity,3);assert.equal(flat.items[1].filledQuantity,2);
  const original=JSON.stringify(open);S.entryExposureProblem(open,opposite,'round');assert.equal(JSON.stringify(open),original);
  open.items[0].status='SETTLED';assert.equal(S.entryExposureProblem(open,opposite,'round'),'opposite_entry_fill_unresolved');
});
test('unattributed contradictory and malformed fill evidence never establishes flat exposure',()=>{
  const mutations=[o=>{delete o.items;},o=>o.items=null,o=>o.filledEntryQuantity=0,o=>o.filledCloseQuantity=0,
    o=>o.items[1].roundKey='other',o=>o.items[1].side='NO',o=>o.items[1].side=null,o=>o.items[1].action='SELL',
    o=>o.items[1].filledQuantity=3,o=>o.items[1].filledQuantity=1.5,o=>delete o.items[1].filledQuantity,
    o=>o.items[1].quantity=1,o=>o.items[1].status='UNKNOWN',o=>o.items[1].id='entry',o=>o.items[1].id=7,
    o=>o.items[1].id=0,o=>o.items[1].id=false,o=>o.items[1].id='',
    o=>o.items[0].roundKey='other',o=>o.items[0].filledQuantity=1,o=>o.filledEntryQuantity=Number.MAX_SAFE_INTEGER+1];
  for(const mutate of mutations){const orders=exposureOrders('YES',2);mutate(orders);assert.equal(S.entryExposureProblem(orders,'NO','round'),'order_exposure_unknown');}
  for(const orders of [null,{state:'unknown'}, {state:'known',filledEntryQuantity:0,filledCloseQuantity:1,items:[]}])
    assert.equal(S.entryExposureProblem(orders,'NO','round'),'order_exposure_unknown');
  assert.equal(S.entryExposureProblem({state:'known',filledEntryQuantity:0,filledCloseQuantity:0,items:[]},'NO','round'),null);
});
