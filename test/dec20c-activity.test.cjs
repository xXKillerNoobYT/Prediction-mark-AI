'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {mergePredictActivity:merge,predictActivitySummary:summary,predictActivityReport:report}=require('../extension/own-execution.js');
const scope={ledgerId:'local',profileScope:'scope'};
const base=Date.parse('2026-12-19T23:00:00Z'),now=base+86400000,quarter=900000,days14=14*86400000;
function market(n=0,side='YES'){
  const start=base+n*quarter;
  return {sourceUrl:'https://robinhood.com/events/synthetic-'+n,side,targetCents:1234510,quantity:1,
    marketWindow:{start:new Date(start).toISOString(),end:new Date(start+quarter).toISOString()}};
}
function buy(n=0,side='YES'){
  return {...market(n,side),brokerOrderId:null,filledAt:base+n*quarter+60000,action:'BUY',filledQuantity:1,
    limitCents:40,priceCents:39,feeCents:2,debitCents:41,creditCents:null,status:'FILLED',netPayoutCents:null};
}
function sale(n=0){
  return {...buy(n),action:'SELL',limitCents:38,debitCents:null,creditCents:37,filledAt:base+n*quarter+120000};
}
function payout(n=0,side='YES',price=1234510,amount=100){
  return {...market(n,side),settledAt:base+(n+1)*quarter+5000,settlementPriceCents:price,payoutCents:amount};
}
const packet=(historicalFills=[],historicalPayouts=[],observedAt=now)=>({...scope,historicalFills,historicalPayouts,observedAt});
const empty={buys:0,sells:0,wins:0,losses:0,pending:0,conflicts:0,oldestAt:null,actualRate:null,
  pairedPayouts:0,pairedSells:0,netCents:null,ambiguous:0};
const contractId='ad460336-81f8-4e53-858e-d4f2a52acdf9';

