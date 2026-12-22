'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const History=require('../extension/predict-history.js');
const script=new vm.Script(fs.readFileSync(require.resolve('../extension/predict-history.js'),'utf8'));
const url='https://robinhood.com/account/history?type=eventContracts';
const observedAt=Date.parse('2026-12-20T02:00:00Z');
const header='$12,345.1 or above Limit Buy\nNo · Dec 8\n-$0.41\n1 contract @39.00¢';
const details=['Event','Will the price of bitcoin be above $12,345.10 at the end of time period Dec 8 - 8:00PM EST to 8:15PM EST?',
  'Order status','Filled','Submitted','Dec 8, 2026','Limit price','$0.40','Avg filled price','$0.39',
  'Filled quantity','1 of 1','Filled','Dec 8, 2026 at 6:05:23 PM MST','Commission and fees','$0.02','Total cost','$0.41',
  'Order ID','synthetic-order','View Event'].join('\n');
const expected={brokerOrderId:'synthetic-order',sourceUrl:'https://robinhood.com/events/synthetic',action:'BUY',side:'NO',
  targetCents:1234510,marketWindow:{start:'2026-12-09T01:00:00.000Z',end:'2026-12-09T01:15:00.000Z'},
  filledAt:Date.parse('2026-12-09T01:05:23Z'),quantity:1,filledQuantity:1,priceCents:39,limitCents:40,feeCents:2,
  debitCents:41,creditCents:null,status:'FILLED',netPayoutCents:null};
function card({title=header,body=details,expanded=true,href='/events/synthetic',unsafe=false}={}){
  const visible=()=>[1],link={textContent:'View Event',getClientRects:visible,getAttribute:()=>href};
  const button={tagName:'BUTTON',isConnected:true,innerText:title,getClientRects:visible,closest:()=>null,
    getAttribute:key=>key==='aria-expanded'?String(expanded):null,
    clicks:0,click(){this.clicks++;expanded=!expanded;}};
  button.parentElement={get innerText(){return expanded?title+'\n'+body:title;},
    querySelectorAll:key=>key==='button'?[button]:key==='a[href]'&&expanded?[link]:[],
    querySelector:()=>unsafe?{}:null};
  return button;
}
function page(cards,more=[]){
  return {querySelectorAll:key=>key==='main button[aria-expanded]'?cards:key.includes('button')?more:[]};
}
function bridge(cards,more=[],now=observedAt,timer=setTimeout){
  const listeners={},location={href:url},userActivation={hasBeenActive:false};
  const document={...page(cards,more),visibilityState:'hidden',readyState:'complete',hasFocus:()=>false,
    addEventListener:(type,fn)=>listeners[type]=fn};
  let onMessage,emit;
  const runtime={id:'fixture',getURL:path=>'chrome-extension://fixture/'+path,
    onMessage:{addListener:fn=>onMessage=fn},sendMessage:async result=>emit(JSON.parse(JSON.stringify(result)))};
  script.runInNewContext({document,location,chrome:{runtime},URL,setTimeout:timer,clearTimeout,
    Date:class extends Date{static now(){return now;}},navigator:{userActivation}});
  const request=(change={},sender={id:runtime.id,url:runtime.getURL('background.js')})=>new Promise(resolve=>{
    emit=resolve;
    onMessage({type:'predictHistoryRead',requestId:'test',orderIds:[],readHistoricalFills:true,...change},sender,()=>{});
  });
  return {request,document,location,userActivation,listeners};
}
test('History backfill reads expanded fills without any submission hints and leaves collapsed cards alone',async()=>{
  const open=card(),closed=card({expanded:false});
  const result=await bridge([open,closed]).request();
  assert.deepEqual(result.rows,[]);
  assert.deepEqual(result.historicalFills,[expected]);
  assert.equal(result.historyPage.complete,false);
  assert.equal(result.historyPage.unverified,1);
  assert.equal(open.clicks+closed.clicks,0);
});
const read=(cards,now=observedAt,href=url)=>History.readHistoricalFills(page(cards),href,now);
const sale={title:header.replace('Buy','Sell').replace('No ·','Yes ·').replace('-$0.41','+$0.37'),
  body:details.replace('synthetic-order','synthetic-sale').replace('$0.40','$0.38').replace('Total cost\n$0.41','Total credit\n$0.37')};
