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