function timedBuy(n,elapsed,side='YES'){
  return {...buy(n,side),filledAt:base+n*quarter+elapsed,...(elapsed%60000===0?{exactMinute:true}:{})};
}
function intervals(saved,at=now){
  return report(saved,at,at,{complete:true}).intervals;
}
test('half-minute boundaries include exact open and last millisecond but exclude imprecise or out-of-window times',()=>{
  const fills=[timedBuy(0,0),timedBuy(1,29999),timedBuy(2,30000),timedBuy(3,60000),timedBuy(4,899999),buy(5)];
  const saved=merge(null,packet(fills));
  const result=intervals(saved);
  assert.equal(result.rows.length,30);
  assert.equal(result.unassigned,1);
  assert.deepEqual(result.rows.filter(row=>row.entries).map(row=>[row.index,row.entries]),[[0,2],[1,1],[2,1],[29,1]]);
  assert.equal(result.rows[0].pending,2);
  assert.equal(result.rows[0].netCents,null);
  assert.equal(result.rows[0].payoutAverageNetCents,null);
  assert.equal(merge(null,packet([timedBuy(0,quarter)])),null);
  const precise=merge(saved,packet([timedBuy(5,95000)]));
  assert.equal(intervals(precise).rows[3].entries,1);
  assert.equal(intervals(precise).unassigned,0);
});
test('an exact :00 fill cannot drift across buckets and can precede a same-minute sale',()=>{
  const initial={...timedBuy(0,0),brokerOrderId:'exact-zero'};
  const changed={...timedBuy(0,40000),brokerOrderId:'exact-zero'};
  for(const [first,next] of [[initial,changed],[changed,initial]]){
    const prior=merge(null,packet([first],[payout()]));
    const conflict=merge(prior,packet([next]));
    assert.deepEqual(conflict.conflicts,[{start:base,kind:'fill'}]);
    assert.equal(report(conflict,now).latest.settled,0);
    assert.equal(intervals(conflict).rows.some(row=>row.sample),false);
  }
  const closed=merge(null,packet([initial,{...sale(),filledAt:base+40000}]));
  assert.equal(intervals(closed).rows[0].sales,1);
  assert.equal(intervals(closed).rows[0].netCents,-4);
  assert.equal(report(closed,now).latest.settled,0);
});
test('minute precision excludes 13 fills from every half-minute without removing their matched payouts',()=>{
  const fills=Array.from({length:13},(_,i)=>buy(i));
  const saved=merge(null,packet(fills,fills.map((_,i)=>payout(i))));
  const view=report(saved,now,now,{complete:true});
  assert.equal(view.intervals.unassigned,13);
  assert.equal(view.recent.pairedPayouts,13);
  assert.equal(view.latest.wins,13);
  assert.equal(view.intervals.rows.every(row=>row.entries===0&&row.preview.verified===0),true);
  const confirmed=merge(saved,packet([timedBuy(0,60000),timedBuy(1,90000)]));
  const restored=intervals(JSON.parse(JSON.stringify(confirmed)));
  assert.equal(restored.unassigned,11);
  assert.equal(restored.rows[2].preview.verified,1);
  assert.equal(restored.rows[3].preview.verified,1);
  assert.equal(report(confirmed,now).latest.settled,13);
});
test('interval estimate rolls at 100 verified payouts independently of latest entries and survives restart',()=>{
  const at=base+104*quarter;
  const entries=Array.from({length:101},(_,i)=>timedBuy(i,1000));
  const paid=entries.map((_,i)=>i?payout(i):payout(i,'YES',0,0));
  for(const [n,simulated,payoutProbability] of [
    [0,30,.5],[1,30,15/31],[29,30,43/59],[30,30,44/60],[69,30,83/99],[70,30,.84],
    [71,29,.845],[90,10,.94],[99,1,.985],[100,0,.99],[101,0,1]
  ]){
    const batch=packet([...entries.slice(0,n),timedBuy(101,899999)],[...paid.slice(0,n),payout(101)],at);
    const saved=merge(null,batch);
    const {rows}=intervals(merge(JSON.parse(JSON.stringify(saved)),batch),at);
    const first=rows[0],verified=Math.min(100,n);
    assert.equal(first.entries,verified);
    assert.equal(first.sample,verified);
    assert.equal(first.losses,n&&n<=100?1:0);
    assert.equal(first.netCents,n===0?null:n===101?5900:n*59-100);
    assert.deepEqual(first.preview,{verified,simulated,payoutProbability});
    assert.equal(saved.fills.length,n+1);
    assert.equal(saved.payouts.length,n+1);
    assert.equal(rows[29].entries,1);
    assert.equal(rows[29].wins,1);
    assert.equal(rows[29].netCents,59);
    assert.equal(JSON.stringify(saved).includes('simulated'),false);
  }
  const pending=merge(null,packet(entries,paid.slice(0,100),at));
  const row=intervals(pending,at).rows[0];
  assert.equal(row.pending,1);assert.equal(row.sample,99);assert.equal(row.losses,0);
  assert.deepEqual(row.preview,{verified:100,simulated:0,payoutProbability:.99});
  const resolved=merge(pending,packet([],[paid[100]],at));
  assert.equal(intervals(resolved,at).rows[0].wins,100);
  const corrected=intervals(merge(resolved,packet([],[payout(100,'YES',0,0)],at)),at).rows[0];
  assert.equal(corrected.sample,99);assert.equal(corrected.ambiguous,1);
  assert.deepEqual(corrected.preview,{verified:100,simulated:0,payoutProbability:.99});
  assert.equal(corrected.losses,0);
});
test('interval totals count one final order with combined fills, net actual costs and separate sales and side/price groups',()=>{
  const combined={...timedBuy(0,1000),brokerOrderId:'combined',quantity:2,filledQuantity:2,priceCents:38.5,feeCents:3,debitCents:80};
  const paid={...payout(),quantity:2,payoutCents:200};
  const no=timedBuy(1,2000,'NO'),sold=timedBuy(2,3000),pending=timedBuy(3,4000);
  const batch=packet([combined,no,sold,sale(2),pending],[paid,payout(1,'NO',0,0)]);
  const saved=merge(null,batch);
  const row=intervals(merge(saved,packet([combined]))).rows[0];
  assert.equal(row.entries,4);
  assert.deepEqual([row.wins,row.losses,row.sales,row.pending,row.ambiguous],[1,1,1,1,0]);
  assert.equal(row.netCents,75);
  assert.equal(row.contracts,4);
  assert.equal(row.averageNetCents,18.75);
  assert.equal(row.payoutAverageNetCents,79/3);
  assert.deepEqual(row.preview,{verified:2,simulated:30,payoutProbability:.5});
  assert.deepEqual(row.groups.map(g=>[g.side,g.priceCents,g.entries,g.netCents]),
    [['YES',39,2,-4],['NO',39,1,-41],['YES',38.5,1,120]]);
  assert.equal(merge(null,packet([{...combined,filledQuantity:1,status:'PARTIALLY_FILLED'}])),null);
  assert.equal(merge(null,packet([{...combined,feeCents:null}])),null);
});

