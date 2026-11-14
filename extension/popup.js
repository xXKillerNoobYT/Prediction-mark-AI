'use strict';
if (globalThis.chrome?.storage) {
  let state={};
  function render() {
    const {observation,spot,logStatus}=state;
    const recommendation=Market.wait(observation);
    document.getElementById('signal').textContent=`${recommendation.displayAction || recommendation.action} · ${recommendation.strength}/10 · ${recommendation.candidateLimitCents ?? recommendation.limitCents ?? '—'}${recommendation.candidateLimitCents != null || recommendation.limitCents != null ? '¢' : ''}`;
    document.getElementById('reason').textContent=recommendation.reasons.join('. ')+'.';
    document.getElementById('observed').textContent=observation?.observedAt ? `Observed ${observation.observedAt}` : 'Observation unavailable.';
    if (observation?.window) {
      const seconds=Math.max(0,Math.ceil((Date.parse(observation.window.end)-Date.now())/1000));
      const age=Math.max(0,Math.floor((Date.now()-Date.parse(observation.observedAt))/1000));
      document.getElementById('window').textContent=`UTC ${observation.window.start} to ${observation.window.end}. ${seconds}s remaining. Quote age ${age}s.`;
    }
    if (spot) document.getElementById('spot').textContent=`BTC spot context ${spot.price} at ${spot.observedAt}. Not the settlement feed.`;
    document.getElementById('log').textContent=logStatus || 'Log status unknown';
  }
  chrome.storage.local.get(['observation','spot','logStatus']).then(s=>{state=s;render();});
  chrome.storage.onChanged.addListener((changes,area)=>{if(area!=='local')return; for(const [k,v] of Object.entries(changes)) state[k]=v.newValue; render();});
  setInterval(render,1000);
  document.getElementById('stop').addEventListener('click', async () => {
    await chrome.storage.local.set({enabled:false});
    try { await fetch('http://127.0.0.1:8765/collector',{method:'POST',headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify({active:false})}); } catch {}
  });
  document.getElementById('activate').addEventListener('click', async () => {
    const current = await chrome.storage.local.get(['eventTabId','spotTabId']);
    async function ensureTab(id,url) {
      if (id) { try { const tab = await chrome.tabs.get(id); if (url.endsWith('/crypto/BTC') ? tab.url?.startsWith(url) : (tab.url === 'https://robinhood.com/prediction-markets' || (tab.url || '').startsWith('https://robinhood.com/events/'))) return id; } catch {} }
      return (await chrome.tabs.create({url,active:false})).id;
    }
    const eventTabId = await ensureTab(current.eventTabId,'https://robinhood.com/prediction-markets');
    const spotTabId = await ensureTab(current.spotTabId,'https://robinhood.com/crypto/BTC');
    await chrome.storage.local.set({eventTabId,spotTabId,enabled:true});
  });
} else document.getElementById('activate').disabled = true;
