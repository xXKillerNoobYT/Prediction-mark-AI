const test=require('node:test'),assert=require('node:assert/strict');
const History=require('../extension/predict-history.js');
test('expanded order terms require one visible complete history match and never produce a broker receipt',()=>{
  const marketWindow={start:'2026-12-09T01:00:00Z',end:'2026-12-09T01:15:00Z'};
  const record={marketWindow,roundKey:'synthetic|100.00',side:'NO',quantity:1,limitCents:40,priceCents:39};
  const hints=History.confirmationHints([record]);
  assert.deepEqual(hints,[{target:'100.00',side:'NO',date:'Dec 8, 2026',window:'Dec 8 - 8:00PM EST to 8:15PM EST',
    quantity:1,limit:40,price:39}]);
  const lines=['$100.00 or above Limit Buy','No · 55m','-$0.41','1 contract @39¢','Event',
    'Will the price of bitcoin be above $100.00 at the end of time period Dec 8 - 8:00PM EST to 8:15PM EST?',
    'Order status','Filled','Submitted','Dec 8, 2026','Limit price','$0.40','Avg filled price','$0.39',
    'Filled quantity','1 of 1','Commission and fees','$0.02','Total cost','$0.41'];
  const base=lines.join('\n'),visible=()=>[1];
  const row=(innerText=base,expanded='true')=>{
    const button={getAttribute:()=>expanded,getClientRects:visible};
    const link={getAttribute:()=>'/events/synthetic-btc',textContent:'View Event',getClientRects:visible};
    button.parentElement={innerText,querySelectorAll:key=>key==='button'?[button]:[link]};
    return button;
  };
  const check=(rows,keys=hints,url=URL)=>History.corroborate({querySelectorAll:()=>rows},url,keys);
  assert.equal(check([row()]),1);
  assert.equal(check([row(),row()]),0);
  assert.equal(check([row()],hints.concat(hints)),0);
  assert.equal(check([row(base,'false')]),0);
  assert.equal(check([row()],hints,'https://robinhood.com/events/other'),0);
  for(const [old,value] of [['No ·','Yes ·'],['2026','2025'],['8:00PM','8:15PM'],['1 of 1','0 of 1'],
    ['Filled','Pending'],['$0.40','$0.38'],['$0.39','$0.38'],['$0.02','$0.01'],['100.00','101.00']])
    assert.equal(check([row(base.replace(old,value))]),0,old);
  assert.deepEqual(History.readRows({querySelectorAll:()=>[]},URL,[],time),[]);
});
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
test('Predict history reads explicit commission and n of n only for precise known-ID fills',()=>{
  const {['Filled contracts']:filled,['Remaining contracts']:remaining,['Total fees']:fee,...rest}=fields;
  const details={...rest,'Filled quantity':'1 of 1','Commission and fees':'$0.03','Avg filled price':'$0.39'};
  const read=values=>History.readRows(dom([page(values)]),URL,['order-known'],time);
  assert.deepEqual(read(details),[{brokerOrderId:'order-known',sourceUrl:'https://robinhood.com/events/btc-synthetic',side:'YES',status:'FILLED',
    quantity:1,limitCents:40,filledQuantity:1,remainingQuantity:0,feeCents:3,feeUnit:'cents',sourceUpdatedAt:time-60000}]);
  for(const difference of [{'Filled quantity':'2 of 2'},{'Filled quantity':'1 of 2'},{'Remaining quantity':'1'},
    {'Limit price':''},{'Order ID':''},{'Fees paid':fee},{'Commission and fees':'unknown'},{'Updated at':'today'},{'Status':'Pending'}]){
    assert.deepEqual(read({...details,...difference}),[]);
  }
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
