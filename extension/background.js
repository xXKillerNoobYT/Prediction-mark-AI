'use strict';
if (typeof importScripts === 'function') importScripts('market.js','public-records.js','capture-background.js','settings.js');
chrome.runtime.onInstalled?.addListener(()=>{
  void chrome.storage.local.get(['intervalSeconds','liveSyncEnabled','strengthThreshold']).then(current=>{
    const patch=ObserverSettings.missing(current);if(Object.keys(patch).length)return chrome.storage.local.set(patch);
  });
});
const publicCapture = globalThis.PublicCapture?.createCapture(chrome,fetch);
chrome.tabs.onUpdated?.addListener((tabId,change)=>{
  if(!change.url&&change.status!=='loading')return;
  void chrome.storage.local.get(['eventTabId']).then(state=>{
    if(state.eventTabId===tabId)return chrome.storage.local.set({collectorReadyCommandId:null,collectorStatus:'finding_current_market'});
  });
});

async function writeRecord(record) {
  try {
    const response = await fetch('http://127.0.0.1:8765/records', {
      method:'POST',
      headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
      body:JSON.stringify(record),
      signal:AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

let observing = false;
let panelCollecting = false;
let lastPanelCollection = -Infinity;
const privateRequests=new Set();
function messageDeadline(promise,ms) {
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('content_timeout')),ms);})])
    .finally(()=>clearTimeout(timer));
}
async function collectFromVisiblePanel() {
  const state = await chrome.storage.local.get(['enabled','eventTabId','spotTabId','intervalSeconds','observation','collectorStatus']);
  await chrome.storage.local.set({panelLastTickAt:Date.now()});
  if (!state.enabled) return {status:'inactive'};
  const end = Date.parse(state.observation?.window?.end);
  const now = Date.now();
  const burst = Number.isFinite(end) && now >= end-60000 && now <= end+60000;
  const normal = Number.isInteger(state.intervalSeconds) && state.intervalSeconds>=1 && state.intervalSeconds<=60 ? state.intervalSeconds*1000 : 1000;
  const delay = state.collectorStatus === 'recovery_failed' ? Math.max(60000,normal) : burst ? 1000 : normal;
  if (panelCollecting || now-lastPanelCollection < delay) return {status:'coalesced'};
  panelCollecting = true; lastPanelCollection = now;
  const bridge={at:new Date().toISOString(),event:{result:'not_checked'},spot:{result:'not_checked'}};
  try {
    for (const [kind,id] of [['event',state.eventTabId],['spot',state.spotTabId]]) {
      if (!Number.isInteger(id)) continue;
      try {
        const tab = await chrome.tabs.get(id);
        bridge[kind]={result:'pending',discarded:typeof tab.discarded==='boolean'?tab.discarded:null,
          frozen:typeof tab.frozen==='boolean'?tab.frozen:null};
        const valid = kind === 'spot' ? tab.url?.startsWith('https://robinhood.com/crypto/BTC')
          : tab.url === 'https://robinhood.com/prediction-markets'
            || /^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(tab.url || '');
        const current = await chrome.storage.local.get('enabled');
        if (valid && current.enabled === true) {
          const result=await messageDeadline(chrome.tabs.sendMessage(id,{type:'collectNow'}),1500);
          bridge[kind].result=['completed','coalesced','inactive','context_invalidated','unavailable'].includes(result?.status)?result.status:'replied';
        } else bridge[kind].result='inactive_or_other_tab';
      } catch(error) {bridge[kind]={...bridge[kind],result:error.message==='content_timeout'?'timeout':'unavailable'};}
    }
    return {status:'requested',nextDelayMs:delay};
  } finally {
    panelCollecting = false;
    await chrome.storage.local.set({panelBridgeDiagnostics:bridge}).catch(()=>{});
  }
}
async function saveObservation(message, sender) {
  if (observing) return {status:'busy'};
  observing = true;
  try {
    const state = await chrome.storage.local.get(['eventTabId', 'enabled', 'spot', 'history','observation','collectorCommandId']);
    if (!state.enabled || sender.tab.id !== state.eventTabId) return {status:'inactive'};
    if (message.collectorCommandId !== state.collectorCommandId) return {status:'inactive'};
    const direct=PublicRecords.sanitizeObservation({...message.observation,spotContext:state.spot||null});
    const now=Date.now(),start=Date.parse(direct.window?.start),end=Date.parse(direct.window?.end),observed=Date.parse(direct.observedAt);
    if (!/^BTC 15 min · /.test(direct.title) || !direct.terms || !(start<=now && now<end)
      || !(start<=observed && observed<=now && now-observed<30000)) return {status:'finding_current_market'};
    const observation = PublicRecords.mergeObservations(state.observation,direct);
    const history = [...(Array.isArray(state.history) ? state.history : []), observation].slice(-20);
    const current=await chrome.storage.local.get(['enabled','collectorCommandId']);
    if (current.enabled!==true || current.collectorCommandId!==state.collectorCommandId) return {status:'inactive'};
    await chrome.storage.local.set({observation, history,collectorReadyCommandId:state.collectorCommandId});
    const observationSaved = await writeRecord({
      type:'observation', at:direct.observedAt, observation:direct,
    });
    let reference;
    if (observation.roundKey) {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(observation.roundKey));
      reference = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    const signalSaved = await writeRecord({
      type:'signal', at:observation.observedAt, action:'WAIT', reference,
    });
    await chrome.storage.local.set({
      logStatus:observationSaved && signalSaved ? 'Recording' : 'Log unavailable',
    });
    return {status:observationSaved ? 'received' : 'log unavailable'};
  } finally {
    observing = false;
  }
}

