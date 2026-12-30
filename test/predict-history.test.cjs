const test=require('node:test'),assert=require('node:assert/strict');
const History=require('../extension/predict-history.js');
const vm=require('node:vm'),fs=require('node:fs');
const script=new vm.Script(fs.readFileSync(require.resolve('../extension/predict-history.js'),'utf8'));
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
  assert.equal(check([row(base.replaceAll('$100.00','$100'))]),1,'whole-dollar display');
  const tenths=History.confirmationHints([{...record,roundKey:'synthetic|100.10'}]);
  assert.equal(check([row(base.replaceAll('$100.00','$100.1'))],tenths),1,'trailing zero omitted');
  assert.equal(check([row(base.replace('$100.00','$100.10'))],tenths),0,'mismatched Event target');
  assert.equal(check([row(base.replaceAll('$100.00','$100.101'))],tenths),0,'fractional cent');
  assert.equal(check([row(base.replaceAll('$100.00','$1,00.10'))],tenths),0,'malformed grouping');
  assert.deepEqual(History.confirmationHints([null,{...record,roundKey:'synthetic|1,00.10'}]),[]);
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
const [hint]=History.confirmationHints([{marketWindow:{start:'2026-12-09T01:00Z',end:'2026-12-09T01:15Z'},
  roundKey:'synthetic|12,345.10',side:'NO',quantity:1,limitCents:40,priceCents:null}]);
const title='$12,345.1 or above Limit Buy\nNo · 29s\n-$0.41\n1 contract @39.00¢';
const details=['Event','Will the price of bitcoin be above $12,345.10 at the end of time period Dec 8 - 8:00PM EST to 8:15PM EST?',
  'Order status','Filled','Submitted','Dec 8, 2026','Limit price','$0.40','Avg filled price','$0.39',
  'Filled quantity','1 of 1','Commission and fees','$0.02','Total cost','$0.41','View Event'].join('\n');
