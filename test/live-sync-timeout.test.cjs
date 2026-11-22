const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const LiveSync=require('../extension/live-sync.js'),Market=require('../extension/market.js');
async function rig(){
  let now=Date.now(),contentListener,backgroundListener,writes=0,hold=false,dropCancel=false;
  const pending=[],messages=[];const iso=t=>new Date(t).toISOString();
  class Clock extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
  const binding={tabId:1,documentId:'synthetic-doc',collectorCommandId:2,roundKey:'synthetic-round',sourceUrl:'https://robinhood.com/events/synthetic-ticket',side:'YES',mode:'BUY',mappingId:'fields',threshold:7};
  const snapshot={binding,threshold:7,inputFingerprint:'input',observedAt:iso(now),ticket:{verified:true,stage:'ENTRY',quantity:0,limitCents:1},position:{state:'none'},
    orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0}};
  const proposal={eligible:true,...binding,quoteKind:'observed',strength:8,threshold:7,inputAsOf:iso(now),expiresAt:iso(now+30000),quoteObservedAt:iso(now),inputFingerprint:'input',quantity:1,
    limits:{minimumCents:35,recommendedCents:40,maximumCents:45}};
  const env={enabled:true,liveSyncEnabled:true,strengthThreshold:7,collectorCommandId:2};
  const adapter={read:()=>snapshot,write(value,before,check){if(!check())return false;writes++;snapshot.ticket.quantity=value.quantity;snapshot.ticket.limitCents=value.limitCents;return true;},isWriting:()=>false,owns:()=>false};
  const contentChrome={storage:{local:{get(keys){if(keys.length===2)return Promise.resolve({enabled:false,intervalSeconds:1});
    return hold?new Promise(resolve=>pending.push(resolve)):Promise.resolve(env);}},onChanged:{addListener(){}}},
    runtime:{id:'owned',onMessage:{addListener(fn){contentListener=fn;}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/content.js'),'utf8'),{chrome:contentChrome,Ticket:{create:()=>adapter},
    LiveSync:{create:options=>LiveSync.create({...options,now:()=>now})},Market,document:{addEventListener(){},documentElement:{}},
    location:{origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'},setTimeout,clearTimeout,Date:Clock,URL});
  const bridgeChrome={storage:{local:{async get(){return {enabled:true,eventTabId:1};}}},tabs:{async get(){return {url:binding.sourceUrl};},
    sendMessage(id,message){messages.push(message);if(dropCancel&&message.event==='CANCEL')return new Promise(()=>{});
      return new Promise(resolve=>contentListener(message,{id:'owned'},resolve));}},
    runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){backgroundListener=fn;}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{chrome:bridgeChrome,Date:Clock,
    setTimeout:(fn,ms)=>setTimeout(()=>{now+=ms;fn();},2),clearTimeout,fetch:async()=>{throw Error('unexpected network');}});
  await new Promise(resolve=>setImmediate(resolve));
  return {proposal,snapshot,messages,writes:()=>writes,setHold:value=>{hold=value;},dropCancel:()=>{dropCancel=true;},
    release:async()=>{for(const resolve of pending.splice(0))resolve(env);await new Promise(resolve=>setImmediate(resolve));},
    invoke(event,commandId,proposalValue=proposal){return new Promise(resolve=>backgroundListener({type:'privateTicket',event,commandId,proposal:proposalValue},
      {id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));}};
}
test('timed-out delayed ARM cannot write after the bridge confirms cancellation',async()=>{
  const r=await rig();r.setHold(true);const response=await r.invoke('ARM',1);
  assert.ok(['PAUSED','OFF'].includes(response.status.kind));assert.equal(r.writes(),0);
  await r.release();assert.equal(r.writes(),0);
});
test('timed-out delayed UPDATE leaves prior fields unchanged after cancellation',async()=>{
  const r=await rig();assert.equal((await r.invoke('ARM',1)).status.kind,'SYNCING');assert.equal(r.writes(),1);
  r.setHold(true);const response=await r.invoke('UPDATE',2,{...r.proposal,limits:{minimumCents:35,recommendedCents:42,maximumCents:45}});
  assert.equal(response.status.kind,'PAUSED');await r.release();assert.equal(r.writes(),1);assert.equal(r.snapshot.ticket.limitCents,40);
});
test('an unconfirmed cancellation is UNKNOWN and an expired delayed command still cannot write',async()=>{
  const r=await rig();r.setHold(true);r.dropCancel();const response=await r.invoke('ARM',1);
  assert.equal(response.status.kind,'UNKNOWN');await r.release();assert.equal(r.writes(),0);
});
test('explicit Stop supersedes a queued ARM before its storage read resolves',async()=>{
  const r=await rig();r.setHold(true);const pending=r.invoke('ARM',1);await new Promise(resolve=>setImmediate(resolve));
  const stopping=r.invoke('PAUSE',2);r.setHold(false);await r.release();await stopping;await pending;
  assert.equal(r.writes(),0);
});
