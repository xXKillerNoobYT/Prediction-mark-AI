'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {WebSocket}=require('ws');
const {createServer}=require('../companion/server.cjs');
const {forecastRequest}=require('../companion/forecast.cjs');
const {sanitizeIdentity}=require('../companion/public-settlement.cjs');
const {roundKey}=require('../extension/market.js');

const iso=ms=>new Date(ms).toISOString();
function market(startMinute,endMinute,id){
  const start=Date.parse('2026-11-14T23:'+startMinute+':00Z');
  const average=minute=>"the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:"+minute+' PM EST on November 14, 2026';
  return {sourceUrl:'https://robinhood.com/events/btc-cycle-'+id,
    eventId:'11111111-1111-4111-8111-11111111111'+id,instrumentId:'22222222-2222-4222-8222-22222222222'+id,
    symbol:'KXBTC15M-26NOV1418'+endMinute+'-'+endMinute,title:'BTC 15 min · 6:'+startMinute+'–6:'+endMinute+' PM EST',
    window:{start:iso(start),end:iso(start+900000)},threshold:'100.00',
    condition:'If '+average(endMinute)+' is at least '+average(startMinute)+', then the market resolves to Yes.'};
}
function observation(identity,at,price){
  const {eventId,instrumentId,symbol,sourceUrl,title,window,threshold,condition}=identity;
  const health={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const spotContext={...health,observedAt:at,price,sourceEvidence:{kind:'robinhood-public-btc',
    pairId:'3d961844-d360-45fc-989b-f6fca761d511',symbol:'BTCUSD',sourceUpdatedAt:at,receivedAt:at}};
  const quoteEvidence={kind:'companion-public-book',eventId,instrumentId,symbol,sourceUrl,quoteState:'inactive',
    eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',
    roundKey:roundKey(window,threshold,sourceUrl),sourceUpdatedAt:at,receivedAt:at,validatedAt:at,
    identityVerifiedAt:at,metadataReceivedAt:at};
  const pairs=['YES','NO'].map(side=>({side,threshold,condition:'or above',bid:49,ask:51,observedAt:at,
    thresholdProvenance:'About',provenance:'companion-public-book',quoteEvidence}));
  return {type:'observation',at,observation:{sourceUrl,title,window,terms:{threshold,condition},pairs,
    observedAt:at,sourceHealth:health,spotContext}};
}

test('Observer rolls over with Jev off and shares the same checkpoint and observed close with the next forecast',async t=>{
  const first=market(15,30,1),second=market(30,45,2);
  let now=Date.parse(first.window.start);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'btc-cycle-integration-'));
  const extensionId='c'.repeat(32),settlementReads=[];
  let outbound=0,socket=null;
  const denyNetwork=async()=>{outbound++;throw Error('unexpected network request');};
  const server=createServer({extensionId,now:()=>now,logFile:path.join(directory,'public.jsonl'),
    fetchImpl:denyNetwork,publicFetchImpl:denyNetwork,usageFetchImpl:denyNetwork,
    settlementReaderFactory:()=>({close(){},async read(identity){
      settlementReads.push(identity);
      return {status:'settled',reason:null,identityFingerprint:sanitizeIdentity(first).fingerprint,
        observedAt:iso(now),resolutionTime:first.window.end,settlementTime:first.window.end,value:'100.00',winner:'YES',
        source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'};
    }})});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    socket?.terminate();
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(directory,{recursive:true,force:true});
  });
  async function request(route,body){
    const headers={Origin:'chrome-extension://'+extensionId,Connection:'close','Content-Type':'application/json','X-Market-Observer':'1'};
    const response=await fetch('http://127.0.0.1:'+server.address().port+route,
      {headers,method:body?'POST':'GET',body:JSON.stringify(body),redirect:'error'});
    assert.equal(response.status,route==='/records'?201:200,route);
    return response.json();
  }
  async function sample(identity,seconds,price){
    socket?.terminate();
    now=Date.parse(identity.window.start)+seconds*1000;
    socket=new WebSocket('ws://127.0.0.1:'+server.address().port+'/observer',{origin:'chrome-extension://'+extensionId});
    const [frame]=await once(socket,'message');
    const {generation,cycleId}=JSON.parse(frame),at=iso(now);
    const record=observation(identity,at,'$98.00');
    record.observation.exchangeContractId=identity.instrumentId;
    record.observation.acquisition={status:'paired',generation,cycleId,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0};
    record.eventIndex={status:'observed',usd:Number(price.slice(1))};
    await request('/records',record);
    socket.send(JSON.stringify({type:'cycle',generation,cycleId,status:'received'}));
  }
  function storedCheckpoint(){
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(path.join(directory,'public.jsonl.btc-cycles.sqlite'),{readOnly:true});
    try{return JSON.parse(db.prepare('SELECT history FROM event_chart WHERE id=1').get().history).YES[84];}
    finally{db.close();}
  }
  async function checkCheckpoint(lastResultCycleEndAt){
    assert.deepEqual((await request('/shadow')).simulatedIntervals,[]);
    const chart=(await request('/snapshot')).btcCycleStats;
    assert.equal(chart.recordedCycles,672);
    assert.equal(chart.lastResultCycleEndAt,lastResultCycleEndAt);
    assert.equal('seedCycles' in chart,false);
    assert.equal(chart.points.length,169);
    assert.equal(chart.side,'YES');
    assert.equal(chart.checkpointSeconds,450);
    const point={secondsLeft:450,crossPercent:50,winPercent:75,crossCount:672,winCount:672};
    assert.deepEqual(chart.points[84],point);
    const fromDisk=storedCheckpoint();
    const crossHits=fromDisk.cross.split('1').length-1,winHits=fromDisk.win.split('1').length-1;
    assert.deepEqual(chart.plotPoints[84],{crossHits,winHits});
    const exact={...point,crossHits,winHits,crossPercent:100*crossHits/672,winPercent:100*winHits/672};
    const context=await request('/context');
    assert.deepEqual(context.btcCycleStats,{side:'YES',...exact});
    assert.equal(context.current.liveUsable,true,'the forecast context uses an active paired Observer connection');
    const baseline=forecastRequest(context).state;
    const stats=baseline.btcCycleStats;
    assert.equal(stats.crossCount,672);
    assert.equal(stats.winCount,672);
    assert.doesNotMatch(JSON.stringify(Object.keys(stats)),/real|mock|seed|verified|simulated/i);
    assert.equal(stats.side,'YES');
    const interval={index:15,payoutProbability:.5};
    const together=forecastRequest(context,null,{checkedAt:now,interval}).state;
    assert.deepEqual(together,baseline);
    const real={wins:2,losses:1,coverage:'partial'};
    const next=forecastRequest(context,null,{checkedAt:now,interval:{...interval,payoutProbability:17/33},
      latest100:real,last14Days:real}).state;
    assert.deepEqual(next.btcCycleStats,stats);
    assert.equal(next.entryIntervalEstimate,undefined);
    assert.equal(next.matchedPayouts.last14Days.sample,3);
    for(const field of Object.keys(exact))assert.equal(stats[field],exact[field]);
    return context.btcCycleStats;
  }

  await sample(first,450,'$101.00');
  await checkCheckpoint(null);
  const before=storedCheckpoint();
  await sample(first,451,'$99.00');
  await sample(first,452,'$101.00');
  await sample(first,453,'$99.00');
  await sample(first,899.5,'$99.00');
  await sample(second,450,'$101.00');
  await checkCheckpoint(first.window.end);
  // One sample can change the series while both rounded percentages stay the same.
  const after={cross:before.cross.slice(1)+'1',win:before.win.slice(1)+'0'};
  assert.deepEqual(storedCheckpoint(),after);
  assert.deepEqual(settlementReads,[]);
  const settled=await request('/public-settlement',{identity:first});
  assert.equal(settled.proof.winner,'YES');
  const activeStats=await checkCheckpoint(first.window.end);
  assert.deepEqual(storedCheckpoint(),after);

  const closed=once(socket,'close');
  socket.close();
  await closed;
  const disconnected=await request('/context');
  assert.equal(disconnected.current.liveUsable,false);
  assert.deepEqual(disconnected.btcCycleStats,activeStats);
  assert.equal(forecastRequest(disconnected).state.btcCycleStats,undefined);
  assert.deepEqual(storedCheckpoint(),after);
  assert.deepEqual(settlementReads,[first]);
  const provider=await request('/provider/status');
  assert.equal(provider.running,false);
  assert.equal(provider.calls,0);
  assert.equal(outbound,0);
});
