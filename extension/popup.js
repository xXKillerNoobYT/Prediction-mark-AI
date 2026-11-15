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
  let providerStatus = null;
  let providerReachable = false;
  let providerCheckedAt = -Infinity;
  let entryStatus = null;
  let providerGeneration = 0;
  let panelBusy = false;
  let providerBusy = false;
  let nextProviderTick = 0;
  const isPanel = document.body.dataset?.surface === 'panel';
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
    const issued = providerStatus?.lastForecast;
    const localMatch = issued && issued.roundKey === observation?.roundKey
      && issued.inputFingerprint === PublicRecords.marketFingerprint(observation,status.spotContext);
    const valid = state.enabled === true && providerStatus?.running && providerStatus?.configured
      && providerReachable && Date.now()-providerCheckedAt < 3000 && status.usable
      && localMatch && Date.now() < Date.parse(issued.expiresAt);
    const rec = valid ? providerStatus.recommendation : null;
    setText('signal', rec ? `${rec.action} · ${rec.strength}/10 · ${rec.limitCents == null ? '—' : rec.limitCents+'¢'}`
      : providerStatus?.lastForecast ? 'WAIT · forecast stopped, stale, or changed' : 'No prediction');
    setText('provider', providerStatus?.configured
      ? `Jev ~typesafe/jev-latest ${providerStatus.state} · key configured in companion RAM` : 'Provider not connected · no model prediction');
    const meter = document.getElementById('strengthMeter');
    meter.hidden = !rec;
    if (rec) meter.value = rec.strength;
    setText('strengthLabel',rec ? `Strength ${rec.strength}/10 · heuristic, not win probability` : 'Strength unavailable');
    setText('entryGate', `Research entry: ${entryStatus?.state || 'unknown'} · hold ${entryStatus?.hold !== false}. Luna hold unchanged.`);
    setText('forecastDetails', providerStatus?.lastForecast
      ? `Last issued uncalibrated pYES ${providerStatus.lastForecast.probabilityYes}; action confidence is separate. `
        + `Input asOf ${providerStatus.lastForecast.inputAsOf}; expires ${providerStatus.lastForecast.expiresAt}. `
        + `Scenario only: 2¢ fee + 3¢ margin. No execution.` : 'No experimental outcome forecast issued.');
    setText('cadenceMode', isPanel && document.visibilityState === 'visible'
      ? 'Visible panel drives owned-tab collection; live cadence must be verified.'
      : 'Panel closed or hidden: page timers may have reduced cadence. Jev requests require a visible panel.');
    setText('screenshotStatus', `Screenshot capture unavailable; no image sent. Missing scans: `
      + `${providerStatus?.incompleteScans?.numerator || 0}/${providerStatus?.incompleteScans?.denominator || 0}. Legend ranges unavailable: safe DOM provenance unverified.`);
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
    setText('legendStatus','Legend price/ranges unavailable: safe public DOM provenance unverified. Today is not rolling 24h.');
    setText('missing', `Missing public fields: ${status.missing.length ? status.missing.join(', ') : 'none'}`);
    setText('collector', state.enabled === false ? 'Collector stopped'
      : `Collector ${state.enabled ? state.collectorStatus || 'waiting' : 'not activated'}`);
    setText('log', `Last write report: ${state.logStatus || companion?.logStatus || 'unknown'}`);
    setText('companionState', `Companion ${companionReachability}`
      + (companionCheckedAt ? ` at last check ${companionCheckedAt}` : ''));
    setText('logDestination', companion?.logDestination
      ? `Repository log: ${companion.logDestination}`
      : `Expected repository log: ${ExportData.LOG_HINT} · resolved destination unverified`);
    setText('reason', rec?.reasons?.join('. ') || 'Outcome forecasts are experimental and uncalibrated. No trade controls are exposed. BTC context is not the settlement source.');
  }

  async function refreshCompanion() {
    if (refreshing) return;
    refreshing = true;
    const generation = providerGeneration;
    try {
      const response = await fetch('http://127.0.0.1:8765/snapshot', {
        cache:'no-store', signal:AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('unavailable');
      companion = await response.json();
      companionReachability = 'reachable';
      try {
        const statusResponse = await fetch('http://127.0.0.1:8765/provider/status', {cache:'no-store',signal:AbortSignal.timeout(3000)});
        if (statusResponse.ok) {
          const value = await statusResponse.json();
          if (generation === providerGeneration) {
            providerStatus = value; providerReachable = true; providerCheckedAt = Date.now();
          }
        } else providerReachable = false;
        const entryResponse = await fetch('http://127.0.0.1:8765/entry', {cache:'no-store',signal:AbortSignal.timeout(3000)});
        if (entryResponse.ok) entryStatus = await entryResponse.json();
      } catch { providerReachable = false; }
    } catch {
      companion = null;
      providerReachable = false;
      companionReachability = 'unavailable';
    } finally {
      companionCheckedAt = new Date().toISOString();
      refreshing = false;
      render();
    }
  }

  async function providerPost(route, value) {
    const response = await fetch('http://127.0.0.1:8765' + route, {
      method:'POST', headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
      body:JSON.stringify(value), signal:AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('provider operation unavailable');
    return response.json();
  }
  async function providerControl(action) {
    const generation = ++providerGeneration;
    if (action === 'disconnect') document.getElementById('apiKey').value = '';
    if (action !== 'start' && providerStatus) providerStatus = {...providerStatus,running:false,recommendation:null};
    render();
    try {
      const value = await providerPost('/provider/control',{action,commandId:commandId()});
      if (generation !== providerGeneration) return;
      providerStatus = value;
      nextProviderTick = 0; render();
    } catch { setText('keyStatus','Jev control unavailable; no key echoed.'); }
  }
  async function visiblePanelTick() {
    if (!isPanel || document.visibilityState !== 'visible' || panelBusy) return;
    panelBusy = true;
    try { await chrome.runtime.sendMessage({type:'panelTick'}); }
    catch {} finally { panelBusy = false; }
    if (providerStatus?.running && !providerBusy && Date.now() >= nextProviderTick) {
      providerBusy = true;
      nextProviderTick = Date.now() + Market.intervalSeconds(providerStatus.settings?.intervalSeconds)*1000;
      try { await providerPost('/provider/tick',{}); }
      catch {} finally { providerBusy = false; }
    }
    await refreshCompanion();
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
  setInterval(()=>{ render(); void visiblePanelTick(); }, 1000);
  document.addEventListener?.('visibilitychange',()=>{render();void visiblePanelTick();});
  void refreshCompanion();

  document.getElementById('exportJsonl').addEventListener('click', () => saveExport('jsonl'));
  document.getElementById('exportCsv').addEventListener('click', () => saveExport('csv'));
  document.getElementById('saveKey').addEventListener('click', async () => {
    const input = document.getElementById('apiKey');
    const key = input.value;
    input.value = '';
    const generation = ++providerGeneration;
    try {
      const value = await providerPost('/provider/key',{key,commandId:commandId()});
      if (generation !== providerGeneration) return;
      providerStatus = value;
      setText('keyStatus','Key configured in companion RAM only. Requests remain stopped.');
      render();
    } catch { setText('keyStatus','Key setup unavailable. The input was cleared.'); }
  });
  document.getElementById('startJev').addEventListener('click',()=>providerControl('start'));
  document.getElementById('stopJev').addEventListener('click',()=>providerControl('stop'));
  document.getElementById('disconnectJev').addEventListener('click',()=>providerControl('disconnect'));
  document.getElementById('saveProviderSettings').addEventListener('click',async()=>{
    try {
      providerStatus = await providerPost('/provider/settings',{
        intervalSeconds:Number(document.getElementById('providerInterval').value),
        screenshotEnabled:document.getElementById('screenshotEnabled').checked,
        missingScanThreshold:Number(document.getElementById('missingScanThreshold').value),
      });
      setText('keyStatus','Settings saved. Screenshot capture remains unavailable.'); render();
    } catch { setText('keyStatus','Use integer cadence 1–60 and missing-scan threshold 1–10.'); }
  });
  for (const [id,value] of [['allowResearchEntry',{state:'none',hold:false}],['reportEntry',{state:'filled',hold:true}],['holdResearchEntry',{state:'unknown',hold:true}]]) {
    document.getElementById(id).addEventListener('click',async()=>{
      try {
        await providerPost('/entry',{...value,roundKey:companion?.roundKey});
        await refreshCompanion();
      } catch { setText('keyStatus','Current round acknowledgement unavailable.'); }
    });
  }
  document.getElementById('openCompact').addEventListener('click',()=>{
    chrome.windows.create({url:chrome.runtime.getURL('popup.html'),type:'popup',width:430,height:700});
  });
  document.getElementById('exportContext').addEventListener('click',async()=>{
    try {
      const response = await fetch('http://127.0.0.1:8765/context',{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if (!response.ok) throw Error('unavailable');
      const packet = await response.json();
      const url = URL.createObjectURL(new Blob([JSON.stringify(packet,null,2)],{type:'application/json'}));
      const anchor=document.createElement('a'); anchor.href=url; anchor.download='btc-public-context.json';
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(()=>URL.revokeObjectURL(url),1000);
      setText('exportStatus','Current public context export requested; each Jev call freezes its own asOf packet.');
    } catch { setText('exportStatus','Current public context unavailable.'); }
  });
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
    await providerControl('stop');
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
                  && /^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(tab.url)));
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
      await chrome.storage.local.set({enabled:true,collectorStatus:'waiting'});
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