const sold={...expected,brokerOrderId:'synthetic-sale',action:'SELL',side:'YES',limitCents:38,debitCents:null,creditCents:37};
test('a signed sale is separate from a debit and requires proceeds after exact fees',()=>{
  assert.deepEqual(read([card(),card(sale)]),[expected,sold]);
  for(const body of [sale.body.replace('$0.38','$0.40'),sale.body.replace('$0.37','$0.38'),
    sale.body.replace('Total credit','Total cost'),sale.body.replace('$0.02','unknown')]){
    assert.deepEqual(read([card({...sale,body})]),[]);
  }
  assert.deepEqual(read([card({...sale,title:sale.title.replace('+$','-$')})]),[]);
  assert.deepEqual(read([card({...sale,body:sale.body.replace('Total credit','Total proceeds')})]),[sold]);
});
test('the minute on an expanded native card has local time and no invented broker ID',async()=>{
  const stamp=new Date(expected.filledAt);
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',
    hour:'numeric',minute:'2-digit',hour12:true}).formatToParts(stamp).map(p=>[p.type,p.value]));
  const date=parts.month+' '+parts.day+', '+parts.year;
  const body=details.replace('Submitted\nDec 8, 2026','Time in force\nGood til date\nSubmitted\n'+date)
    .replace('Dec 8, 2026 at 6:05:23 PM MST',date+' at '+parts.hour+':'+parts.minute+' '+parts.dayPeriod)
    .replace('Order ID\nsynthetic-order','Futures and event contracts disclosure');
  const native=()=>card({title:header.replace('Dec 8','17h'),body});
  assert.deepEqual(read([native()]),[{...expected,brokerOrderId:null,filledAt:Date.parse('2026-12-09T01:05Z')}]);
  assert.deepEqual(read([card({body:details.replace('6:05:23','6:05:00')})]),
    [{...expected,exactMinute:true,filledAt:Date.parse('2026-12-09T01:05Z')}]);
  const duplicate=await bridge([native(),native()]).request();
  assert.deepEqual(duplicate.historicalFills,[]);
  assert.equal(duplicate.historyPage.unverified,2);
});
test('zero payout is explicit settlement evidence and never inferred from a closed market',()=>{
  const settled=details.replace('Order status\nFilled','Order status\nSettled');
  const withPayout=settled.replace('View Event','Net payout\n$0.00\nView Event');
  assert.deepEqual(read([card({body:withPayout})]),[{...expected,status:'SETTLED',netPayoutCents:0}]);
  assert.deepEqual(read([card({body:settled})]),[{...expected,status:'SETTLED'}]);
  for(const change of [withPayout.replace('Settled','Filled'),withPayout.replace('$0.00','$1.01'),
    withPayout.replace('$0.00','N/A'),withPayout.replace('$0.00','$1.00\nNet payout\n$0.00')])
    assert.deepEqual(read([card({body:change})]),[]);
  assert.deepEqual(read([card({body:withPayout})],expected.filledAt+1000),[]);
});
test('History backfill requires one complete visible contract and a unique order on the event-contracts page',()=>{
  assert.deepEqual(read([card()]),[expected]);
  for(const href of [url.replace('eventContracts','options'),url+'&type=eventContracts',url.replace('robinhood','example')])
    assert.deepEqual(read([card()],observedAt,href),[]);
  for(const href of ['/account/history','https://other.test/events/synthetic','https://other@robinhood.com/events/synthetic'])
    assert.deepEqual(read([card({href})]),[]);
  assert.deepEqual(read([card(),card({body:details.replace('6:05:23','6:04:23')})]),[]);
  assert.deepEqual(read([Object.assign(card(),{checkVisibility:()=>false})]),[]);
  assert.deepEqual(read([card({expanded:false})]),[]);
  for(const [before,after] of [['345.10','345.11'],['bitcoin','ether'],['8:15PM','8:30PM'],['EST','EDT'],
    ['1 of 1','1 of 2'],['Order status\nFilled','Order status\nPending'],['$0.02','$0.03'],['$0.39','$0.40'],
    ['$0.40','$0.38'],['$0.41','unknown'],['synthetic-order','a b'],['Order ID','Order number\nanother\nOrder ID'],
    ['Submitted','Side\nYes\nSubmitted'],['Submitted','Action\nSell\nSubmitted'],['Submitted','Quantity\n2\nSubmitted'],
    ['Submitted','Remaining quantity\n1\nSubmitted'],['Commission and fees','Total fees\n$0.02\nCommission and fees'],
    ['Filled\nDec 8','Missing\nDec 8'],['6:05:23','6:15:00'],['6:05:23','6:05:60'],['MST','MDT'],
    ['Submitted\nDec 8','Submitted\nDec 7'],['2026 at','2025 at']])
    assert.deepEqual(read([card({body:details.replace(before,after)})]),[],after);
});
test('a 14-day window is inclusive and rejects future, stale, and ambiguous clock labels',()=>{
  const last=expected.filledAt+14*86400000;
  assert.deepEqual(read([card()],last),[expected]);
  for(const now of [NaN,last+1,expected.filledAt-1])assert.deepEqual(read([card()],now),[]);
  const body=details.replace('Dec 8 - 8:00PM EST to 8:15PM EST','Nov 1 - 1:45AM EDT to 1:00AM EST')
    .replaceAll('Dec 8, 2026','Nov 1, 2026').replace('6:05:23 PM MST','1:47 AM EDT');
  const now=Date.parse('2026-11-02T00:00Z');
  assert.equal(read([card({body})],now)[0].filledAt,Date.parse('2026-11-01T05:47Z'));
  for(const zone of ['ET','EST'])assert.deepEqual(read([card({body:body.replace('AM EDT\n','AM '+zone+'\n')})],now),[]);
});
const automatic={expandHistorical:true,historyCursor:0};
test('a bounded dedicated request rotates the rendered cards without following a pagination link',async()=>{
  const first=card({expanded:false}),second=card({...sale,expanded:false});
  const more={innerText:'Load more',getClientRects:()=>[1],click:()=>assert.fail('navigated')};
  const fixture=bridge([first,second],[more]);
  const a=await fixture.request(automatic);
  assert.deepEqual(a.historicalFills,[expected]);
  assert.deepEqual(a.historyPage,{nextCursor:1,hasMore:true,unverified:0,reachedCutoff:false,complete:false,pagination:'rendered'});
  assert.equal(first.getAttribute('aria-expanded'),'false');
  assert.equal(first.clicks,2);
  assert.equal(second.clicks,0);
  const b=await fixture.request({...automatic,historyCursor:a.historyPage.nextCursor});
  assert.deepEqual(b.historicalFills,[sold]);
  assert.deepEqual(b.historyPage,{nextCursor:null,hasMore:true,unverified:0,reachedCutoff:false,complete:false,pagination:'incomplete'});
  assert.equal(first.clicks,2);
  assert.equal(second.clicks,2);
});
test('unsafe, touched, non-worker and active pages never get new disclosures',async()=>{
  for(const change of [f=>f.document.visibilityState='visible',f=>f.document.readyState='loading',
    f=>f.userActivation.hasBeenActive=true,f=>f.listeners.wheel({isTrusted:true}),f=>f.document.hasFocus=()=>true,
    f=>f.location.href=url+'&page=2']){
    const button=card({expanded:false}),f=bridge([button]);
    change(f);
    assert.deepEqual((await f.request(automatic)).historicalFills,[]);
    assert.equal(button.clicks,0);
  }
  for(const button of [card({expanded:false,unsafe:true}),Object.assign(card({expanded:false}),{form:{}}),
    card({expanded:false,title:header.replace('Limit Buy','Review order')})]){
    assert.deepEqual((await bridge([button]).request(automatic)).historicalFills,[]);
    assert.equal(button.clicks,0);
  }
  const button=card({expanded:false}),f=bridge([button]);
  for(const sender of [{id:'fixture',tab:{id:1}},{id:'fixture',frameId:0},{id:'fixture',url:'chrome-extension://fixture/popup.html'}])
    assert.deepEqual((await f.request(automatic,sender)).historicalFills,[]);
  for(const change of [{historyCursor:-1},{historyCursor:'0'},{orderIds:['extra']},{expandHistorical:1}])
    assert.deepEqual((await f.request({...automatic,...change})).historicalFills,[]);
  assert.equal(button.clicks,0);
  assert.deepEqual((await f.request(automatic)).historicalFills,[expected]);
});
test('navigation, activation and identity changes end both capture and cleanup authority',async()=>{
  for(const change of [f=>f.location.href=url+'&page=2',f=>f.listeners.pointerdown({isTrusted:true}),
    f=>f.document.visibilityState='visible',f=>f.document.activeElement={},(_,b)=>b.innerText=sale.title]){
    const b=card({expanded:false}),f=bridge([b]),toggle=b.click.bind(b);
    b.click=()=>{toggle();change(f,b);};
    const result=await f.request(automatic);
    assert.deepEqual(result.historicalFills,[]);
    assert.equal(result.historyPage.unverified,1);
    assert.equal(b.clicks,1);
  }
});
test('only a single View Event identifies the trade alongside regulator disclosures',async()=>{
  const b=card({body:details.replace('View Event','Futures and event contracts\nCFTC\nNFA\nView Event')});
  const previous=b.parentElement.querySelectorAll;
  const link=(textContent,href)=>({textContent,getAttribute:()=>href,getClientRects:()=>[1]});
  const links=[link('CFTC','https://www.cftc.gov/'),link('NFA','https://www.nfa.futures.org/')];
  b.parentElement.querySelectorAll=key=>key==='a[href]'?[...previous(key),...links]:previous(key);
  const hints=History.confirmationHints([{...expected,roundKey:'synthetic|12345.10',createdAt:expected.filledAt}]);
  const corroborated=async()=> (await bridge([b]).request({readHistoricalFills:false,confirmations:hints})).corroborated;
  assert.deepEqual(read([b]),[expected]);
  assert.equal(await corroborated(),1);
  for(const extra of [link('View Event','/events/different'),link('CFTC','https://www.cftc.gov.example.test/')]){
    links.push(extra);
    assert.deepEqual(read([b]),[]);
    assert.equal(await corroborated(),0);
    links.pop();
  }
});
function scrollFixture(onBottom){
  const cards=[card({expanded:false})],f=bridge(cards),writes=[];
  f.document.scrollingElement={scrollHeight:1800,clientHeight:800,scrollTop:10,
    scrollTo({top}){this.scrollTop=top;writes.push(top);if(top===1000)onBottom(cards,f);}};
  return {...f,cards,writes};
}
test('only a guarded final-card request scrolls, restores and continues across appended rows',async()=>{
  const f=scrollFixture(cards=>cards.push(card({...sale,expanded:false})));
  const passive=await f.request();
  assert.equal(passive.historyPage.complete,false);
  assert.deepEqual(f.writes,[]);
  const first=await f.request(automatic);
  assert.deepEqual(first.historicalFills,[expected]);
  assert.deepEqual(first.historyPage,{pagination:'advanced',nextCursor:1,hasMore:true,complete:false,unverified:0,reachedCutoff:false});
  assert.deepEqual(f.writes,[1000,10]);
  assert.equal(f.cards[1].clicks,0);
});
test('no new rows, virtualized windows and lost authority cannot certify or advance History',async()=>{
  const stalled=scrollFixture(()=>{});
  const result=await stalled.request(automatic);
  assert.deepEqual(result.historyPage,{pagination:'incomplete',nextCursor:null,hasMore:null,complete:false,unverified:0,reachedCutoff:false});
  assert.deepEqual(stalled.writes,[1000,10]);
  const replaced=scrollFixture(cards=>cards.splice(0,1,card(sale),card()));
  assert.equal((await replaced.request(automatic)).historyPage.nextCursor,null);
  for(const change of [f=>f.document.visibilityState='visible',f=>f.listeners.wheel({isTrusted:true}),
    f=>f.location.href=url+'&page=2',f=>f.document.activeElement={}]){
    const f=scrollFixture((cards,fixture)=>{cards.push(card(sale));change(fixture);});
    const blocked=await f.request(automatic);
    assert.equal(blocked.historyPage.pagination,'blocked');
    assert.equal(blocked.historyPage.complete,false);
    assert.equal(blocked.historyPage.nextCursor,null);
    assert.deepEqual(blocked.historicalFills,[]);
    assert.deepEqual(f.writes,[1000]);
  }
});
test('a verified old fill reaches the cutoff without certifying the list or counting it as missing',async()=>{
  const old=details.replaceAll('Dec 8','Dec 1').replace('synthetic-order','older');
  const f=bridge([card({body:old,expanded:false}),card()]);
  const first=await f.request(automatic);
  assert.deepEqual(first.historicalFills,[]);
  assert.deepEqual(first.historyPage,{pagination:'rendered',nextCursor:1,hasMore:null,complete:false,unverified:0,reachedCutoff:true});
  const broken=await bridge([card({body:old.replace('$0.41','$0.45')})]).request();
  assert.equal(broken.historyPage.reachedCutoff,false);
  assert.equal(broken.historyPage.unverified,1);
  const prior=f.document.querySelectorAll;
  f.document.querySelectorAll=key=>key.includes('aria-live')?[{getClientRects:()=>[1],innerText:'End of history'}]:prior(key);
  const last=await f.request({...automatic,historyCursor:1});
  assert.deepEqual(last.historicalFills,[expected]);
  assert.deepEqual(last.historyPage,{pagination:'exhausted',nextCursor:null,hasMore:false,complete:false,unverified:0,reachedCutoff:false});
});
test('a repeated ID is counted once and conflicting siblings cannot win by cursor selection',async()=>{
  assert.deepEqual(read([card(),card()]),[expected]);
  const first=card({expanded:false}),conflict=card({body:details.replace('6:05:23','6:05:41')});
  const result=await bridge([first,conflict]).request(automatic);
  assert.deepEqual(result.historicalFills,[]);
  assert.equal(result.historyPage.unverified,1);
  const broken=card({body:details.replace('1 of 1','0 of 1')});
  assert.deepEqual(read([card(),broken]),[]);
});
const payoutTitle='$12,345.1 or above Payout\nYes · 17h\n+$1.00';
const payoutDetails=['Event','Will the price of bitcoin be above $12,345.10 at the end of time period Dec 8 - 8:00PM EST to 8:15PM EST?',
  'Settlement time','Dec 8, 2026 at 6:17 PM MST','Settlement price','$12,345.10','Quantity','1','Realized profit','$0.59',
  'Futures and event contracts disclosure','View Event'].join('\n');