async function handleMessage(message, sender) {
  if (message.type==='collectorDiagnostics') {
    const state=await chrome.storage.local.get(['enabled','eventTabId']);
    if (state.enabled!==true || sender.tab.id!==state.eventTabId) return {status:'inactive'};
    const diagnostics=PublicRecords.sanitizeCollectorDiagnostics(message);
    await chrome.storage.local.set({collectorDiagnostics:diagnostics});
    void fetch('http://127.0.0.1:8765/collector',{method:'POST',
      headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify({diagnostics}),
      signal:AbortSignal.timeout(3000)}).catch(()=>{});
    return {status:'received'};
  }
  if (message.type === 'checkTab') {
    const state = await chrome.storage.local.get(['enabled', 'eventTabId', 'spotTabId']);
    return state.enabled === true
      && (sender.tab.id === state.eventTabId || sender.tab.id === state.spotTabId);
  }
  if (message.type === 'spot') {
    const state = await chrome.storage.local.get(['spotTabId', 'enabled']);
    if (!state.enabled || sender.tab.id !== state.spotTabId) return {status:'inactive'};
    if (!/^\$[\d,]+(?:\.\d{2})?$/.test(message.price || '')
      || !Number.isFinite(Date.parse(message.observedAt))) return {status:'invalid'};
    const spot = {price:message.price, observedAt:new Date(message.observedAt).toISOString()};
    await chrome.storage.local.set({spot});
    await writeRecord({type:'spot', at:spot.observedAt, spot});
    return {status:'received'};
  }
  if (message.type === 'observation') return saveObservation(message, sender);
  if (message.type === 'collectorStatus') {
    const state = await chrome.storage.local.get(['enabled', 'eventTabId']);
    if (!state.enabled || sender.tab.id !== state.eventTabId) return {status:'inactive'};
    try {
      await fetch('http://127.0.0.1:8765/collector', {
        method:'POST',
        headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
        body:JSON.stringify({status:message.status}),
        signal:AbortSignal.timeout(3000),
      });
    } catch {}
    return {status:'received'};
  }
  return {status:'unsupported'};
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html'].some(page=>sender.url===chrome.runtime.getURL(page))&&message.type==='privateTicket'){
    const record={commandId:message.commandId,tabId:null,expiresAt:Math.min(Date.now()+1000,Number.isFinite(message.expiresAt)?message.expiresAt:Infinity)};
    if(['PAUSE','OFF','ARM'].includes(message.event))for(const pending of privateRequests){
      if(pending.tabId!==null&&pending.commandId<record.commandId)
        void chrome.tabs.sendMessage(pending.tabId,{type:'privateTicket',event:'CANCEL',commandId:pending.commandId}).catch(()=>{});
    }
    privateRequests.add(record);
    async function cancel(){
      if(record.tabId===null)return {status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}};
      try{
        const result=await messageDeadline(chrome.tabs.sendMessage(record.tabId,{type:'privateTicket',event:'CANCEL',commandId:record.commandId}),500);
        return result?.status&&typeof result.status==='object'?{status:result.status}:{status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}};
      }catch{return {status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}};}
    }
    Promise.resolve().then(async()=>{
      const state=await chrome.storage.local.get(['eventTabId','enabled']);
      if(!Number.isInteger(state.eventTabId))return {status:{kind:'OFF',reason:'owned_event_tab_unavailable'}};
      record.tabId=state.eventTabId;
      const tab=await chrome.tabs.get(state.eventTabId);
      if(!/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(tab.url||''))return {status:{kind:'PAUSED',reason:'owned_event_tab_changed'}};
      if(Date.now()>=record.expiresAt)return cancel();
      return messageDeadline(chrome.tabs.sendMessage(state.eventTabId,{type:'privateTicket',event:message.event,
        commandId:message.commandId,proposal:message.proposal,tabId:state.eventTabId,expiresAt:record.expiresAt}),1500);
    }).catch(cancel).then(reply).finally(()=>privateRequests.delete(record));
    return true;
  }
  if (sender.id === chrome.runtime.id && ['sidepanel.html','popup.html','settings.html']
    .some(page=>sender.url===chrome.runtime.getURL(page)) && message.type==='cancelCapture') {
    publicCapture?.cancel();reply({status:'cancelled'});return false;
  }
  if (sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('sidepanel.html')
    && message.type === 'captureFallback') {
    if (!publicCapture) {reply({status:'unavailable',reason:'Capture module unavailable'});return false;}
    publicCapture.run().then(reply,()=>reply({status:'unavailable',reason:'Capture unavailable'}));
    return true;
  }
  if (sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('sidepanel.html')
    && message.type === 'panelTick') {
    collectFromVisiblePanel().then(reply,()=>reply({status:'unavailable'}));
    return true;
  }
  if (sender.id !== chrome.runtime.id || !sender.tab?.url?.startsWith('https://robinhood.com/')) {
    return false;
  }
  handleMessage(message, sender).then(reply, () => reply({status:'unavailable'}));
  return true;
});
if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true}).catch(()=>{});
}
