'use strict';
async function writeRecord(record) {
  try {
    const response=await fetch('http://127.0.0.1:8765/records',{method:'POST',headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify(record),signal:AbortSignal.timeout(3000)});
    if (!response.ok) throw Error('failed');
    return true;
  } catch { return false; }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.tab?.url?.startsWith('https://robinhood.com/')) return;
  if (message.type === 'checkTab') { chrome.storage.local.get(['enabled','eventTabId','spotTabId']).then(s => reply(s.enabled === true && (sender.tab.id === s.eventTabId || sender.tab.id === s.spotTabId))); return true; }
  if (message.type === 'spot') chrome.storage.local.get(['spotTabId','enabled']).then(s => { if (s.enabled && sender.tab.id === s.spotTabId) chrome.storage.local.set({spot:{price:message.price, observedAt:message.observedAt}}); });
  if (message.type === 'observation') chrome.storage.local.get(['eventTabId','enabled','spot','history']).then(async s => {
    if (!s.enabled || sender.tab.id !== s.eventTabId) return;
    const observation={...message.observation,spotContext:s.spot || null};
    const history=[...(Array.isArray(s.history)?s.history:[]),observation].slice(-20);
    await chrome.storage.local.set({observation,history});
    const observationSaved=await writeRecord({type:'observation',at:observation.observedAt,observation});
    let reference;
    if (observation.roundKey) {
      const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(observation.roundKey));
      reference=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
    }
    const signalSaved=await writeRecord({type:'signal',at:observation.observedAt,action:'WAIT',reference});
    await chrome.storage.local.set({logStatus:observationSaved && signalSaved ? 'Recording' : 'Log unavailable'});
  });
});