const payout={sourceUrl:expected.sourceUrl,marketWindow:expected.marketWindow,side:'YES',targetCents:1234510,quantity:1,
  settledAt:Date.parse('2026-12-09T01:17Z'),settlementPriceCents:1234510,payoutCents:100,reportedGrossCents:59};
const payoutCard=(title=payoutTitle,body=payoutDetails,expanded=true)=>card({title,body,expanded});
test('an explicit payout at equality and a simultaneous loss stay separate from order fills',async()=>{
  const loss=payoutCard(payoutTitle.replace('Yes','No').replace('+$1.00','$0.00'),payoutDetails.replace('$0.59','-$0.41'));
  const result=await bridge([card(),payoutCard(),loss]).request();
  assert.deepEqual(result.historicalFills,[expected]);
  assert.deepEqual(result.historicalPayouts,[payout,{...payout,side:'NO',payoutCents:0,reportedGrossCents:-41}]);
  assert.equal(result.historyPage.unverified,0);
  assert.deepEqual(read([payoutCard(),loss]),[]);
});
test('guarded pagination opens and restores one payout, then continues to the next order',async()=>{
  const title=payoutTitle.replace('Yes','No').replace('+$1.00','+$2.00');
  const body=payoutDetails.replace('Settlement price\n$12,345.10','Settlement price\n$12,345.09').replace('Quantity\n1','Quantity\n2');
  const b=payoutCard(title,body,false),f=bridge([b,card({expanded:false})]);
  assert.deepEqual((await f.request()).historicalPayouts,[]);
  assert.equal(b.clicks,0);
  const result=await f.request(automatic);
  assert.deepEqual(result.historicalPayouts,[{...payout,side:'NO',settlementPriceCents:1234509,quantity:2,payoutCents:200}]);
  assert.deepEqual(result.historicalFills,[]);
  assert.equal(result.historyPage.nextCursor,1);
  assert.equal(b.getAttribute('aria-expanded'),'false');
  assert.equal(b.clicks,2);
  const next=await f.request({...automatic,historyCursor:result.historyPage.nextCursor});
  assert.deepEqual(next.historicalPayouts,[]);
  assert.deepEqual(next.historicalFills,[expected]);
});
test('a payout binds the year and the Eastern quarter-hour to settlement across midnight',async()=>{
  const body=payoutDetails.replace('Dec 8 - 8:00PM EST to 8:15PM EST','Dec 31 - 11:45PM EST to 12:00AM EST')
    .replace('Dec 8, 2026 at 6:17 PM MST','Jan 1, 2027 at 12:04 AM EST');
  const now=Date.parse('2027-01-02T00:00Z');
  const result=await bridge([payoutCard(payoutTitle,body)],[],now).request();
  assert.deepEqual(result.historicalPayouts,[{...payout,settledAt:Date.parse('2027-01-01T05:04Z'),
    marketWindow:{start:'2027-01-01T04:45:00.000Z',end:'2027-01-01T05:00:00.000Z'}}]);
  const local=new Date(payout.settledAt);
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',
    hour:'numeric',minute:'2-digit',hour12:true}).formatToParts(local).map(p=>[p.type,p.value]));
  const label=parts.month+' '+parts.day+', '+parts.year+' at '+parts.hour+':'+parts.minute+' '+parts.dayPeriod;
  const localBody=payoutDetails.replace('Dec 8, 2026 at 6:17 PM MST',label);
  assert.deepEqual((await bridge([payoutCard(payoutTitle,localBody)]).request()).historicalPayouts,[payout]);
});
test('payout attribution rejects wrong prices, payout amounts, times, ambiguous duplicates and non-payout details',async()=>{
  const malformed=[
    payoutCard(payoutTitle.replace('Yes','No')),payoutCard(payoutTitle.replace('+$1.00','+$0.01')),
    payoutCard(payoutTitle.replace('+$1.00','+$0.00')),payoutCard(payoutTitle,details),
    ...[['345.10','345.11'],['Settlement price\n$12,345.10','Settlement price\n$12,345.09'],
      ['6:17','6:14'],['8:00PM','8:05PM'],['8:15PM','8:30PM'],['EST','EDT'],['Dec 8 -','Dec 9 -'],
      ['Quantity\n1','Quantity\n0'],['Quantity\n1','Quantity\n2'],['Settlement price','Settlement price\n$15.00\nSettlement price'],
      ['Realized profit','Unavailable'],['$0.59','N/A'],['2026 at','2027 at']]
      .map(([before,after])=>payoutCard(payoutTitle,payoutDetails.replace(before,after)))
  ];
  for(const b of malformed)assert.deepEqual((await bridge([b]).request()).historicalPayouts,[]);
  const duplicate=await bridge([payoutCard(),payoutCard()]).request();
  assert.deepEqual(duplicate.historicalPayouts,[]);
  assert.equal(duplicate.historyPage.unverified,2);
  assert.deepEqual((await bridge([payoutCard()]).request()).historicalPayouts,[payout]);
});
test('opposing sides must agree on a single settlement price even when each amount independently matches',async()=>{
  const lower=payoutDetails.replace('Settlement price\n$12,345.10','Settlement price\n$12,345.09');
  const below=payoutCard(payoutTitle.replace('Yes','No'),lower);
  const conflicting=await bridge([payoutCard(),below]).request();
  assert.deepEqual(conflicting.historicalPayouts,[]);
  assert.equal(conflicting.historyPage.unverified,2);
  assert.deepEqual((await bridge([below]).request()).historicalPayouts,
    [{...payout,side:'NO',settlementPriceCents:1234509}]);
});
test('the settlement clock and both event labels must agree across a daylight-saving change',async()=>{
  for(const [window,stamp,start] of [
    ['Nov 1 - 1:45AM EDT to 1:00AM EST','Nov 1, 2026 at 1:02 AM EST','2026-11-01T05:45Z'],
    ['Mar 8 - 1:45AM EST to 3:00AM EDT','Mar 8, 2026 at 3:02 AM EDT','2026-03-08T06:45Z']
  ]){
    const body=payoutDetails.replace('Dec 8 - 8:00PM EST to 8:15PM EST',window)
      .replace('Dec 8, 2026 at 6:17 PM MST',stamp);
    const now=Date.parse(start)+3600000;
    const result=await bridge([payoutCard(payoutTitle,body)],[],now).request();
    assert.equal(result.historicalPayouts[0].marketWindow.start,new Date(start).toISOString());
    assert.equal(result.historicalPayouts[0].settledAt,Date.parse(start)+17*60000);
    const invalid=body.replace(stamp,stamp.replace(' EST',' ET').replace(' EDT',' EST'));
    assert.deepEqual((await bridge([payoutCard(payoutTitle,invalid)],[],now).request()).historicalPayouts,[]);
  }
});
test('offline text evidence yields the same fill, sale or payout without a document',()=>{
  const event=Object.freeze(['/events/synthetic']);
  const input=Object.freeze({header,body:details,event});
  assert.deepEqual(History.parseHistoricalEvidence(input,observedAt),expected);
  assert.deepEqual(History.parseHistoricalEvidence({...input,body:header+'\n'+details,event:[expected.sourceUrl]},observedAt),expected);
  assert.deepEqual(History.parseHistoricalEvidence({header:sale.title,body:sale.body,event},observedAt),sold);
  assert.deepEqual(History.parseHistoricalEvidence({header:payoutTitle,body:payoutDetails,event},observedAt),payout);
  assert.deepEqual(History.parseHistoricalEvidence({...input,body:details.replace('Order ID\nsynthetic-order\n','')},observedAt),
    {...expected,brokerOrderId:null});
});
test('offline text evidence rejects ambiguous links, mismatched cards, invalid clocks and incomplete fields',()=>{
  const evidence={header,body:details,event:['/events/synthetic']};
  const parse=(input,at=observedAt)=>History.parseHistoricalEvidence(input,at);
  assert.deepEqual(parse(evidence),expected);
  for(const event of [null,[],[null],['/events/a','/events/a'],['/events/a','/events/b'],'/events/synthetic',
    ['https://example.test/events/synthetic'],['https://user@robinhood.com/events/a'],['/events/a/../b'],
    ['//robinhood.com/events/synthetic'],['/events/synthetic?tab=1'],['/events/synthetic#fragment']])
    assert.equal(parse({...evidence,event}),null);
  for(const input of [null,{},false,{...evidence,body:null},{...evidence,header:[]},
    {...evidence,body:header.replace('No ·','Yes ·')+'\n'+details},{...evidence,body:details.replace('$0.41','$0.40')},
    {...evidence,header:payoutTitle},{...evidence,header:header.replace('Limit Buy','Limit Sell')}])
    assert.equal(parse(input),null);
  for(const at of [null,NaN,Infinity,expected.filledAt-1,expected.filledAt+14*86400000+1])
    assert.equal(parse(evidence,at),null);
});
const contractId='12345678-abcd-4ef0-b123-123456789abc';
const orderLink='/events/synthetic?source=event_contract_order&contract='+contractId;
const payoutLink=orderLink.replace('_order','_payout');
const parseText=(heading,body,href)=>History.parseHistoricalEvidence({header:heading,body,event:[href]},observedAt);
const paid=payoutDetails.replace('Settlement price\n$12,345.10','Settlement price\n$1.00');
const lost=paid.replace('Settlement price\n$1.00','Settlement price\n$0.00').replace('Realized profit\n$0.59','Realized loss\n$0.41');
const lossTitle=payoutTitle.replace('Yes','No').replace('+$1.00','+$0.00');
test('canonical event links bind contract and source to order or payout in text and the bridge',async()=>{
  assert.deepEqual(parseText(header,details,orderLink),{...expected,contractId});
  const full='https://robinhood.com'+payoutLink;
  assert.deepEqual(parseText(payoutTitle,payoutDetails,full),{...payout,contractId,reportedGrossCents:59});
  const result=await bridge([card({href:orderLink}),card({title:payoutTitle,body:payoutDetails,href:full})]).request();
  assert.deepEqual(result.historicalFills,[{...expected,contractId}]);
  assert.deepEqual(result.historicalPayouts,[{...payout,contractId,reportedGrossCents:59}]);
  for(const href of [payoutLink,orderLink+'&x=1',orderLink+'#',orderLink.replace('source','Source'),
    orderLink.replace('&contract','&source=event_contract_order&contract'),orderLink.replace('1234','x1234'),
    orderLink.replace(contractId,'bad'),orderLink.replace('?source=event_contract_order&contract='+contractId,
      '?contract='+contractId+'&source=event_contract_order'),orderLink.replace('contract=','contract=%20')]){
    assert.equal(parseText(header,details,href),null);
    assert.deepEqual(read([card({href})]),[]);
  }
  assert.equal(parseText(payoutTitle,payoutDetails,orderLink),null);
});
test('per-contract settlement is distinct from the instrument price and reports signed gross',async()=>{
  const win={...payout,contractId,settlementPriceCents:100,reportedGrossCents:59};
  const loss={...payout,contractId,side:'NO',settlementPriceCents:0,reportedGrossCents:-41,payoutCents:0};
  assert.deepEqual(parseText(payoutTitle,paid,payoutLink),win);
  assert.deepEqual(parseText(lossTitle,lost,payoutLink),loss);
  const result=await bridge([card({title:payoutTitle,body:paid,href:payoutLink}),
    card({title:lossTitle,body:lost,href:payoutLink})]).request();
  assert.deepEqual(result.historicalPayouts,[win,loss]);
  assert.deepEqual(parseText(payoutTitle.replace('+$1.00','+$3.00'),paid.replace('Quantity\n1','Quantity\n3'),payoutLink),
    {...win,quantity:3,payoutCents:300});
  for(const body of [lost,paid.replace('$1.00','$0.99'),paid.replace('Quantity\n1','Quantity\n2'),
    paid.replace('$0.59','-$0.59'),paid.replace('View Event','Realized loss\n$0.41\nView Event')])
    assert.equal(parseText(payoutTitle,body,payoutLink),null);
});
test('fractional prices and fees reconcile only at exact hundredths of cents in historical evidence',async()=>{
  const title=header.replace('39.00¢','39.55¢');
  const body=details.replace('$0.39','$0.3955').replace('$0.02','$0.0145');
  const fill={...expected,contractId,priceCents:39.55,feeCents:1.45};
  assert.deepEqual(parseText(title,body,orderLink),fill);
  assert.deepEqual(parseText(title.replace('39.55','39.50'),body.replace('$0.3955','$0.395').replace('$0.0145','$0.015'),orderLink),
    {...fill,priceCents:39.5,feeCents:1.5});
  const hints=History.confirmationHints([{...expected,priceCents:null,roundKey:'synthetic|12345.10',createdAt:expected.filledAt}]);
  const fixture=bridge([card({title,body,href:orderLink})]);
  assert.deepEqual((await fixture.request()).historicalFills,[fill]);
  assert.equal((await fixture.request({readHistoricalFills:false,confirmations:hints})).corroborated,0);
  for(const bad of [body.replace('$0.3955','$0.3956'),body.replace('$0.0145','$0.0144'),body.replace('$0.0145','$0.01450'),
    body.replace('$0.41','$0.4100'),body.replace('$0.3955','39.55¢'),body.replace('$0.0145','1.45¢')])
    assert.equal(parseText(title,bad,orderLink),null);
});
test('underlying settlement prices must agree with the sign and bounds of realized gross',()=>{
  const legacyLoss=payoutDetails.replace('Realized profit\n$0.59','Realized loss\n$0.41');
  for(const href of [payoutLink,'/events/synthetic']){
    assert.equal(parseText(payoutTitle,legacyLoss,href),null);
    assert.equal(parseText(lossTitle,payoutDetails,href),null);
    for(const invalid of ['-$0.59','$1.01','$0.00'])
      assert.equal(parseText(payoutTitle,payoutDetails.replace('$0.59',invalid),href),null);
    assert.equal(parseText(lossTitle,legacyLoss.replace('$0.41','$1.01'),href),null);
    assert.equal(parseText(lossTitle,legacyLoss.replace('$0.41','+$0.41'),href),null);
    assert.equal(parseText(payoutTitle,paid.replace('Realized profit','Realized loss'),href),null);
    assert.equal(parseText(lossTitle,lost.replace('Realized loss','Realized profit'),href),null);
  }
  const loss={...payout,side:'NO',payoutCents:0,reportedGrossCents:-41};
  assert.deepEqual(parseText(lossTitle,legacyLoss,payoutLink),{...loss,contractId,reportedGrossCents:-41});
  assert.deepEqual(parseText(lossTitle,legacyLoss,'/events/synthetic'),loss);
});
test('a bare event link cannot hide a conflicting reported result',async()=>{
  const api=require('../extension/own-execution.js');
  const saleFree=card({title:header.replace('No','Yes'),body:details});
  const summary=async amount=>{
    const payout=payoutCard(payoutTitle,payoutDetails.replace('$0.59',amount));
    const {historicalFills,historicalPayouts}=await bridge([saleFree,payout]).request();
    const rows=api.mergePredictActivity(null,{ledgerId:'fixture',profileScope:'fixture',observedAt,historicalFills,historicalPayouts});
    return api.predictActivitySummary(rows,observedAt);
  };
  const held=await summary('$0.01');
  assert.equal(held.ambiguous,1);assert.equal(held.wins,0);assert.equal(held.netCents,null);
  const matched=await summary('$0.61');
  assert.equal(matched.wins,1);assert.equal(matched.netCents,59);
});
test('malformed trades remain unverified and never open, while cancellations and transfers stay excluded',async()=>{
  const malformed=card({expanded:false,title:header.replace('1 contract','2 contracts')});
  const cancelled=card({expanded:false,title:'$12,345.1 or above Limit Buy\nNo · 17h\nCanceled'});
  const transfer=card({expanded:false,title:'Transfer to account\n17h\n+$1.00'});
  const f=bridge([cancelled,transfer,malformed,card()]);
  const passive=await f.request();
  assert.deepEqual(passive.historicalFills,[expected]);
  assert.equal(passive.historyPage.unverified,1);
  const first=await f.request(automatic);
  assert.equal(first.historyPage.unverified,1);
  assert.equal(first.historyPage.nextCursor,1);
  assert.deepEqual(first.historicalFills,[]);
  assert.equal(malformed.clicks+cancelled.clicks+transfer.clicks,0);
  assert.deepEqual((await f.request({...automatic,historyCursor:1})).historicalFills,[expected]);
});
test('the split regulatory footer is recognized only as an exact trailing sequence',async()=>{
  const footer=['Futures, options on futures, and cleared swaps trading is offered through Robinhood Derivatives, LLC, a registered futures commission merchant with the ',
    'CFTC',' and ','NFA',' Member.','View Event'].join('\n');
  const body=paid.replace('Futures and event contracts disclosure\nView Event',footer);
  const win={...payout,contractId,settlementPriceCents:100,reportedGrossCents:59};
  assert.deepEqual(parseText(payoutTitle,body,payoutLink),win);
  assert.deepEqual(parseText(header,details.replace('View Event',footer),orderLink),{...expected,contractId});
  const result=await bridge([card({title:payoutTitle,body,href:payoutLink})]).request();
  assert.deepEqual(result.historicalPayouts,[win]);
  for(const change of [footer.replace('CFTC','NFA'),footer.replace(' and ',' or '),footer.replace('Member.','Member'),
    footer.replace(' Member.\n',''),footer.replace('View Event','Quantity\n2\nView Event'),footer+'\nOther\nDetails']){
    assert.equal(parseText(payoutTitle,body.replace(footer,change),payoutLink),null);
    assert.equal(parseText(header,details.replace('View Event',change),orderLink),null);
  }
});
test('an older fill in the cutoff quarter reports its exact start without retaining the fill',async()=>{
  const now=expected.filledAt+14*86400000+1;
  const older=await bridge([card()],[],now).request(automatic);
  assert.deepEqual(older.historicalFills,[]);
  assert.equal(older.historyPage.cutoffQuarter,Date.parse('2026-12-09T01:00:00Z'));
  assert.equal(older.historyPage.reachedCutoff,true);
  assert.equal(older.historyPage.unverified,0);
  const earlier=await bridge([card()],[],Date.parse('2026-12-23T01:15Z')).request();
  assert.equal(Object.hasOwn(earlier.historyPage,'cutoffQuarter'),false);
  const exact=await bridge([card()],[],now-1).request();
  assert.deepEqual(exact.historicalFills,[expected]);
  assert.equal(Object.hasOwn(exact.historyPage,'cutoffQuarter'),false);
  const oldPayout=await bridge([payoutCard()],[],payout.settledAt+14*86400000+1).request();
  assert.equal(Object.hasOwn(oldPayout.historyPage,'cutoffQuarter'),false);
});

