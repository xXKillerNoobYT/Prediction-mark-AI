'use strict';
const crypto = require('node:crypto');
const {requestForecast, recommendation, fingerprint} = require('./forecast.cjs');

function createProviderSession({getContext, appendForecast, getEligibility = () => ({state:'unknown', hold:true}), fetchImpl, now = Date.now}) {
  let key = '';
  let running = false;
  let generation = 0;
  let busy = false;
  let controller = null;
  let lastCommand = 0;
  let lastStartedAt = -Infinity;
  let lastForecast = null;
  let state = 'not_connected';
  let calls = 0, discarded = 0, cost = 0;
  let settings = {intervalSeconds:5, screenshotEnabled:false, missingScanThreshold:2};

  function cancel() { generation++; controller?.abort(); }
  function command(body) {
    if (!Number.isSafeInteger(body.commandId) || body.commandId < 1) throw Error('invalid command');
    if (body.commandId <= lastCommand) return false;
    lastCommand = body.commandId; return true;
  }
  function configure(body) {
    if (!command(body)) return status();
    if (typeof body.key !== 'string' || body.key.length < 8 || body.key.length > 512 || /[\s]/.test(body.key)) {
      throw Error('invalid provider configuration');
    }
    cancel(); key = body.key; running = false; state = 'configured_stopped';
    return status();
  }
  function control(body) {
    if (!['start', 'stop', 'disconnect'].includes(body.action)) throw Error('invalid control');
    if (!command(body)) return status();
    cancel();
    if (body.action === 'disconnect') key = '';
    running = body.action === 'start' && !!key;
    state = !key ? 'not_connected' : running ? 'running' : 'configured_stopped';
    return status();
  }
  function stop() { cancel(); running = false; state = key ? 'configured_stopped' : 'not_connected'; }
  function updateSettings(body) {
    if (!Number.isInteger(body.intervalSeconds) || body.intervalSeconds < 1 || body.intervalSeconds > 60
      || typeof body.screenshotEnabled !== 'boolean' || !Number.isInteger(body.missingScanThreshold)
      || body.missingScanThreshold < 1 || body.missingScanThreshold > 10) throw Error('invalid settings');
    settings = {intervalSeconds:body.intervalSeconds, screenshotEnabled:body.screenshotEnabled,
      missingScanThreshold:body.missingScanThreshold};
    return status();
  }
  function status() {
    let current = null;
    try { current = getContext(settings); } catch {}
    const valid = running && ['running','requesting'].includes(state) && lastForecast && current?.current.usable
      && current.current.observation.roundKey === lastForecast.forecast.roundKey
      && fingerprint(current) === lastForecast.forecast.inputFingerprint
      && now() < Date.parse(lastForecast.forecast.expiresAt);
    return {configured:!!key, running, requestInFlight:busy, state, settings:{...settings},
      calls, discarded, reportedCost:cost,
      recommendation:valid ? recommendation(lastForecast.result, current,
        getEligibility(current.current.observation.roundKey)) : null,
      lastForecast:lastForecast?.forecast || null,
      screenshot:current?.screenshot || {available:false},
      incompleteScans:current?.incompleteScans || null,
      contextBytes:current ? Buffer.byteLength(JSON.stringify(current)) : null};
  }
  async function tick() {
    if (!running || !key) return {status:'not_started'};
    if (busy) return {status:'busy'};
    if (now() - lastStartedAt < settings.intervalSeconds * 1000) return {status:'not_due'};
    const packet = getContext(settings);
    const observation = packet.current.observation;
    if (!packet.current.usable || !observation?.roundKey || packet.evidenceAvailability?.archiveStatus === 'unavailable') {
      state = 'waiting_for_current_data'; return {status:state};
    }
    const token = generation;
    const signature = fingerprint(packet);
    const expiry = Math.min(Date.parse(observation.observedAt) + 30000,
      Date.parse(packet.current.spotContext?.observedAt) + 30000, Date.parse(observation.window.end));
    const inputHash = crypto.createHash('sha256').update(JSON.stringify(packet)).digest('hex');
    busy = true; state = 'requesting'; lastStartedAt = now(); calls++;
    const active = new AbortController(); controller = active;
    const timeout = setTimeout(() => active.abort(), 5000);
    try {
      const result = await requestForecast(packet, key, active.signal, fetchImpl);
      cost += result.cost;
      const current = getContext(settings);
      if (token !== generation || !running || now() >= expiry || !current.current.usable
        || current.current.observation?.roundKey !== observation.roundKey
        || fingerprint(current) !== signature) {
        discarded++; return {status:'discarded'};
      }
      const at = new Date(now()).toISOString();
      const forecast = {kind:'uncalibrated', method:'jev-noul-v1', probabilityYes:result.probabilityYes,
        actionConfidence:result.confidence, strength:result.strength, model:result.model,
        inputTokens:result.inputTokens, reportedCost:result.cost, inputAsOf:packet.asOf,
        inputHash, inputFingerprint:signature, inputObservation:{...observation, spotContext:packet.current.spotContext}, roundKey:observation.roundKey,
        expiresAt:new Date(expiry).toISOString(), recommendation:recommendation(result, packet, getEligibility(observation.roundKey))};
      const reference = crypto.createHash('sha256').update(observation.roundKey + '|' + at).digest('hex');
      const record = {type:'forecast', at, reference, forecast};
      await appendForecast(record);
      if (token !== generation || !running) { discarded++; return {status:'discarded'}; }
      lastForecast = {...record, result}; state = 'running';
      return {status:'forecast_recorded'};
    } catch {
      if (token === generation) state = 'provider_unavailable';
      return {status:token === generation ? 'provider_unavailable' : 'discarded'};
    } finally {
      clearTimeout(timeout); if (controller === active) controller = null; busy = false;
    }
  }
  return {configure, control, stop, updateSettings, status, tick};
}
module.exports = {createProviderSession};
