const test=require('node:test'),assert=require('node:assert/strict');
const History=require('../extension/predict-history.js');
const URL='https://robinhood.com/account/history?type=eventContracts', time=Date.parse('2026-12-09T01:01:00Z');
const fields={'Order ID':'order-known','Status':'Filled','Side':'Yes','Action':'Buy','Quantity':'1','Filled contracts':'1',
  'Remaining contracts':'0','Limit price':'40¢','Total fees':'$0.02','Updated at':'2026-12-09T01:00:00Z'};
function dom(list){
  const visible=()=>[1];
  const rows=list.map(({values,links,hidden,borrowed})=>{
    const nodes=Object.entries(values).map(([textContent,value])=>{
      const dd={tagName:'DD',textContent:value,getClientRects:visible,querySelector:()=>null};
      return {textContent,getClientRects:hidden?()=>[]:visible,nextElementSibling:dd,closest:selector=>selector==='dl'?fields:scope};
    });
    const nested=borrowed?[...borrowed].map(([textContent,value])=>({textContent,getClientRects:visible,closest:()=>null,
      nextElementSibling:{tagName:'DD',textContent:value,getClientRects:visible,querySelector:()=>null}})):[];
    const fields={getClientRects:visible,closest:()=>scope,querySelectorAll:()=>[...nodes,...nested]};
    const scope={getClientRects:visible,querySelectorAll:()=>links.map(link=>({
      getClientRects:visible,closest:()=>scope,getAttribute:()=>link
    }))};
    return nodes;
  });
  return {querySelectorAll(selector){assert.equal(selector,'main dt');return rows.flat();}};
}
const page=(values=fields,links=['/events/btc-synthetic'])=>({values,links});
test('Predict history returns only permitted precise receipt rows from the event-contract filter',()=>{
  const d=dom([page(),page({...fields,'Order ID':'unrelated'}),{...page(),hidden:true}]);
  assert.deepEqual(History.readRows(d,URL,['order-known'],time),[{
    brokerOrderId:'order-known',sourceUrl:'https://robinhood.com/events/btc-synthetic',side:'YES',status:'FILLED',
    quantity:1,limitCents:40,filledQuantity:1,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:time-60000
  }]);
  for(const url of [URL.replace('eventContracts','options'),URL.replace('robinhood.com','example.com'),URL+'&type=eventContracts']){
    assert.deepEqual(History.readRows(d,url,['order-known'],time),[]);
  }
  assert.deepEqual(History.readRows(d,URL,['unmatched'],time),[]);
});
test('Predict history ignores ambiguous IDs, fuzzy dates and generic history rows',()=>{
  for(const rows of [[page(),page()],[page({...fields,'Updated at':'2 minutes ago'})],[page({...fields,'Order ID':''})],
    [page(undefined,[])],[page(undefined,['/events/btc-synthetic','/events/another'])]]){
    assert.deepEqual(History.readRows(dom(rows),URL,['order-known'],time),[]);
  }
});

test('Predict history cannot pair an ID with another order’s descendant fields',()=>{
  const {['Order ID']:id,...detail}=fields;
  const outer={values:{'Order ID':id},borrowed:Object.entries(detail),links:['/events/btc-synthetic']};
  assert.deepEqual(History.readRows(dom([outer]),URL,['order-known'],time),[]);
});
