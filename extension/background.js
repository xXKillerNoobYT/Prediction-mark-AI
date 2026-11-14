'use strict';
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.tab?.url?.startsWith('https://robinhood.com/')) return;
  if (message.type === 'checkTab') { chrome.storage.local.get(['enabled','eventTabId','spotTabId']).then(s => reply(s.enabled === true && (sender.tab.id === s.eventTabId || sender.tab.id === s.spotTabId))); return true; }
  if (message.type === 'spot') chrome.storage.local.get(['spotTabId','enabled']).then(s => { if (s.enabled && sender.tab.id === s.spotTabId) chrome.storage.local.set({spot:{price:message.price, observedAt:message.observedAt}}); });
  if (message.type === 'observation') chrome.storage.local.get(['eventTabId','enabled']).then(s => {
    if (!s.enabled || sender.tab.id !== s.eventTabId) return;
    chrome.storage.local.set({observation:message.observation});
    fetch('http://127.0.0.1:8765/records',{method:'POST',headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify({type:'observation',at:message.observation.observedAt,observation:message.observation})}).catch(()=>{});
  });
});
