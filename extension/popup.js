'use strict';

if (globalThis.chrome?.storage) {
  let state = {};
  let companion = null;
  let companionReachability = 'checking';
  let companionCheckedAt = null;
  let refreshing = false;
  let activating = false;
  let exporting = false;
  let activationGeneration = 0;
  let lastCommandId = 0;
  function commandId() {
    lastCommandId = Math.max(Date.now(), lastCommandId, state.collectorCommandId || 0) + 1;
    return lastCommandId;
  }

  function setText(id, value) { document.getElementById(id).textContent = value; }
  function ageLabel(value) {
    const age = Date.now() - Date.parse(value);
    return Number.isFinite(age) ? `${Math.floor(age / 1000)}s old` : 'age unknown';
  }

  function render() {
    let observation = null;
    try {
      if (state.observation) observation = PublicRecords.sanitizeObservation(state.observation);
    } catch {}
    const spot = PublicRecords.sanitizeSpot(state.spot);
    const status = PublicRecords.snapshot(observation, spot, state.enabled === false,
      state.logStatus || 'unknown', Date.now());
    setText('signal', 'No prediction');
    setText('provider', 'Provider not connected · no model prediction or paid call');
    setText('entryGate', 'Entry hold active · no entry candidate');
    setText('event', observation?.title || 'Current BTC event unavailable');
    setText('eventUrl', observation?.sourceUrl || 'Event URL unavailable');
    if (observation?.window) {
      const seconds = Math.max(0, Math.ceil((Date.parse(observation.window.end) - Date.now()) / 1000));
      setText('window', `UTC ${observation.window.start} to ${observation.window.end} · ${seconds}s remaining`);
    } else {
      setText('window', 'Verified UTC window unavailable');
    }
    const selected = status.selectedQuote;
    setText('quote', selected
      ? `${selected.side} · Bid ${selected.bid}¢ · Ask ${selected.ask}¢ · Target $${status.threshold}`
      : 'Selected side, bid/ask, or target unavailable');
    setText('observed', observation
      ? `Observed ${observation.observedAt} · ${ageLabel(observation.observedAt)} · ${status.status}`
      : 'Observation unavailable');
    setText('spot', status.spotContext
      ? `BTC context ${status.spotContext.price} · ${ageLabel(status.spotContext.observedAt)} · ${status.spotStatus}`
      : 'BTC spot context unavailable');
    setText('missing', `Missing public fields: ${status.missing.length ? status.missing.join(', ') : 'none'}`);
    setText('collector', state.enabled === false ? 'Collector stopped'
      : `Collector ${state.enabled ? state.collectorStatus || 'waiting' : 'not activated'}`);
    setText('log', `Last write report: ${state.logStatus || companion?.logStatus || 'unknown'}`);
    setText('companionState', `Companion ${companionReachability}`
      + (companionCheckedAt ? ` at last check ${companionCheckedAt}` : ''));
    setText('logDestination', companion?.logDestination
      ? `Repository log: ${companion.logDestination}`
      : `Expected repository log: ${ExportData.LOG_HINT} · resolved destination unverified`);
    setText('reason', 'This collector has no connected outcome forecast. The existing entry hold remains active. BTC spot is context, not the settlement source.');
  }

  async function refreshCompanion() {
    if (refreshing) return;
    refreshing = true;
    try {
      const response = await fetch('http://127.0.0.1:8765/snapshot', {
        cache:'no-store', signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
      companion = await response.json();
      companionReachability = 'reachable';
    } catch {
      companion = null;
      companionReachability = 'unavailable';
    } finally {
      companionCheckedAt = new Date().toISOString();
      refreshing = false;
      render();
    }
  }

  async function notifyCollector(active, id) {
    try {
      const response = await fetch('http://127.0.0.1:8765/collector', {
        method:'POST',
        headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
        body:JSON.stringify({active, commandId:id}), signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
    } catch {
      await chrome.storage.local.set({logStatus:'Companion unavailable'});
    }
  }

  async function saveExport(format) {
    if (exporting) return;
    exporting = true;
    setText('exportStatus', 'Preparing local export…');
    try {
      const value = await ExportData.loadExport(fetch, chrome.storage.local, Date.now);
      const contents = format === 'jsonl' ? ExportData.jsonl(value) : ExportData.csv(value);
      const mime = format === 'jsonl' ? 'application/x-ndjson' : 'text/csv;charset=utf-8';
      const blobUrl = URL.createObjectURL(new Blob([contents], {type:mime}));
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `btc-public-${value.metadata.coverage}-${value.metadata.generatedAt.replace(/[:.]/g, '-')}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      const m = value.metadata;
      setText('exportStatus', `${m.coverageLabel}. ${m.recordCount} records; ${m.observationCount} observations. `
        + `${m.firstRecordAt || 'No start'} to ${m.lastRecordAt || 'no end'}. `
        + `Skipped ${m.skippedRecordCount}; dropped ${m.droppedRecordCount}. Download requested.`);
    } catch {
      setText('exportStatus', 'Local export unavailable. No file was requested.');
    } finally {
      exporting = false;
    }
  }

  chrome.storage.local.get(['observation', 'spot', 'logStatus', 'intervalSeconds', 'collectorStatus', 'enabled', 'collectorCommandId']).then(value => {
    state = value;
    document.getElementById('interval').value = Market.intervalSeconds(value.intervalSeconds);
    render();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, value] of Object.entries(changes)) state[key] = value.newValue;
    render();
    if (changes.logStatus) void refreshCompanion();
  });
  setInterval(render, 1000);
  void refreshCompanion();

  document.getElementById('exportJsonl').addEventListener('click', () => saveExport('jsonl'));
  document.getElementById('exportCsv').addEventListener('click', () => saveExport('csv'));
  document.getElementById('saveInterval').addEventListener('click', async () => {
    const value = Number(document.getElementById('interval').value);
    if (!Number.isInteger(value) || value < 1 || value > 60) {
      setText('intervalStatus', 'Enter an integer from 1 to 60.');
      return;
    }
    await chrome.storage.local.set({intervalSeconds:value});
    setText('intervalStatus', `Saved ${value}s.`);
  });
  document.getElementById('stop').addEventListener('click', async () => {
    activationGeneration++;
    const id = commandId();
    await chrome.storage.local.set({enabled:false, collectorCommandId:id});
    await notifyCollector(false, id);
  });
  document.getElementById('activate').addEventListener('click', async () => {
    if (activating) return;
    const generation = ++activationGeneration;
    const id = commandId();
    activating = true;
    document.getElementById('activate').disabled = true;
    try {
      const current = await chrome.storage.local.get(['eventTabId', 'spotTabId']);
      if (generation !== activationGeneration) return;
      await chrome.storage.local.set({collectorCommandId:id});
      if (generation !== activationGeneration) return;
      async function ensureTab(id, url) {
        if (id) {
          try {
            const tab = await chrome.tabs.get(id);
            const isSpot = url.endsWith('/crypto/BTC') && tab.url?.startsWith(url);
            const isEvent = !url.endsWith('/crypto/BTC')
              && (tab.url === 'https://robinhood.com/prediction-markets'
                || (tab.url?.startsWith('https://robinhood.com/events/')
                  && (tab.title?.startsWith('BTC 15 min') || tab.status === 'loading')));
            if (isSpot || isEvent) return id;
          } catch {}
        }
        return (await chrome.tabs.create({url, active:false})).id;
      }
      const eventTabId = await ensureTab(current.eventTabId, 'https://robinhood.com/prediction-markets');
      await chrome.storage.local.set({eventTabId});
      if (generation !== activationGeneration) return;
      const spotTabId = await ensureTab(current.spotTabId, 'https://robinhood.com/crypto/BTC');
      await chrome.storage.local.set({spotTabId});
      if (generation !== activationGeneration) return;
      await chrome.storage.local.remove(['rolloverPending', 'collectorRecovery']);
      if (generation !== activationGeneration) return;
      await notifyCollector(true, id);
      if (generation !== activationGeneration) return;
      await chrome.storage.local.set({enabled:true});
      if (generation !== activationGeneration) await chrome.storage.local.set({enabled:false});
    } finally {
      activating = false;
      document.getElementById('activate').disabled = false;
    }
  });
} else {
  for (const id of ['activate', 'stop', 'saveInterval', 'exportJsonl', 'exportCsv']) {
    document.getElementById(id).disabled = true;
  }
}
