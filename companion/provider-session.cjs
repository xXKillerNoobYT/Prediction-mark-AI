'use strict';
const crypto = require('node:crypto');
const {requestForecast, recommendation, fingerprint} = require('./forecast.cjs');
const {validateImage,freshResearchContext,IMAGE_TTL_MS} = require('./screenshot.cjs');
const {buildEstimate} = require('../extension/estimate.js');
const {inputExpiryMs,quoteStatuses} = require('../extension/public-records.js');

function createProviderSession({getContext, appendForecast, getEligibility = () => ({state:'unknown', hold:true}), fetchImpl, now = Date.now, credentialStore = null}) {
  let key = '';
  let running = false;
  let generation = 0;
  let busy = false;
  let controller = null;
  let lastCommand = 0;
  let state = 'not_connected';
  let lastStartedAt = -Infinity;
  let lastStartedRound = null;
  let savedKey = {supported:!!credentialStore?.supported, saved:false, reason:credentialStore?.supported ? 'not_saved' : 'unsupported'};
  if (credentialStore?.supported) {
    try {
      const restored = credentialStore.load();
      if (restored !== null) {
        if (!validKey(restored)) throw Error('invalid saved credential');
        key = restored; state = 'configured_stopped'; savedKey = {supported:true,saved:true,reason:'saved'};
      }
    } catch { savedKey = {supported:true,saved:false,reason:'restore_failed'}; }
  }
  let lastForecast = null;
  let calls = 0, discarded = 0, cost = 0;
  let settings = {intervalSeconds:5, screenshotEnabled:false, missingScanThreshold:2};
  let image = null;
  let lastImageAt = -Infinity;
  let imageReason = 'Screenshot fallback is off';
  let captureGrant = null;

  function cancel() { generation++; controller?.abort(); image = null; captureGrant = null; }
  function eligibleImageContext(packet) {
    return running && !!key && settings.screenshotEnabled && packet?.incompleteScans?.thresholdReached === true
      && freshResearchContext(packet, now()) && packet.evidenceAvailability?.archiveStatus !== 'unavailable';
  }
  function currentImage(packet) {
    const o = packet?.current?.observation;
    const staleImage = image && (image.metadata.roundKey !== o?.roundKey || image.metadata.sourceUrl !== o?.sourceUrl
      || now() < Date.parse(image.metadata.capturedAt) || now() - Date.parse(image.metadata.capturedAt) >= IMAGE_TTL_MS);
    const staleGrant = captureGrant && (captureGrant.generation !== generation
      || captureGrant.roundKey !== o?.roundKey || captureGrant.sourceUrl !== o?.sourceUrl
      || now() < captureGrant.issuedAt || now() - captureGrant.issuedAt >= IMAGE_TTL_MS);
    if ((image || captureGrant) && (!eligibleImageContext(packet) || staleImage || staleGrant)) {
      cancel(); imageReason = 'Image expired or current event changed; capture required';
    }
    return image;
  }
  function screenshotStatus(packet) {
    const availableImage = currentImage(packet);
    const requested = eligibleImageContext(packet);
    if (requested && !availableImage && !busy && now() - lastImageAt >= IMAGE_TTL_MS && !captureGrant) {
      captureGrant = {token:crypto.randomBytes(32).toString('hex'),issuedAt:now(),generation,
        roundKey:packet.current.observation.roundKey,sourceUrl:packet.current.observation.sourceUrl};
    }
    return {optedIn:settings.screenshotEnabled,requested,available:!!availableImage,
      kind:'about-settlement-terms',
      reason:!settings.screenshotEnabled ? 'Screenshot fallback is off' : !running || !key
        ? 'Start Jev before requesting a public About image' : !requested
          ? 'Waiting for repeated missing data and a fresh verified event' : availableImage
            ? 'About / settlement terms image ready; it does not verify prices or quotes' : imageReason,
      ...(availableImage ? {metadata:{...availableImage.metadata}} : {}),
      captureToken:captureGrant?.token || null,
      cooldownRemainingMs:Math.max(0, IMAGE_TTL_MS - (now() - lastImageAt))};
  }
  function acceptImage(body) {
    const packet = getContext(settings);
    currentImage(packet);
    if (!eligibleImageContext(packet)) throw Error('image capture not requested');
    if (busy || now() - lastImageAt < IMAGE_TTL_MS) throw Error('image capture cooldown');
    if (!captureGrant || body?.captureToken !== captureGrant.token
      || captureGrant.generation !== generation || Date.parse(body?.capturedAt) < captureGrant.issuedAt) {
      throw Error('capture token no longer current');
    }
    const candidate = validateImage(body,packet,now());
    image = candidate; captureGrant = null; lastImageAt = now(); imageReason = 'About / settlement terms image ready';
    return status();
  }
  function reconcileContext() {
    try { currentImage(getContext(settings)); }
    catch { if (image || captureGrant) { cancel(); imageReason = 'Current context unavailable; capture discarded'; } }
  }
  function command(body) {
    if (!Number.isSafeInteger(body.commandId) || body.commandId < 1) throw Error('invalid command');
    if (body.commandId <= lastCommand) return false;
    lastCommand = body.commandId; return true;
  }
  function validKey(value) {
    return typeof value === 'string' && value.length >= 8 && value.length <= 512 && !/\s/.test(value);
  }
  function configure(body) {
    if (!validKey(body?.key) || (body.remember !== undefined && typeof body.remember !== 'boolean')) throw Error('invalid provider configuration');
    if (!command(body)) return status();
    if (body.remember) {
      if (!credentialStore?.supported) { savedKey = {supported:false,saved:false,reason:'unsupported'}; throw Error('credential storage unavailable'); }
      try { credentialStore.save(body.key); savedKey = {supported:true,saved:true,reason:'saved'}; }
      catch { savedKey = {...savedKey,reason:'save_failed'}; throw Error('credential storage unavailable'); }
    }
    cancel(); key = body.key; running = false; state = 'configured_stopped';
    return status();
  }
  function forget(body) {
    if (!command(body)) return status();
    if (!credentialStore?.supported) throw Error('credential storage unavailable');
    try { credentialStore.forget(); savedKey = {supported:true,saved:false,reason:'not_saved'}; }
    catch { savedKey = {...savedKey,reason:'forget_failed'}; throw Error('credential storage unavailable'); }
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
    if (!settings.screenshotEnabled && (image || captureGrant)) cancel();
    imageReason = settings.screenshotEnabled ? 'Put the public About section in view to permit a verified crop' : 'Screenshot fallback is off';
    return status();
  }
  function status() {
    let current = null;
    try { current = getContext(settings); } catch {}
    const screenshot = screenshotStatus(current);
    const valid = running && ['running','requesting'].includes(state) && lastForecast && !lastForecast.forecast.researchOnly && current?.current.usable
      && current.current.observation.roundKey === lastForecast.forecast.roundKey
      && fingerprint(current) === lastForecast.forecast.inputFingerprint
      && now() < Date.parse(lastForecast.forecast.expiresAt);
    const originalQuotePacket=valid ? {...current,current:{...current.current,
      observation:lastForecast.forecast.inputObservation,
      quoteStatus:quoteStatuses(lastForecast.forecast.inputObservation,now())}} : current;
    const eligibleRecommendation = valid ? recommendation(lastForecast.result,originalQuotePacket,
      getEligibility(current.current.observation.roundKey)) : null;
    const estimate = buildEstimate(lastForecast?.forecast);
    const sameRound = !!(estimate && current?.current?.observation?.roundKey === estimate.roundKey);
    const inputsMatch = !!(sameRound && fingerprint(current) === lastForecast.forecast.inputFingerprint);
    const expired = !!(estimate && now() >= Date.parse(estimate.expiresAt));
    const reasonCodes = [
      ...(!estimate ? ['no_estimate'] : []),...(!running || !key ? ['provider_stopped'] : []),
      ...(!current || state === 'provider_unavailable' ? ['provider_unavailable'] : []),
      ...(estimate && !sameRound ? ['round_changed'] : []),...(sameRound && !inputsMatch ? ['inputs_changed'] : []),
      ...(expired ? ['expired'] : []),...(current && !current.current?.usable ? ['incomplete'] : []),
      ...(lastForecast?.forecast.researchOnly ? ['image_research'] : []),...(eligibleRecommendation?.reasonCodes || []),
    ];
    return {configured:!!key, running, requestInFlight:busy, state, savedKey:{...savedKey}, settings:{...settings},
      calls, discarded, reportedCost:cost,
      recommendation:eligibleRecommendation,
      lastForecast:lastForecast?.forecast || null,
      estimate,estimateValidity:{forecastCurrent:!!valid,eligible:!!eligibleRecommendation?.action?.startsWith('BUY '),
        sameRound,inputsMatch,expired,reasonCodes:[...new Set(reasonCodes)]},
      screenshot,
      incompleteScans:current?.incompleteScans || null,
      contextBytes:current ? Buffer.byteLength(JSON.stringify(current)) : null};
  }
  async function tick() {
    if (!running || !key) return {status:'not_started'};
    if (busy) return {status:'busy'};
    const packet = getContext(settings);
    const roundChanged = packet.current?.usable && packet.current.observation?.roundKey
      && lastStartedRound && packet.current.observation.roundKey !== lastStartedRound;
    if (!roundChanged && now() - lastStartedAt < settings.intervalSeconds * 1000) return {status:'not_due'};
    const observation = packet.current.observation;
    const attachedImage = currentImage(packet);
    const researchOnly = !packet.current.usable && !!attachedImage && eligibleImageContext(packet);
    if ((!packet.current.usable && !researchOnly) || !observation?.roundKey || packet.evidenceAvailability?.archiveStatus === 'unavailable') {
      state = 'waiting_for_current_data'; return {status:state};
    }
    if (attachedImage) {
      const {captureToken:unusedCaptureToken,...imageStatus} = screenshotStatus(packet);
      packet.screenshot = {...imageStatus,metadata:{...attachedImage.metadata},
        scope:'About / settlement terms only; not chart, current price, or executable quotes',researchOnly};
    }
    const token = generation;
    const signature = fingerprint(packet);
    const expiry = inputExpiryMs(observation,packet.current.spotContext,Date.parse(packet.asOf),attachedImage?.metadata||null);
    const inputHash = crypto.createHash('sha256').update(JSON.stringify(packet)).digest('hex');
    busy = true; state = 'requesting'; lastStartedAt = now(); lastStartedRound = observation.roundKey; calls++;
    const active = new AbortController(); controller = active;
    const timeout = setTimeout(() => active.abort(), 5000);
    try {
      const result = await requestForecast(packet, key, active.signal, fetchImpl, attachedImage);
      cost += result.cost;
      const current = getContext(settings);
      currentImage(current);
      if (token !== generation || !running || now() >= expiry || (!current.current.usable && !researchOnly)
        || (researchOnly && !eligibleImageContext(current))
        || current.current.observation?.roundKey !== observation.roundKey
        || fingerprint(current) !== signature) {
        discarded++; return {status:'discarded'};
      }
      const at = new Date(now()).toISOString();
      const forecast = {kind:'uncalibrated', method:'jev-noul-v1', probabilityYes:result.probabilityYes,
        actionConfidence:result.confidence, strength:result.strength, model:result.model,
        inputTokens:result.inputTokens, reportedCost:result.cost, inputAsOf:packet.asOf,
        inputHash, inputFingerprint:signature, inputObservation:{...observation, spotContext:packet.current.spotContext}, roundKey:observation.roundKey,
        expiresAt:new Date(expiry).toISOString(), recommendation:recommendation(result, packet, getEligibility(observation.roundKey)),
        ...(attachedImage ? {image:{...attachedImage.metadata},researchOnly} : {})};
      const reference = crypto.createHash('sha256').update(observation.roundKey + '|' + at).digest('hex');
      const record = {type:'forecast', at, reference, forecast};
      await appendForecast(record);
      if (token !== generation || !running) { discarded++; return {status:'discarded'}; }
      lastForecast = {...record, result}; state = 'running';
      if (attachedImage && image === attachedImage) { image = null; imageReason = 'Image sent; a fresh public crop is required for another request'; }
      return {status:'forecast_recorded'};
    } catch {
      if (token === generation) state = 'provider_unavailable';
      return {status:token === generation ? 'provider_unavailable' : 'discarded'};
    } finally {
      clearTimeout(timeout); if (controller === active) controller = null; busy = false;
    }
  }
  return {configure, forget, control, stop, updateSettings, status, tick, acceptImage, reconcileContext};
}
module.exports = {createProviderSession};