test('per-contract settlements use the payout amount on either side and validate signed gross before fees',()=>{
  for(const side of ['YES','NO'])for(const win of [true,false]){
    const entry={...buy(0,side),contractId,quantity:3,filledQuantity:3,priceCents:39.29,feeCents:2.13,debitCents:120};
    const exit={...payout(0,side,win?100:0,win?300:0),contractId,quantity:3,reportedGrossCents:win?182:-118};
    const saved=merge(null,packet([entry],[exit]));
    assert.deepEqual(saved.payouts,[exit]);
    assert.deepEqual(merge(saved,packet([entry],[exit])),saved);
    assert.deepEqual(summary(saved,now),{...empty,buys:1,wins:win?1:0,losses:win?0:1,actualRate:win?1:0,
      pairedPayouts:1,netCents:win?180:-120,oldestAt:entry.filledAt});
    for(const reportedGrossCents of [-exit.reportedGrossCents,exit.reportedGrossCents+1,win?180:-120]){
      const result=summary(merge(null,packet([entry],[{...exit,reportedGrossCents}])),now);
      assert.equal(result.netCents,null);assert.equal(result.actualRate,null);
      assert.equal(result.conflicts,1);assert.equal(result.ambiguous,1);
    }
  }
});

test('exact half-cent rounding is accepted but fractional prices and fees must reconcile the receipt',()=>{
  const entry={...buy(),priceCents:38.5,feeCents:2.5};
  for(const reportedGrossCents of [-38,-39]){
    const loss={...payout(0,'YES',0,0),reportedGrossCents};
    assert.equal(summary(merge(null,packet([entry],[loss])),now).netCents,-41);
  }
  const close={...sale(),priceCents:40.29,feeCents:1.29,creditCents:39};
  assert.equal(summary(merge(null,packet([entry,close])),now).netCents,-2);
  for(const changes of [{priceCents:38.501,feeCents:2.499},{priceCents:38.49},{priceCents:'38.50'},
    {feeCents:2.51},{feeCents:'2.50'},{feeCents:2.51,debitCents:41.01},{limitCents:39.99}]){
    assert.equal(merge(null,packet([{...entry,...changes}])),null);
  }
  assert.equal(merge(null,packet([entry,{...close,status:'CANCELED'}])),null);
});

test('contract references agree on both the fill and exit whenever either carries one',()=>{
  const other='06c69464-19b0-4207-9e08-daa878ab4c8c';
  for(const sell of [true,false]){
    const result=(entry,exit)=>summary(merge(null,sell?packet([entry,exit]):packet([entry],[exit])),now);
    const entry={...buy(),contractId},exit=sell?sale():payout(0,'YES',100,100);
    assert.equal(result(entry,{...exit,contractId}).netCents,sell?-4:59);
    for(const unmatched of [result(entry,exit),result(buy(),{...exit,contractId}),result(entry,{...exit,contractId:other})]){
      assert.equal(unmatched.conflicts,1);assert.equal(unmatched.ambiguous,1);assert.equal(unmatched.netCents,null);
    }
  }
  for(const id of [null,17,'not-a-uuid',contractId+' ']){
    assert.equal(merge(null,packet([{...buy(),contractId:id}])),null);
    assert.equal(merge(null,packet([],[{...payout(),contractId:id}])),null);
  }
});

test('per-contract amounts must reconcile and never use the legacy underlying price branch',()=>{
  for(const [price,amount] of [[100,0],[0,100],[100,99],[0,1]]){
    const result=summary(merge(null,packet([buy()],[payout(0,'YES',price,amount)])),now);
    assert.equal(result.actualRate,null);assert.equal(result.ambiguous,1);
  }
  for(const price of [1,50,99])assert.equal(merge(null,packet([buy()],[payout(0,'YES',price,0)])),null);
  for(const value of [null,'61',61.25,Infinity])assert.equal(merge(null,packet([],[{...payout(0,'YES',100,100),reportedGrossCents:value}])),null);
  assert.equal(merge(null,packet([],[{...payout(),reportedGrossCents:'61'}])),null);
});