function disclosure({header=title,body=details,expanded='false',href='/events/synthetic-btc',unsafe=false,attrs={}}={}){
  const visible=()=>[1],link={textContent:'View Event',getAttribute:()=>href,getClientRects:visible};
  const button={tagName:'BUTTON',innerText:header,getClientRects:visible,clicks:0,isConnected:true,
    getAttribute:key=>key==='aria-expanded'?expanded:attrs[key]??null,closest:()=>null,
    click(){this.clicks++;expanded=expanded==='true'?'false':'true';}};
  button.parentElement={get innerText(){return expanded==='true'?header+'\n'+body:header;},
    querySelectorAll:key=>key==='button'?[button]:key==='a[href]'&&expanded==='true'?[link]:[],
    querySelector:()=>unsafe?{}:null};
  return button;
}
function bridge(buttons,now=Date.parse('2026-12-20T00:00:00Z')){
  const listeners={},location={href:URL},userActivation={hasBeenActive:false};
  const document={visibilityState:'hidden',hasFocus:()=>false,addEventListener:(type,fn)=>listeners[type]=fn,
    querySelectorAll:key=>key==='main button[aria-expanded]'?buttons:[]};
  let onMessage,emit;
  const runtime={id:'extension',getURL:path=>'chrome-extension://extension/'+path,
    onMessage:{addListener:fn=>onMessage=fn},sendMessage:async result=>emit(JSON.parse(JSON.stringify(result)))};
  script.runInNewContext({document,location,chrome:{runtime},URL:global.URL,setTimeout,clearTimeout,
    Date:class extends Date{static now(){return now;}},navigator:{userActivation}});
  const request=(change={},sender={id:runtime.id,url:runtime.getURL('background.js')})=>new Promise(resolve=>{
    emit=resolve;
    let acknowledged=false;
    onMessage({type:'predictHistoryRead',requestId:'synthetic',orderIds:[],confirmations:[hint],expandMatching:true,...change},
      sender,message=>{acknowledged=message.acknowledged;});
    assert.equal(acknowledged,true);
  });
  return {request,document,location,userActivation,listeners,at:value=>{now=value;}};
}
test('worker can open one matching untouched hidden disclosure and receive only indexed fill terms',async()=>{
  const other=disclosure({header:title.replace('No ·','Yes ·')}),candidate=disclosure();
  const f=bridge([other,candidate]);
  const result=await f.request({confirmations:[{...hint,target:'100.00'},hint]});
  assert.equal(candidate.clicks,2);
  assert.equal(candidate.getAttribute('aria-expanded'),'false');
  assert.equal(other.clicks,0);
  assert.deepEqual(result,{type:'PREDICT_HISTORY_RESULT',requestId:'synthetic',observedAt:result.observedAt,
    rows:[],corroborated:1,matches:[{index:1,priceCents:39,feeCents:2}]});
  f.document.visibilityState='visible';
  assert.deepEqual((await f.request()).matches,[]);
  assert.equal(candidate.clicks,2);
});
test('an unsafe or unresponsive disclosure never starves the next distinct fill',async()=>{
  for(const unsafe of [true,false]){
    const a=disclosure({unsafe}),b=disclosure({header:title.replace('No ·','Yes ·')});
    a.click=()=>{a.clicks++;};
    const f=bridge([a,b]),confirmations=[hint,{...hint,side:'YES'}];
    if(!unsafe){
      assert.deepEqual((await f.request({confirmations})).matches,[]);
      assert.equal(b.clicks,0);
    }
    assert.deepEqual((await f.request({confirmations})).matches,[{index:1,priceCents:39,feeCents:2}]);
    assert.deepEqual((await f.request({confirmations:[hint]})).matches,[]);
    assert.equal(a.clicks,unsafe?0:1);assert.equal(b.clicks,2);
  }
});
test('only a worker request for an untouched hidden history page may trigger a disclosure',async()=>{
  for(const setup of [
    f=>{f.document.visibilityState='visible';},f=>{f.document.hasFocus=()=>true;},
    f=>{f.userActivation.hasBeenActive=true;},f=>{f.listeners.pointerdown({isTrusted:true});},
    f=>{f.listeners.wheel({isTrusted:true});},f=>{f.location.href=URL+'&page=2';},
    f=>{f.location.href='https://robinhood.com/events/other';}
  ]){
    const button=disclosure(),f=bridge([button]);
    setup(f);
    assert.deepEqual((await f.request()).matches,[]);
    assert.equal(button.clicks,0);
  }
  const button=disclosure(),f=bridge([button]);
  for(const sender of [{id:'extension',url:'chrome-extension://extension/popup.html'},
    {id:'extension',tab:{id:8}},{id:'extension',documentId:'page'},{id:'extension',frameId:0}]){
    assert.deepEqual((await f.request({},sender)).matches,[]);
  }
  for(const expandMatching of [undefined,'true',1,false])assert.deepEqual((await f.request({expandMatching})).matches,[]);
  assert.equal(button.clicks,0);
  assert.equal((await f.request({},{id:'extension'})).corroborated,1);
});
test('disclosure requires one unambiguous collapsed limit buy and no other actionable controls',async()=>{
  const altered=(before,after)=>disclosure({header:title.replace(before,after)});
  const blocked=[disclosure({expanded:null}),disclosure({unsafe:true}),disclosure({attrs:{type:'submit'}}),
    disclosure({attrs:{role:'link'}}),disclosure({attrs:{'aria-label':'Review order'}}),disclosure({attrs:{title:'Submit'}}),
    Object.assign(disclosure(),{checkVisibility:()=>false}),
    Object.assign(disclosure(),{form:{}}),Object.assign(disclosure(),{disabled:true}),
    Object.assign(disclosure(),{closest:()=>({})}),Object.assign(disclosure(),{getClientRects:()=>[]}),
    altered('Limit Buy','Market Buy'),altered('Limit Buy','Limit Sell'),altered('Buy','Buy Review'),
    altered('345.1','345.11'),altered('No ·','Yes ·'),altered('1 contract','2 contracts'),
    altered('@39.00¢','@41¢'),altered('@39.00¢','@39.01¢'),altered('-$0.41','-$0.37')];
  for(const buttons of [...blocked.map(b=>[b]),[disclosure(),disclosure()],[disclosure({expanded:'true'}),disclosure()]]){
    assert.deepEqual((await bridge(buttons).request()).matches,[]);
    assert.ok(buttons.every(b=>b.clicks===0));
  }
  const a=disclosure(),b=disclosure({header:title.replace('No ·','Yes ·')});
  const f=bridge([a,b]);
  for(const confirmations of [[hint,hint],[{...hint,price:37}],[{...hint,limit:100}],[hint,{...hint,limit:41}],Array(257).fill(hint)]){
    assert.equal((await f.request({confirmations})).corroborated,0);
  }
  assert.equal(a.clicks,0);
  const confirmations=[hint,{...hint,side:'YES'}];
  assert.deepEqual((await f.request({confirmations})).matches,[{index:0,priceCents:39,feeCents:2}]);
  assert.equal(b.clicks,0);
  assert.deepEqual((await f.request({confirmations})).matches,[{index:1,priceCents:39,feeCents:2}]);
  assert.equal(a.clicks,2);assert.equal(b.clicks,2);
});
test('a late fill restores only its own card, preserving earlier disclosures and focus',async()=>{
  const older=disclosure({header:title.replace('No ·','Yes ·'),expanded:'true'}),candidate=disclosure();
  const f=bridge([candidate,older]),parent=candidate.parentElement;
  const read=Object.getOwnPropertyDescriptor(parent,'innerText').get;
  const focus={};f.document.activeElement=focus;
  candidate.focus=()=>{f.document.activeElement=candidate;};
  Object.defineProperty(parent,'innerText',{get(){return candidate.clicks===1?title+'\nLoading':read();}});
  assert.deepEqual((await f.request()).matches,[]);
  assert.equal(candidate.getAttribute('aria-expanded'),'false');
  assert.deepEqual((await f.request()).matches,[{index:0,priceCents:39,feeCents:2}]);
  assert.equal(candidate.getAttribute('aria-expanded'),'false');
  assert.equal(older.getAttribute('aria-expanded'),'true');
  assert.equal(older.clicks,0);assert.equal(f.document.activeElement,focus);
});
test('a repeated hour requires a precise zone, and midnight uses the actual local date',async()=>{
  const read=(start,window,date,stamp,seconds=600)=>{
    const createdAt=Date.parse(start);
    const confirmations=History.confirmationHints([{roundKey:'event|12345.10',marketWindow:{start,end:new Date(createdAt+900000).toISOString()},
      side:'NO',quantity:1,limitCents:40,createdAt}]);
    const body=details.replace(hint.window,window).replace(hint.date,date)
      .replace('Commission and fees','Filled\n'+stamp+'\nCommission and fees');
    return bridge([disclosure({body})],createdAt+seconds*1000).request({confirmations});
  };
  const fall=['2026-11-01T05:45Z','Nov 1 - 1:45AM EDT to 1:00AM EST','Nov 1, 2026'];
  assert.equal((await read(...fall,'Nov 1, 2026 at 1:48 AM EDT')).corroborated,1);
  assert.equal((await read(...fall,'Nov 1, 2026 at 1:48 AM EST')).corroborated,0);
  assert.equal((await read(...fall,'Nov 1, 2026 at 1:48 AM ET')).corroborated,0);
  assert.equal((await read(...fall,'Nov 1, 2026 at 1:48 AM EDT',10)).corroborated,0);
  const winter=['2027-01-01T05:00Z','Jan 1 - 12:00AM EST to 12:15AM EST','Dec 31, 2026'];
  assert.equal((await read(...winter,'Dec 31, 2026 at 10:05 PM MST')).corroborated,1);
  assert.equal((await read(...winter,'Jan 1, 2027 at 10:05 PM MST')).corroborated,0);
});
test('interaction, navigation or changed card identity ends cleanup authority',async()=>{
  for(const change of [
    f=>f.listeners.pointerdown({isTrusted:true}),f=>{f.location.href=URL+'&page=2';},
    (f,b)=>{b.innerText=title.replace('No ·','Yes ·');},
    (f,b)=>{b.parentElement={...b.parentElement};},
    (f,b)=>{b.isConnected=false;},(f,b)=>{b.form={};}
  ]){
    const button=disclosure(),f=bridge([button]),toggle=button.click.bind(button);
    button.click=()=>{toggle();change(f,button);};
    assert.deepEqual((await f.request()).matches,[]);
    assert.equal(button.clicks,1);
  }
});
test('exact fill times constrain matches even when the relative age and cost look plausible',async()=>{
  const record={marketWindow:{start:'2026-12-09T01:00Z',end:'2026-12-09T01:15Z'},
    roundKey:'https://robinhood.com/events/btc-12000|2026-12-09T01:00Z|2026-12-09T01:15Z|12,345.1',
    side:'NO',quantity:1,createdAt:time+10000,limitCents:41,priceCents:41};
  const confirmations=History.confirmationHints([record]);
  assert.equal(confirmations.length,1);
  const read=stamp=>bridge([disclosure({header:title.replace('29s','40m'),body:details.replace('$0.40','$0.41')
    .replace('Commission and fees','Filled\n'+stamp+'\nCommission and fees')})]).request({confirmations});
  for(const stamp of ['Dec 8, 2026 at 6:01 PM MST','Dec 8, 2026, 8:14PM EST','Dec 9, 2026 1:01 AM UTC']){
    assert.deepEqual((await read(stamp)).matches,[{index:0,priceCents:39,feeCents:2}]);
  }
  for(const stamp of ['Dec 8, 2026 at 6:00 PM MST','Dec 8, 2026, 8:15PM EST','Dec 8, 2026 6:01 PM MDT',
    'Dec 7, 2026 6:02 PM MST','15m','Dec 8, 2026 6:02 PM MST\nFilled\nDec 8, 2026 6:02 PM MST']){
    assert.deepEqual((await read(stamp)).matches,[],stamp);
  }
});
test('only one complete, consistent fill with a visible View Event link can corroborate terms',async()=>{
  const read=options=>bridge([disclosure({...options,expanded:'true'})]).request();
  assert.deepEqual((await read({href:'https://robinhood.com/events/alias?from=history'})).matches,
    [{index:0,priceCents:39,feeCents:2}]);
  for(const [before,after] of [['above','below'],['345.10','345.11'],['8:00PM','8:15PM'],['EST','EDT'],
    ['2026','2025'],['1 of 1','1 of 2'],['Filled\nSubmitted','Partially filled\nSubmitted'],['$0.40','$0.39'],
    ['$0.39','$0.38'],['$0.02',''],['$0.02','-$0.02'],['$0.02','unknown'],['$0.41','$0.42'],
    ['Commission and fees','Other'],['Submitted','Order status\nFilled\nSubmitted']]){
    const result=await read({body:details.replace(before,after)});
    assert.deepEqual(result.matches,[],after);
    assert.deepEqual(result.rows,[]);
  }
  for(const href of ['https://example.test/events/other','https://example.test@robinhood.com/events/other','/events/','/account/history','javascript:alert(1)']){
    assert.equal((await read({href})).corroborated,0);
  }
  const header=title.replace('1 contract','2 contracts').replace('$0.41','$0.82');
  const body=details.replace('1 of 1','2 of 2').replace('$0.02','$0.04').replace('$0.41','$0.82');
  const result=await bridge([disclosure({header,body})]).request({confirmations:[{...hint,quantity:2,price:40}]});
  assert.deepEqual(result.matches,[{index:0,priceCents:39,feeCents:4}]);
});
test('an unresponsive disclosure is never toggled on retry or credited from its header',async()=>{
  const button=disclosure(),f=bridge([button]);
  button.click=()=>{button.clicks++;};
  assert.deepEqual((await f.request()).matches,[]);
  assert.deepEqual((await f.request()).matches,[]);
  assert.equal(button.clicks,1);
  const delayed=disclosure(),open=delayed.click.bind(delayed);
  delayed.click=()=>setTimeout(open,10);
  assert.deepEqual((await bridge([delayed]).request()).matches,[{index:0,priceCents:39,feeCents:2}]);
  const changed=disclosure(),active=bridge([changed]),activate=changed.click.bind(changed);
  changed.click=()=>{activate();active.document.visibilityState='visible';};
  assert.deepEqual((await active.request()).matches,[]);
  assert.equal(changed.clicks,1);
});

