const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const LiveSync=require('../extension/live-sync.js'),Market=require('../extension/market.js'),PublicRecords=require('../extension/public-records.js');
async function rig(){
  let now=Date.now(),contentListener,backgroundListener,writes=0,hold=false,dropCancel=false;
  const pending=[],messages=[],publicWrites=[];const iso=t=>new Date(t).toISOString();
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
    LiveSync:{create:options=>LiveSync.create({...options,now:()=>now})},Market,PublicRecords,document:{addEventListener(){},documentElement:{}},
    location:{origin:'https://robinhood.com',pathname:'/events/synthetic-ticket'},setTimeout,clearTimeout,Date:Clock,URL});
  const bridgeChrome={storage:{local:{async get(){return {enabled:true,eventTabId:1,observation:{roundKey:binding.roundKey}};},async set(value){publicWrites.push(value);}}},tabs:{async get(){return {url:binding.sourceUrl};},
    sendMessage(id,message){messages.push(message);if(dropCancel&&message.event==='CANCEL')return new Promise(()=>{});
      return new Promise(resolve=>contentListener(message,{id:'owned'},resolve));}},
    runtime:{id:'owned',getURL:p=>'chrome-extension://owned/'+p,onMessage:{addListener(fn){backgroundListener=fn;}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/background.js'),'utf8'),{chrome:bridgeChrome,Date:Clock,
    setTimeout:(fn,ms)=>setTimeout(()=>{now+=ms;fn();},2),clearTimeout,AbortSignal,fetch:async(url,options)=>{
      assert.equal(url,'http://127.0.0.1:8765/entry');assert.equal(options.method,undefined);
      return new Response(JSON.stringify({roundKey:binding.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:iso(now)}));}});
  await new Promise(resolve=>setImmediate(resolve));
  const research=message=>new Promise(resolve=>backgroundListener(message,{id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));
  proposal.entryAuthority=(await research({type:'RESEARCH_ENTRY_STATUS',roundKey:binding.roundKey})).authority;
  assert.equal(publicWrites.length,1);assert.deepEqual(Object.keys(publicWrites[0]),['researchEntryAuthority']);
  const published=publicWrites[0].researchEntryAuthority;assert.deepEqual(Object.keys(published).sort(),['blocked','epoch','instance','roundKey']);
  assert.equal(typeof published.instance,'string');assert.equal(published.epoch,0);assert.equal(typeof published.blocked,'boolean');assert.equal(published.roundKey,undefined);
  return {proposal,snapshot,messages,publicWrites,research,writes:()=>writes,setHold:value=>{hold=value;},dropCancel:()=>{dropCancel=true;},
    release:async()=>{for(const resolve of pending.splice(0))resolve(env);await new Promise(resolve=>setImmediate(resolve));},
    invoke(event,commandId,proposalValue=proposal){return new Promise(resolve=>backgroundListener({type:'privateTicket',event,commandId,proposal:proposalValue},
      {id:'owned',url:'chrome-extension://owned/sidepanel.html'},resolve));}};
}

test('mode-only BUY requires original authority and a closed entry latch does not block CLOSE',async()=>{
  const r=await rig(),unstamped={...r.proposal};delete unstamped.entryAuthority;
  assert.equal((await r.invoke('ARM',1,unstamped)).status.reason,'research_entry_changed');assert.equal(r.writes(),0);
  const held=await r.research({type:'RESEARCH_ENTRY_SET',roundKey:r.proposal.roundKey,state:'unknown',hold:true});assert.equal(held.blocked,true);
  assert.equal((await r.invoke('ARM',2)).status.reason,'research_entry_changed');assert.equal(r.writes(),0);
  for(const write of r.publicWrites)if(write.researchEntryMutation){
    assert.deepEqual(Object.keys(write.researchEntryMutation).sort(),['blocked','pending']);assert.equal(write.researchEntryMutation.pending,true);assert.equal(write.researchEntryMutation.blocked,true);
  }
  r.snapshot.binding.mode='CLOSE';r.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  const close={...r.proposal,mode:'CLOSE',action:'CLOSE'};
  assert.equal((await r.invoke('ARM',3,close)).status.kind,'SYNCING');assert.equal(r.writes(),1);
});

test('conflicting action and mode cannot bypass entry classification',async()=>{
  const r=await rig();
  for(const patch of [{mode:'BUY',action:'CLOSE'},{mode:'CLOSE',action:'BUY'},{mode:'BUY',action:'CANCEL'}]){
    assert.equal((await r.invoke('ARM',1,{...r.proposal,...patch})).status.reason,'research_entry_changed');
  }
  assert.equal(r.writes(),0);assert.equal(r.messages.some(message=>message.event==='ARM'),false);
});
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