test('an underlying-price settlement also verifies the reported gross against the matched entry',()=>{
  for(const side of ['YES','NO']){
    const win=side==='YES';
    const fill={...buy(0,side),contractId,priceCents:39.55,feeCents:1.45};
    const paid={...payout(0,side,1234510,win?100:0),contractId,reportedGrossCents:win?60:-40};
    const saved=merge(null,packet([fill],[paid]));
    assert.equal(summary(saved,now).netCents,win?59:-41);
    assert.deepEqual(merge(saved,packet([fill],[paid])),saved);
    for(const reportedGrossCents of [win?59:-41,-paid.reportedGrossCents]){
      const bad=merge(null,packet([fill],[{...paid,reportedGrossCents}]));
      assert.equal(summary(bad,now).conflicts,1);
      assert.equal(summary(bad,now).netCents,null);
      assert.equal(summary(merge(bad,packet([fill],[paid])),now).actualRate,null);
    }
  }
});

test('identical anonymous cards in one scan persist as ambiguity, unlike rescans of a single card',()=>{
  for(const [fills,payouts] of [
    [[buy(),buy()],[payout()]],[[buy()],[payout(),payout()]],[[buy(),sale(),sale()],[]],
    [[buy(),buy(),sale()],[]],[[buy(),{...buy(),brokerOrderId:'known'}],[payout()]],
  ]){
    const single=packet(fills.filter((f,i)=>fills.findIndex(other=>other.action===f.action)===i),payouts.slice(0,1));
    const good=merge(null,single);
    assert.deepEqual(merge(good,single),good);
    assert.equal(summary(good,now).netCents,payouts.length?59:-4);
    for(const prior of [null,good]){
      const conflict=merge(prior,packet(fills,payouts));
      const result=summary(conflict,now);
      assert.equal(result.conflicts,1);assert.equal(result.ambiguous,1);
      assert.equal(result.netCents,null);assert.equal(result.actualRate,null);
      assert.equal(result.pairedSells+result.pairedPayouts,0);
      assert.deepEqual(merge(conflict,single),conflict);
    }
  }
});

test('duplicate evidence affects only its own quarter and a shared explicit order ID still deduplicates',()=>{
  const identified={...buy(1),brokerOrderId:'verified'};
  const batch=packet([buy(),buy(),identified,{...identified},buy(2)],[payout(),payout(1),payout(2),payout(2)]);
  const saved=merge(null,batch),result=summary(saved,now);
  assert.equal(result.conflicts,2);assert.equal(result.ambiguous,2);
  assert.equal(result.wins,1);assert.equal(result.netCents,59);
  assert.deepEqual(merge(saved,batch),saved);
  assert.deepEqual(merge(null,packet(batch.historicalFills.toReversed(),batch.historicalPayouts.toReversed())),saved);
});

test('overlapping account history is repeatable, independent of order and detached from execution',()=>{
  const batch=packet([buy(),buy(1,'NO'),buy(2,'NO'),sale(3)],[payout(),payout(1,'NO',1234510,0),payout(2,'NO',1234509)]);
  const original=structuredClone(batch),saved=merge(null,batch);
  assert.deepEqual(saved,{schema:'predict-activity/v1',...scope,fills:batch.historicalFills.slice(0,4),
    payouts:batch.historicalPayouts.slice(0,3),conflicts:[]});
  assert.deepEqual(merge(saved,batch),saved);
  assert.deepEqual(merge(merge(undefined,packet([],batch.historicalPayouts)),packet(batch.historicalFills.toReversed())),saved);
  assert.deepEqual(summary(saved,now),{...empty,buys:3,sells:1,wins:2,losses:1,oldestAt:base+60000,actualRate:2/3,
    pairedPayouts:3,netCents:77,ambiguous:1});
  assert.deepEqual(batch,original);
  batch.historicalFills[0].marketWindow.start='changed';
  assert.equal(saved.fills[0].marketWindow.start,'2026-12-19T23:00:00.000Z');
});

