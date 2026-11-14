'use strict';
if (globalThis.chrome?.storage) {
  chrome.storage.local.get(['observation','spot']).then(({observation, spot}) => {
    const recommendation = Market.wait(observation);
    document.getElementById('reason').textContent = recommendation.reasons.join('. ') + '.';
    if (observation?.window) document.getElementById('window').textContent = `UTC ${observation.window.start} to ${observation.window.end}. Observed ${observation.observedAt}.`;
    if (spot) document.getElementById('spot').textContent = `BTC spot context ${spot.price} at ${spot.observedAt}. Not the settlement feed.`;
  });
  document.getElementById('stop').addEventListener('click', () => chrome.storage.local.set({enabled:false}));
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