const fields={'Order ID':'order-known','Status':'Filled','Side':'Yes','Action':'Buy','Quantity':'1','Filled contracts':'1',
  'Remaining contracts':'0','Limit price':'40¢','Total fees':'$0.02','Updated at':'2026-12-09T01:00:00Z'};
function dom(list){
  const visible=()=>[1];
  const rows=list.map(({values,links,hidden,borrowed,times})=>{
    const nodes=Object.entries(values).map(([textContent,value])=>{
      const clocks=(times?.[textContent]??[]).map(clock=>({getClientRects:clock.hidden?()=>[]:visible,
        closest:selector=>clock.foreign?null:selector==='dl'?fields:scope,
        getAttribute:name=>name==='datetime'?clock.datetime:null}));
      const dd={tagName:'DD',textContent:value,getClientRects:visible,querySelector:()=>clocks[0]??null,querySelectorAll:()=>clocks};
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
test('SUBMISSION HISTORY accepts only an explicit precise submit time on the matching History card',()=>{
  const read=values=>History.readRows(dom([page({...fields,...values})]),URL,['order-known'],time)[0];
  const timestamp=Date.parse('2026-12-09T00:59:01Z');
  assert.equal(read({'Submitted at':'2026-12-09T00:59:01Z'}).submittedAt,timestamp);
  assert.equal(read({Submitted:'Dec 8, 2026 at 7:59:01 PM EST'}).submittedAt,timestamp);
  for(const entry of [{Submitted:'Dec 8, 2026'},{'Submitted at':'Dec 8, 2026 at 7:59 PM EST'},
    {'Submitted at':'Dec 8, 2026 at 7:59:01 PM'}, {'Filled at':'2026-12-09T00:59:01Z'},
    {'Submitted at':'2026-12-09T01:00:01Z'},{Submitted:'Dec 8, 2026','Submitted at':'2026-12-09T00:59:01Z'}]){
    assert.equal(read(entry).submittedAt,undefined);
  }
});
test('SUBMISSION HISTORY rejects normalized dates and invalid zones while retaining the matched receipt',()=>{
  const read=stamp=>History.readRows(dom([page({...fields,'Submitted at':stamp})]),URL,['order-known'],time)[0];
  const baseline=History.readRows(dom([page()]),URL,['order-known'],time)[0];
  for(const stamp of ['2026-11-31T00:59:01Z','2026-02-29T00:59:01-05:00','2026-12-08T24:00:00Z',
    '2026-12-08T19:59:01-24:00','2026-12-08T19:59:01-05:60','Nov 31, 2026 at 7:59:01 PM EST',
    'Nov 1, 2026 at 1:30:00 AM ET','Dec 8, 2026 at 7:59:01 PM EDT']){
    assert.deepEqual(read(stamp),baseline,stamp);
  }
  for(const [stamp,utc] of [['2024-02-29T00:59:01Z','2024-02-29T00:59:01Z'],
    ['2026-12-08T19:59:01.250-05:00','2026-12-09T00:59:01.250Z'],
    ['Nov 1, 2026 at 1:30:00 AM EST','2026-11-01T06:30:00Z']]){
    assert.deepEqual(read(stamp),{...baseline,submittedAt:Date.parse(utc)},stamp);
  }
});
test('SUBMISSION HISTORY requires a single visible and order-local submit time element',()=>{
  const read=clocks=>History.readRows(dom([{...page({...fields,'Submitted at':'2026-12-09T00:59:01Z'}),
    times:{'Submitted at':clocks}}]),URL,['order-known'],time)[0];
  const baseline=History.readRows(dom([page()]),URL,['order-known'],time)[0];
  const first={datetime:'2026-12-09T00:59:01Z'},second={datetime:'2026-12-09T00:59:31Z'};
  assert.deepEqual(read([first,second]),baseline);
  assert.deepEqual(read([first,first]),baseline);
  assert.deepEqual(read([{...first,hidden:true}]),baseline);
  assert.deepEqual(read([{...first,foreign:true}]),baseline);
  assert.deepEqual(read([{datetime:'2026-11-31T00:59:01Z'}]),baseline);
  assert.deepEqual(read([second]),{...baseline,submittedAt:Date.parse(second.datetime)});
  assert.deepEqual(read([{...first,hidden:true},second]),{...baseline,submittedAt:Date.parse(second.datetime)});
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

for(const size of [2,32])test('replacement documents rotate collapsed settled disclosures behind unresolved reads, queue '+size,async()=>{
  const worker=fs.readFileSync(require.resolve('../extension/background.js'),'utf8');
  const begin=worker.indexOf('async function readPredictHistory()'),end=worker.indexOf('chrome.runtime.onMessage.addListener',begin);
  const memory={enabled:true,eventTabId:1,collectorCommandId:1,offeredHistory:1,dedicatedHistoryId:2},requests=new Map(),visits=[],calls=[];
  const tab={id:2,windowId:7,incognito:false,url:URL,active:false,status:'complete'};
  const marketWindow={start:'2026-12-09T01:00Z',end:'2026-12-09T01:15Z'};
  const pending={brokerOrderId:'pending',state:'PENDING',lastReceipt:{feeCents:null},marketWindow,
    roundKey:'synthetic|999.00',side:'NO',quantity:1,limitCents:40};
  const targets=Array.from({length:size},(_,i)=>({...pending,brokerOrderId:'s'+i,state:'SETTLED',
    lastReceipt:{feeCents:2},roundKey:'synthetic|'+(100+i)+'.00'}));
  let now=time,doc=0,current,buttons;
  function fresh(){
    doc++;
    buttons=targets.map((_,i)=>disclosure({header:title.replace('12,345.1',String(100+i))}));
    current=bridge(buttons,now);current.document.readyState='complete';
  }
  const storage={get:async()=>structuredClone(memory),set:async value=>Object.assign(memory,structuredClone(value))};
  const chrome={storage:{local:storage,session:storage},tabs:{query:async()=>[tab],get:async id=>id===1?{id,windowId:7,incognito:false}:tab,reload:async()=>fresh(),
    sendMessage:async(id,msg)=>{
      calls.push([...msg.orderIds]);
      const result=await current.request({confirmations:undefined,expandMatching:false,...msg});
      requests.get(msg.requestId).resolve({documentId:'doc'+doc,receivedAt:now,result});
    }}};
  const wake=()=>vm.runInNewContext(worker.slice(begin,end)+'\ncheckPredictHistory',{
    observerStartEpoch:0,collectorBindingVersion:1,observerBoot:null,crypto:require('node:crypto').webcrypto,
    Date:class extends Date{static now(){return now;}},chrome,privateRequests:new Set(),autoSession:null,
    tabNavigationVersions:new Map(),predictHistoryRequests:requests,PredictHistory:History,messageDeadline:p=>p,
    ownExecution:{readBook:async()=>({ledgerId:'test',readTargets:[...targets,pending],historyMarketEnds:[marketWindow.end]}),
      reconcilePredictHistory:async()=>0}});
  for(let i=0;i<size;i++){
    now=Date.parse(marketWindow.end)+300000+900000*i;
    if(i===0)fresh();else current.at(now);
    assert.equal((await wake()(true)).status,'history_refresh_pending');
    assert.equal((await wake()(true)).status,'history_checked');
    assert.ok(calls.at(-2).includes('pending'));
    assert.equal(buttons.reduce((n,b)=>n+b.clicks,0),2);
    visits.push(buttons.findIndex(b=>b.clicks===2));
    await wake()(false);
  }
  assert.equal(new Set(visits).size,size);
});
