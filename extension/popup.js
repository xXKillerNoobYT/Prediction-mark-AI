'use strict';

if (globalThis.chrome?.storage) {
  let state = {};
  function render() {
    const {observation, spot, logStatus} = state;
    const recommendation = Market.wait(observation);
    const limit = recommendation.candidateLimitCents ?? recommendation.limitCents;
    document.getElementById('signal').textContent = [
      recommendation.displayAction || recommendation.action,
      `${recommendation.strength}/10`,
      limit == null ? '—' : `${limit}¢`,
    ].join(' · ');
    document.getElementById('reason').textContent = recommendation.reasons.join('. ') + '.';
    document.getElementById('observed').textContent = observation?.observedAt
      ? `Observed ${observation.observedAt}` : 'Observation unavailable.';
    if (observation?.window) {
      const seconds = Math.max(0, Math.ceil((Date.parse(observation.window.end) - Date.now()) / 1000));
      const age = Math.floor((Date.now() - Date.parse(observation.observedAt)) / 1000);
      document.getElementById('window').textContent =
        `UTC ${observation.window.start} to ${observation.window.end}. ${seconds}s remaining. Quote age ${age}s.`;
    } else {
      document.getElementById('window').textContent = 'Waiting for a verified event window.';
    }
    document.getElementById('spot').textContent = spot
      ? `BTC spot context ${spot.price} at ${spot.observedAt}. Not the settlement feed.` : 'Spot unavailable.';
    document.getElementById('log').textContent = logStatus || 'Log status unknown';
    document.getElementById('collector').textContent = state.enabled === false
      ? 'Collector stopped' : `Collector ${state.collectorStatus || 'waiting'}`;
  }

  async function notifyCollector(active) {
    try {
      const response = await fetch('http://127.0.0.1:8765/collector', {
        method:'POST',
        headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
        body:JSON.stringify({active}),
        signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
    } catch {
      await chrome.storage.local.set({logStatus:'Companion unavailable'});
    }
  }

  chrome.storage.local.get(['observation', 'spot', 'logStatus', 'intervalSeconds', 'collectorStatus', 'enabled']).then(value => {
    state = value;
    document.getElementById('interval').value = Market.intervalSeconds(value.intervalSeconds);
    render();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, value] of Object.entries(changes)) state[key] = value.newValue;
    render();
  });
  setInterval(render, 1000);

  document.getElementById('saveInterval').addEventListener('click', async () => {
    const value = Number(document.getElementById('interval').value);
    const valid = Number.isInteger(value) && value >= 1 && value <= 60;
    if (!valid) {
      document.getElementById('intervalStatus').textContent = 'Enter an integer from 1 to 60.';
      return;
    }
    await chrome.storage.local.set({intervalSeconds:value});
    document.getElementById('intervalStatus').textContent = `Saved ${value}s.`;
  });

  document.getElementById('stop').addEventListener('click', async () => {
    await chrome.storage.local.set({enabled:false});
    await notifyCollector(false);
  });
  document.getElementById('activate').addEventListener('click', async () => {
    const current = await chrome.storage.local.get(['eventTabId', 'spotTabId']);
    async function ensureTab(id, url) {
      if (id) {
        try {
          const tab = await chrome.tabs.get(id);
          const isSpot = url.endsWith('/crypto/BTC') && tab.url?.startsWith(url);
          const isEvent = !url.endsWith('/crypto/BTC')
            && (tab.url === 'https://robinhood.com/prediction-markets'
              || (tab.url?.startsWith('https://robinhood.com/events/')
                && tab.title?.startsWith('BTC 15 min')));
          if (isSpot || isEvent) return id;
        } catch {}
      }
      return (await chrome.tabs.create({url, active:false})).id;
    }
    const eventTabId = await ensureTab(current.eventTabId, 'https://robinhood.com/prediction-markets');
    const spotTabId = await ensureTab(current.spotTabId, 'https://robinhood.com/crypto/BTC');
    await chrome.storage.local.remove(['rolloverPending','collectorRecovery']);
    await notifyCollector(true);
    await chrome.storage.local.set({eventTabId, spotTabId, enabled:true});
  });
} else {
  document.getElementById('activate').disabled = true;
  document.getElementById('stop').disabled = true;
  document.getElementById('saveInterval').disabled = true;
}