test('adding an ID, finer time or settlement to the same fill never creates another purchase',()=>{
  const initial=merge(null,packet([buy()]));
  const linked={...buy(),brokerOrderId:'example',filledAt:base+83000,status:'SETTLED',netPayoutCents:100};
  const updated=merge(initial,packet([linked]));
  assert.deepEqual(updated.fills,[linked]);
  assert.deepEqual(merge(merge(updated,packet([buy()])),packet([{...linked,status:'FILLED',netPayoutCents:null}])),updated);
  assert.deepEqual(summary(updated,now),{...empty,buys:1,pending:1,oldestAt:linked.filledAt});
  assert.equal(summary(merge(updated,packet([],[payout()])),now).wins,1);
  assert.equal(initial.fills[0].brokerOrderId,null);
  const minuteId={...buy(),brokerOrderId:'example'};
  assert.deepEqual(merge(merge(null,packet([minuteId])),packet([{...linked,brokerOrderId:null}])).fills,[linked]);
});

test('separate fills survive, but sales, multiple entries and mismatched quantities do not imply outcomes',()=>{
  const buys=[{...buy(),brokerOrderId:'first'},{...buy(),brokerOrderId:'second'},buy(1),buy(2),buy(3),
    {...buy(3),filledAt:base+3*quarter+120000}];
  const saved=merge(null,packet([...buys,sale(1)],[payout(),payout(1),{...payout(2),quantity:2,payoutCents:200},payout(3)]));
  const result=summary(saved,now);
  assert.equal(result.buys,6);assert.equal(result.sells,1);assert.equal(result.pending,6);
  assert.equal(result.wins+result.losses,0);assert.equal(result.actualRate,null);
});

test('same reference with incompatible facts and contradictory payout corrections stay quarantined',()=>{
  const fill={...buy(),brokerOrderId:'ref'},first=merge(null,packet([fill,buy(1),buy(2)],[payout(),payout(1),payout(2)]));
  const conflicts=merge(first,packet([{...fill,feeCents:3,debitCents:42}],[payout(1,'YES',1234509,0)]));
  const result=summary(conflicts,now);
  assert.equal(result.conflicts,2);assert.equal(result.wins,1);assert.equal(result.losses,0);
  assert.deepEqual(merge(conflicts,packet([fill],[payout(),payout(1)])),conflicts);
  assert.equal(summary(first,now).wins,3);
});

test('a payout needs the same link, quarter, target, side, quantity, direction and exact full or zero amount',()=>{
  for(const row of [{...payout(),sourceUrl:market(1).sourceUrl},payout(1),{...payout(),targetCents:1234509},
    payout(0,'NO',1234510,0),{...payout(),quantity:2,payoutCents:200},payout(0,'YES',1234509),payout(0,'YES',1234510,0),
    payout(0,'NO',1234510),payout(0,'YES',1234510,99)]){
    const saved=merge(null,packet([buy()],[row]));
    assert.equal(summary(saved,now).actualRate,null);
    assert.equal(summary(saved,now).pending,1);
  }
  const conflictingNet={...buy(),status:'SETTLED',netPayoutCents:0};
  assert.equal(summary(merge(null,packet([conflictingNet],[payout()])),now).actualRate,null);
});

test('the 14-day cutoff includes its exact millisecond and ages out without another scan',()=>{
  const last=buy().filledAt+days14;
  const saved=merge(null,packet([buy()],[payout()],last));
  assert.equal(summary(saved,last).wins,1);
  assert.deepEqual(summary(saved,last+1),{...empty,ambiguous:1});
  assert.deepEqual(merge(saved,packet([],[],last+1)).fills,[buy()]);
});

test('only a later matching sale realizes a close, with fees already included and no effect on win rate',()=>{
  const closing=sale();
  const closed=merge(merge(null,packet([closing,buy()])),packet([closing]));
  assert.deepEqual(summary(closed,now),{...empty,buys:1,sells:1,pairedSells:1,netCents:-4,oldestAt:buy().filledAt});
  const profitable={...sale(1),priceCents:60,creditCents:58};
  const more=merge(closed,packet([buy(1),profitable,buy(2),buy(3)],[payout(2),payout(3,'YES',1234509,0)]));
  assert.deepEqual(summary(more,now),{...empty,buys:4,sells:2,pairedSells:2,pairedPayouts:2,
    netCents:31,wins:1,losses:1,actualRate:0.5,oldestAt:buy().filledAt});
  assert.equal(summary(merge(more,packet([closing,buy()],[])),now).netCents,31);
});

