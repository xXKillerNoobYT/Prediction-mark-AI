'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const Market=require('../extension/market.js'),PublicRecords=require('../extension/public-records.js');
const cutoff=Date.parse('2026-12-20T23:00:00Z');
const iso=ms=>new Date(ms).toISOString();
const source=ms=>({observedAt:iso(ms),lastReadAt:iso(ms),lastSourceUpdateAt:iso(ms),sourceStatus:'fresh'});

function market(next){
  const at=next?cutoff+2000:cutoff-1000,threshold=next?'64,100.00':'63,900.00';
  const start=next?'6:00':'5:45',end=next?'6:15':'6:00',title='BTC 15 min · '+start+'–'+end+' PM EST';
  const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $"+threshold+" target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+end+" PM EST on December 20, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before "+start+" PM EST on December 20, 2026, then the market resolves to Yes.",title,null);
  const sourceUrl='https://robinhood.com/events/btc-up-or-down-15-minutes-dec-19-2026-'+(next?'ac510a2d':'previous');
  const observation=PublicRecords.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:iso(at),
    pairs:[{side:'YES',threshold,condition:'or above',bid:41,ask:42},{side:'NO',threshold,condition:'or above',bid:58,ask:59}],
    sourceHealth:source(at),acquisition:{generation:'fixture',cycleId:1,status:'paired',capturedAt:iso(at),eventReadAt:iso(at),spotReadAt:iso(at),pairSkewMs:0}});
  return {observation,spot:{price:'$64,000.00',...source(at)},observationBinding:{eventTabId:1,collectorCommandId:1,sourceUrl,roundKey:observation.roundKey}};
}

async function view(page){
  const read=file=>fs.readFileSync(require.resolve('../extension/'+file),'utf8');
  const html=read(page),controls=[];
  const element=()=>({style:{},textContent:'',value:'',addEventListener(){},setAttribute(){},removeAttribute(){},appendChild(){},replaceChildren(){}});
  const nodes=new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,element()]));
  let now=cutoff-1000,changed;
  const state={enabled:true,collectorCommandId:1,collectorReadyCommandId:1,eventTabId:1,...market(false)};
  const o=state.observation;
  const lastForecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',strength:8,probabilityYes:.64,
    roundKey:o.roundKey,contractFingerprint:PublicRecords.contractFingerprint(o),inputFingerprint:PublicRecords.marketFingerprint(o,state.spot),
    inputObservation:{...o,spotContext:state.spot},inputAsOf:iso(now),expiresAt:iso(cutoff),recommendation:{action:'BUY YES',side:'YES',strength:8}};
  const provider={configured:true,running:true,state:'running',settings:{intervalSeconds:5},lastForecast,recommendation:lastForecast.recommendation};
  class Clock extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
  const chrome={storage:{local:{get:async()=>structuredClone(state),set:async()=>{}},onChanged:{addListener(fn){changed=fn;}}},
    runtime:{id:'fixture',getURL:file=>'chrome-extension://fixture/'+file,async sendMessage(message){
      if(message.type==='WORKFLOW_STATUS')return {state:'running',mode:'manual',stopPending:false,recoveryPending:false,automatic:{state:'disarmed'}};
      if(message.event||message.type==='WORKFLOW_START')controls.push(message);
      return {};
    }}};
  const context=vm.createContext({chrome,Date:Clock,URL,AbortSignal,structuredClone,setInterval(){},setTimeout(){},clearTimeout(){},
    document:{body:{dataset:{surface:html.match(/data-surface="(\w+)"/)[1]}},visibilityState:'visible',getElementById:id=>nodes.get(id),createElement:element},
    fetch:async(url,options)=>{
      if(options?.method==='POST')controls.push(url);
      return Response.json(url.endsWith('/provider/status')?provider:{});
    }});
  for(const [,file]of html.matchAll(/<script src="([^"]+)"/g))vm.runInContext(read(file),context,{filename:file});
  await new Promise(resolve=>setImmediate(resolve));
  return {text:id=>nodes.get(id).textContent,controls,update(time,patch){
    now=time;
    changed(Object.fromEntries(Object.entries(patch).map(([key,newValue])=>[key,{newValue}])),'local');
  }};
}

for(const page of ['popup.html','sidepanel.html'])test(page+' stops showing the previous target at cutoff while BTC continues',async()=>{
  const f=await view(page);
  assert.match(f.text('headerTarget'),/63,900\.00/);
  assert.equal(f.text('countdown'),'0:01');
  assert.equal(f.text('yesAsk'),'42¢');
  assert.match(f.text('headerRelation'),/Above target/);
  f.update(cutoff,{spot:{price:'$64,050.00',...source(cutoff)}});
  assert.equal(f.text('headerSpotPrice'),'$64,050.00');
  assert.doesNotMatch(f.text('headerTarget'),/63,900/);
  assert.equal(f.text('targetPrice'),'Unavailable');
  assert.equal(f.text('countdown'),'—');
  assert.equal(f.text('headerRelation'),'Comparison unavailable');
  assert.match(f.text('event'),/Waiting|Finding/);
  assert.doesNotMatch(f.text('headerPriceAge'),/5:45/);
  assert.doesNotMatch(f.text('eventUrl'),/previous/);
  assert.doesNotMatch(f.text('window'),/remaining/);
  assert.match(f.text('sourceHealth'),/BTC source: fresh/);
  assert.match(f.text('signal'),/waiting for a verified current BTC window/i);
  assert.match(f.text('lastSuccess'),/historical only/);
  for(const side of ['yes','no']){
    for(const field of ['Bid','Ask','Recommended','ActionStrength'])assert.equal(f.text(side+field),'—');
  }
  f.update(cutoff+2000,market(true));
  assert.equal(f.text('event'),'BTC 15 min · 6:00–6:15 PM EST');
  assert.equal(f.text('countdown'),'14:58');
  assert.equal(f.text('targetPrice'),'$64,100.00');
  assert.match(f.text('headerPriceAge'),/Dec 20, 2026/);
  assert.match(f.text('headerRelation'),/Below target/);
  assert.equal(f.text('noAsk'),'59¢');
  assert.doesNotMatch(f.text('signal'),/BUY/);
  assert.deepEqual(f.controls,[]);
});