function delayed(render){
  let elapsed=0;
  return (fn,ms)=>queueMicrotask(()=>{
    elapsed+=ms;
    if(elapsed>=650)render();
    fn();
  });
}
function markEnd(f){
  const prior=f.document.querySelectorAll;
  f.document.querySelectorAll=key=>key.includes('aria-live')?[{getClientRects:()=>[1],innerText:'End of history'}]:prior(key);
}
test('late detail fields and links on a hidden page recover the same verified buy, sale and zero payout',async()=>{
  const loss=payoutCard(payoutTitle.replace('Yes','No').replace('+$1.00','$0.00'),payoutDetails.replace('$0.59','-$0.41'),false);
  for(const [button,record] of [[card({expanded:false}),expected],[card({...sale,expanded:false}),sold],
    [loss,{...payout,side:'NO',payoutCents:0,reportedGrossCents:-41}]]){
    let ready=false;
    const row=button.parentElement,query=row.querySelectorAll;
    row.querySelectorAll=key=>key==='a[href]'&&!ready?[]:query(key);
    const f=bridge([button],[],observedAt,delayed(()=>{ready=true;}));
    const r=await f.request(automatic);
    assert.deepEqual([...r.historicalFills,...r.historicalPayouts],[record]);
    assert.equal(r.historyPage.unverified,0);
    assert.equal(button.clicks,2);
  }
});
test('rows appended during disclosure take precedence over a newly visible end marker',async()=>{
  const first=card({expanded:false}),cards=[first],f=bridge(cards),toggle=first.click.bind(first);
  first.click=()=>{toggle();if(first.clicks===1){cards.push(card(sale));markEnd(f);}};
  const r=await f.request(automatic);
  assert.equal(r.historyPage.nextCursor,1);
  const next=await f.request({...automatic,historyCursor:1,previousHistoryRequest:'test'});
  assert.deepEqual(next.historicalFills,[sold]);
  assert.equal(next.historyPage.pagination,'exhausted');
});
test('a replaced or prepended prefix invalidates an in-flight cursor before another disclosure',async()=>{
  for(const prepend of [true,false]){
    const second=card({...sale,expanded:false}),cards=[card(),second],f=bridge(cards);
    assert.equal((await f.request(automatic)).historyPage.nextCursor,1);
    cards.splice(0,prepend?0:1,card());
    markEnd(f);
    const r=await f.request({...automatic,historyCursor:1,previousHistoryRequest:'test'});
    assert.equal(r.historyPage.pagination,'changed');
    assert.deepEqual(r.historicalFills,[]);
    assert.equal(second.clicks,0);
  }
});
test('an initially empty list and an already scrolled list wait for delayed cards',async()=>{
  for(const empty of [false,true]){
    const cards=empty?[]:[card({expanded:false})];
    const f=bridge(cards,[],observedAt,delayed(()=>cards.push(card({...sale,expanded:false}))));
    f.document.scrollingElement={scrollHeight:900,clientHeight:800,scrollTop:100,scrollTo(){assert.fail('already at bottom');}};
    const r=await f.request(automatic);
    assert.deepEqual(r.historicalFills,empty?[sold]:[expected]);
    if(!empty)assert.equal(r.historyPage.nextCursor,1);
  }
});
test('only the extended dedicated scan returns verified pre-cutoff evidence',async()=>{
  const now=observedAt+7*86400000;
  for(const [button,expectedRow] of [[card({expanded:false}),expected],[card({...sale,expanded:false}),sold],
    [payoutCard(payoutTitle,payoutDetails,false),payout]]){
    const f=bridge([button],[],now);
    const r=await f.request({...automatic,includeOlder:true});
    assert.deepEqual([...r.historicalFills,...r.historicalPayouts],[expectedRow]);
    assert.equal(r.historyPage.reachedCutoff,true);
    const narrow=await f.request(automatic);
    assert.deepEqual([...narrow.historicalFills,...narrow.historicalPayouts],[]);
  }
});
test('a late page gets one bounded follow-up without reopening or double-counting the last fill',async()=>{
  for(const loaded of [false,true]){
    const first=card({expanded:false}),cards=[first];
    const f=bridge(cards,[],observedAt,delayed(()=>{if(loaded)cards.push(card(sale));}));
    const r=await f.request({...automatic,includeOlder:true});
    assert.deepEqual(r.historicalFills,[expected]);
    assert.equal(r.historyPage.pagination,'waiting');
    const next=await f.request({...automatic,includeOlder:true,historyCursor:1,previousHistoryRequest:'test'});
    assert.deepEqual(next.historicalFills,loaded?[sold]:[]);
    if(!loaded){
      assert.equal(next.historyPage.pagination,'incomplete');
      assert.equal(next.historyPage.nextCursor,null);
    }
    assert.equal(first.clicks,2);
  }
});
test('a late append after the bounded wait resumes without replaying the prefix',async()=>{
  const first=card({expanded:false}),cards=[first],f=bridge(cards,[],observedAt,delayed(()=>{}));
  const initial=await f.request({...automatic,includeOlder:true,requestId:'first'});
  assert.equal(initial.historyPage.pagination,'waiting');
  const stalled=await f.request({...automatic,includeOlder:true,requestId:'wait',historyCursor:1,previousHistoryRequest:'first'});
  assert.equal(stalled.historyPage.pagination,'incomplete');
  cards.push(card({...sale,expanded:false}));
  markEnd(f);
  const late=await f.request({...automatic,includeOlder:true,requestId:'retry',historyCursor:1,previousHistoryRequest:'wait'});
  assert.deepEqual(late.historicalFills,[sold]);
  assert.equal(late.historyPage.pagination,'exhausted');
  assert.equal(first.clicks,2);
});
test('a virtualized tail cannot become a new first page just because it shows an end marker',async()=>{
  const first=card({expanded:false}),tail=card({...sale,expanded:false});
  const f=scrollFixture((cards,fixture)=>{cards.splice(0,1,tail);markEnd(fixture);});
  f.cards[0]=first;
  const r=await f.request({...automatic,includeOlder:true});
  assert.equal(r.historyPage.pagination,'incomplete');
  assert.equal(r.historyPage.reachedCutoff,false);
  assert.deepEqual(r.historicalFills,[expected]);
  assert.equal(tail.clicks,0);
  const retry=await f.request({...automatic,includeOlder:true});
  assert.equal(retry.historyPage.pagination,'incomplete');
  assert.equal(tail.clicks,0);
  f.cards.unshift(first);
  const restored=await f.request({...automatic,includeOlder:true});
  assert.equal(restored.historyPage.nextCursor,1);
});