test('an ambiguous sale cannot consume a buy, hide a payout or enter realized net',()=>{
  for(const [sales,payouts] of [
    [[sale()],[payout()]],[[sale()],[payout(0,'NO',1234510,0)]],
    [[{...sale(),side:'NO'}],[]],[[{...sale(),targetCents:1234509}],[]],
    [[{...sale(),sourceUrl:market(1).sourceUrl}],[]],[[{...sale(),filledAt:buy().filledAt}],[]],
    [[{...sale(),filledAt:buy().filledAt+30000}],[]],
    [[{...sale(),filledAt:buy().filledAt-1000}],[]],[[{...sale(),quantity:2,filledQuantity:2,creditCents:76}],[]],
    [[sale(),{...sale(),filledAt:sale().filledAt+60000}],[]],
  ]){
    const result=summary(merge(null,packet([buy(),...sales],payouts)),now);
    assert.equal(result.pairedSells,0);assert.equal(result.pairedPayouts,0);
    assert.equal(result.pending,1);assert.equal(result.ambiguous,1);
    assert.equal(result.netCents,null);assert.equal(result.actualRate,null);
  }
});

test('multiple contracts count once using the exact debit and matching credited quantity',()=>{
  const fill={...buy(),filledAt:base+83000,quantity:3,filledQuantity:3,debitCents:122,feeCents:5};
  const close={...sale(),filledAt:base+86000,quantity:3,filledQuantity:3,priceCents:43,creditCents:124,feeCents:5};
  const paid={...payout(),quantity:3,payoutCents:300};
  const result=summary(merge(merge(null,packet([close,fill])),packet([fill])),now);
  assert.deepEqual(result,{...empty,buys:1,sells:1,pairedSells:1,oldestAt:fill.filledAt,netCents:2});
  assert.deepEqual(summary(merge(null,packet([fill],[paid])),now),
    {...empty,buys:1,wins:1,actualRate:1,pairedPayouts:1,oldestAt:fill.filledAt,netCents:178});
});

test('an expiring second buy cannot turn an uncertain sale into a uniquely matched profit',()=>{
  const old={...buy(),filledAt:base+5000},first=merge(null,packet([old,buy(),sale()]));
  const later=merge(first,packet([],[],old.filledAt+days14+1));
  assert.equal(later.fills.length,3);
  assert.equal(summary(later,old.filledAt+days14+1).pairedSells,0);
});

test('the reader can flag an otherwise invisible entry in the quarter straddling the 14-day boundary',()=>{
  const observedAt=base+days14+30000;
  for(const [fills,payouts] of [[[buy(),sale()],[]],[[buy()],[payout()]]]){
    const input=packet([...fills,buy(1)],[...payouts,payout(1)],observedAt);
    const without=summary(merge(null,input),observedAt);
    assert.equal(without.pairedPayouts+without.pairedSells,2);
    const saved=merge(null,{...input,cutoffQuarter:base});
    const result=summary(saved,observedAt);
    assert.equal(result.ambiguous,1);assert.equal(result.pairedSells,0);
    assert.equal(result.pairedPayouts,1);assert.equal(result.netCents,59);
    assert.deepEqual(merge(saved,input),saved);
    for(const cutoffQuarter of [null,undefined,String(base),base-1,base+1,base-quarter,base+quarter])
      assert.equal(merge(null,{...input,cutoffQuarter}),null);
  }
});

test('invalid fields, malformed saved data, impossible timestamps and another account fail closed',()=>{
  const input=packet([buy()],[payout()]),saved=merge(null,input);
  for(const changes of [{extra:'discard'},{ledgerId:'different'},{profileScope:'other'},{observedAt:NaN},
    {observedAt:base},{historicalFills:{}},{historicalPayouts:null}])assert.equal(merge(saved,{...input,...changes}),null);
  for(const changes of [{extra:'discard'},{accountScope:'other'},{action:'BUY '},{side:'yes'},{brokerOrderId:'bad id'},
    {quantity:2},{quantity:1.5},{filledAt:base+quarter},{feeCents:-1},{feeCents:3},{priceCents:0},{limitCents:38},
    {creditCents:0},{debitCents:'41'},{filledQuantity:0},{status:'PENDING'},{status:'CANCELED'},{action:'TRANSFER'},{netPayoutCents:0},
    {sourceUrl:buy().sourceUrl+'?foo'},{marketWindow:{...buy().marketWindow,tag:'x'}},
    {marketWindow:{...buy().marketWindow,start:'2026-12-19T23:01:00.000Z'}}]){
    assert.equal(merge(saved,packet([{...buy(),...changes}])),null,JSON.stringify(changes));
  }
  for(const changes of [{extra:'discard'},{settledAt:now+1},{settledAt:base},{settlementPriceCents:'1234510'},
    {payoutCents:-1},{targetCents:0},{quantity:0}])assert.equal(merge(saved,packet([],[{...payout(),...changes}])),null);
  for(const changes of [{extra:'discard'},{schema:'other'},{conflicts:['other']},{fills:[{...buy(),ownership:'app'}]}]){
    assert.equal(merge({...saved,...changes},input),null);
    assert.equal(summary({...saved,...changes},now),null);
  }
});

test('the same account store retains older direct payouts and takes 100 by settlement time',()=>{
  const entries=Array.from({length:101},(_,i)=>buy(i));
  const paid=entries.map((_,i)=>i===1?payout(i):payout(i,'YES',0,0));
  paid[0].settledAt=base+102*quarter;
  const at=base+days14+2*quarter;
  const batch=packet(entries.toReversed(),paid,at),store=merge(null,batch);
  assert.equal(store.fills.length,101);
  assert.deepEqual(merge(store,batch),store);
  const {recent,latest}=report(store,at);
  assert.equal(recent.pairedPayouts,99);
  assert.equal(recent.wins,0);
  assert.equal(latest.settled,100);
  assert.equal(latest.oldestStart,base);
  assert.equal(latest.losses,100);
  assert.equal(latest.actualRate,0);
  assert.equal(latest.evRate,0);
  assert.equal(latest.older,1);
  assert.equal(report(store,at+days14).recent.buys,0);
  assert.deepEqual(report(store,at+days14).latest,latest);
});

test('URL aliases require a shared contract UUID, including on repeated reads',()=>{
  const fill={...buy(),contractId},paid={...payout(),contractId,sourceUrl:market(1).sourceUrl};
  const stored=merge(null,packet([fill],[paid]));
  assert.equal(summary(stored,now).wins,1);
  const repeat=merge(stored,packet([{...fill,sourceUrl:paid.sourceUrl}],[{...paid,sourceUrl:fill.sourceUrl}]));
  assert.equal(repeat.fills.length,1);
  assert.equal(report(repeat,now).latest.wins,1);
  assert.equal(report(repeat,now).latest.evRate,.5);
  for(const bad of [buy(),{...fill,contractId:'11111111-1111-1111-1111-111111111111'},{...fill,targetCents:1234511}]){
    assert.equal(report(merge(null,packet([bad],[paid])),now).latest.settled,0);
  }
});

test('a reused contract UUID cannot pair different quarters, even after a rescan',()=>{
  const rows=packet([{...buy(),contractId},{...buy(1),contractId:contractId.toUpperCase()}],
    [{...payout(),contractId},{...payout(1),contractId}]);
  const saved=merge(null,rows);
  assert.equal(report(saved,now).latest.ambiguous,2);
  assert.equal(report(merge(saved,rows),now).latest.settled,0);
  assert.equal(summary(saved,now).netCents,null);
});

test('latest excludes unmatched buys, ambiguous markets, sales and missing purchases separately',()=>{
  const store=merge(null,packet([buy(),buy(1),buy(2),sale(2),buy(3),buy(3),buy(4)],
    [payout(),payout(3),payout(4),payout(5)]));
  const {latest,recent}=report(store,now);
  assert.equal(recent.pairedSells,1);
  assert.equal(recent.netCents,114);
  assert.equal(latest.settled,2);
  assert.equal(latest.actualRate,1);
  assert.equal(latest.evRate,.5);
  assert.equal(latest.pending,1);
  assert.equal(latest.pairedSells,1);
  assert.equal(latest.ambiguous,1);
  assert.equal(latest.unmatchedPayouts,1);
  assert.equal(latest.oldestStart,null);
  assert.doesNotMatch(JSON.stringify(latest),/contractId|ledgerId|sourceUrl|brokerOrderId|fills/);
});
