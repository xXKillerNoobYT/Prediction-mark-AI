(function (root) {
  'use strict';
  const Market = typeof module !== 'undefined' ? require('./market.js') : root.Market;
  const RECORD_TYPES = new Set(['observation','spot','signal','forecast','acknowledgment','user_reported_outcome','review']);
const maxObservationAgeMs=15000;
function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw Error('invalid timestamp');
  }
  return new Date(value).toISOString();
}

function validWindow(window) {
  if (!window || Date.parse(window.end) - Date.parse(window.start) !== 900000) return null;
  return {start:timestamp(window.start), end:timestamp(window.end)};
}

function observationFreshnessMs(intervalSeconds) {
  return Number.isInteger(intervalSeconds) && intervalSeconds>=1 && intervalSeconds<=15
    ? Math.min(intervalSeconds*5000,maxObservationAgeMs) : null;
}

function observationTimeFresh(value, now, maxAgeMs) {
  const at=typeof value==='number'?value:Date.parse(value);
  return Number.isFinite(maxAgeMs) && maxAgeMs>=0 && at<=now && now-at<=maxAgeMs;
}

function sanitizeSpot(spot,maxAgeMs=4999) {
  if (!spot || !/^\$[\d,]+(?:\.\d{2})?$/.test(spot.price || '')) return null;
  try {
    const observedAt=timestamp(spot.observedAt),health=spot.sourceStatus?sanitizeSourceHealth(spot):{};
    let sourceEvidence;
    if(spot.sourceEvidence){
      const e=spot.sourceEvidence;
      if(e.kind!=='robinhood-public-btc'||e.pairId!=='3d961844-d360-45fc-989b-f6fca761d511'||e.symbol!=='BTCUSD')return null;
      const sourceUpdatedAt=timestamp(e.sourceUpdatedAt),receivedAt=timestamp(e.receivedAt);
      const source=Date.parse(sourceUpdatedAt),received=Date.parse(receivedAt),read=Date.parse(health.lastReadAt);
      if(sourceUpdatedAt!==health.lastSourceUpdateAt||!Number.isFinite(read)||source>received||received>read
        ||!observationTimeFresh(source,read,maxAgeMs)||!observationTimeFresh(received,read,maxAgeMs)||read>Date.parse(observedAt))return null;
      sourceEvidence={kind:e.kind,pairId:e.pairId,symbol:e.symbol,sourceUpdatedAt,receivedAt};
    }
    return {price:spot.price,observedAt,...health,...(sourceEvidence?{sourceEvidence}:{})};
  } catch {
    return null;
  }
}

function sanitizeSourceHealth(value) {
  const sourceStatus = ['unknown','fresh','stale','missing'].includes(value?.sourceStatus) ? value.sourceStatus : 'unknown';
  const date = name => {try {return timestamp(value?.[name]);} catch {return null;}};
  return {sourceStatus,lastReadAt:date('lastReadAt'),lastSourceUpdateAt:date('lastSourceUpdateAt')};
}
function sanitizeAcquisition(value) {
  if (!value || !Number.isSafeInteger(value.cycleId) || value.cycleId<0
    || typeof value.generation!=='string' || !/^[a-zA-Z0-9-]{1,80}$/.test(value.generation)) return null;
  try {
    const eventReadAt=timestamp(value.eventReadAt),spotReadAt=timestamp(value.spotReadAt);
    return {cycleId:value.cycleId,generation:value.generation,capturedAt:timestamp(value.capturedAt),eventReadAt,spotReadAt,
      pairSkewMs:Math.abs(Date.parse(eventReadAt)-Date.parse(spotReadAt)),status:value.status==='paired'?'paired':'incomplete'};
  } catch {return null;}
}
function sourceFresh(value, now, maxAgeMs=4999) {
  return value?.sourceStatus==='fresh' && Date.parse(value.lastSourceUpdateAt)<=Date.parse(value.lastReadAt)
    && observationTimeFresh(value.lastReadAt,now,maxAgeMs) && observationTimeFresh(value.lastSourceUpdateAt,now,maxAgeMs);
}

function publicStrings(values, pattern) {
  return Array.isArray(values)
    ? [...new Set(values.filter(value => typeof value === 'string'
      && value.length <= 120 && pattern.test(value)))].slice(0, 2)
    : [];
}

function sanitizeTicketQuote(witness,pair,evidence,window,validated){
  if(!witness||witness.side!==pair.side||witness.roundKey!==evidence.roundKey||witness.instrumentId!==evidence.instrumentId
    ||!Number.isFinite(pair.bid)||!Number.isFinite(pair.ask)||witness.bid!==pair.bid||witness.ask!==pair.ask)return null;
  const seen=typeof witness.observedAt==='string'?Date.parse(witness.observedAt):NaN;
  if(!(seen>=Date.parse(window.start)&&seen<Date.parse(window.end)&&seen<=validated&&validated-seen<5000))return null;
  return {side:pair.side,bid:pair.bid,ask:pair.ask,observedAt:new Date(seen).toISOString(),roundKey:evidence.roundKey,instrumentId:evidence.instrumentId};
}

function sanitizeQuoteEvidence(value,observation,terms,window,pairTime,pair,maxAgeMs){
  const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const network=value?.kind==='companion-public-book';
  if(!value||!['public-marketdata','companion-public-book'].includes(value.kind)||!uuid.test(value.eventId||'')||!uuid.test(value.instrumentId||'')
    ||!Market.matchesQuoteSymbol(value.symbol,terms)||!network&&!['YES','NO'].includes(value.domCorroboratedSide)
    ||!terms||value.sourceUrl!==observation.sourceUrl||value.roundKey!==Market.roundKey(window,terms.threshold,observation.sourceUrl)
    ||observation.exchangeContractId&&observation.exchangeContractId!==value.instrumentId)return null;
  try{
    const sourceUpdatedAt=timestamp(value.sourceUpdatedAt),receivedAt=timestamp(value.receivedAt),validatedAt=timestamp(value.validatedAt);
    const proofAt=timestamp(network?value.identityVerifiedAt:value.domCorroboratedAt??value.validatedAt),corroborated=Date.parse(proofAt);
    const source=Date.parse(sourceUpdatedAt),received=Date.parse(receivedAt),validated=Date.parse(validatedAt);
    if(sourceUpdatedAt!==pairTime||source<Date.parse(window?.start)||source>=Date.parse(window?.end)
      ||validated>Date.parse(observation.observedAt)||!observationTimeFresh(source,validated,maxAgeMs)
      ||!observationTimeFresh(received,validated,maxAgeMs)||corroborated>validated||validated-corroborated>=5000
      ||corroborated<Date.parse(window?.start)||corroborated>=Date.parse(window?.end))return null;
    const proof={};
    if(network){
      const metadataReceivedAt=timestamp(value.metadataReceivedAt),metadata=Date.parse(metadataReceivedAt);
      if(source>received||metadata<Date.parse(window.start)||metadata>validated||validated-metadata>=5000)return null;
      proof.identityVerifiedAt=proofAt;proof.metadataReceivedAt=metadataReceivedAt;
    }else{
      proof.domCorroboratedSide=value.domCorroboratedSide;
      if(value.domCorroboratedAt)proof.domCorroboratedAt=proofAt;
    }
    const optional={};
    if(value.quoteState!==undefined){
      if(!['active','inactive'].includes(value.quoteState)
        ||value.eventState!==undefined&&value.eventState!=='ARSENAL_EVENT_STATE_ACTIVE'
        ||value.contractTradability!==undefined&&value.contractTradability!=='EVENT_CONTRACT_TRADABILITY_TRADABLE'
        ||value.quoteState==='inactive'&&(!network||value.eventState!=='ARSENAL_EVENT_STATE_ACTIVE'
          ||value.contractTradability!=='EVENT_CONTRACT_TRADABILITY_TRADABLE'))return null;
      optional.quoteState=value.quoteState;
      if(network&&value.quoteState==='inactive'){
        const witness=sanitizeTicketQuote(value.nativeTicketQuote,pair,value,window,validated);
        if(witness)optional.nativeTicketQuote=witness;
      }
      if(value.eventState!==undefined)optional.eventState=value.eventState;
      if(value.contractTradability!==undefined)optional.contractTradability=value.contractTradability;
    }else if(value.eventState!==undefined||value.contractTradability!==undefined)return null;
    for(const key of ['bidVenueTimestamp','askVenueTimestamp'])if(value[key]!=null)optional[key]=timestamp(value[key]);
    return {kind:value.kind,eventId:value.eventId,instrumentId:value.instrumentId,symbol:value.symbol,
      sourceUrl:value.sourceUrl,roundKey:value.roundKey,sourceUpdatedAt,receivedAt,validatedAt,...proof,...optional};
  }catch{return null;}
}

function sanitizeObservation(observation,maxAgeMs=4999) {
  const o = observation;
  if (!o || !/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(o.sourceUrl)) {
    throw Error('invalid event URL');
  }
  const window = validWindow(o.window);
  const title = typeof o.title === 'string'
    && /^BTC 15 min · \d{1,2}:\d{2}\s*(AM|PM)?[–-]\d{1,2}:\d{2}\s*(AM|PM) (EST|EDT)$/.test(o.title)
    ? o.title : null;
  let terms = null;
  if (o.terms && Market.normalizeThreshold(o.terms.threshold)
    && typeof o.terms.condition === 'string' && o.terms.condition.length < 1500) {
    const display=o.terms.displayThreshold||o.terms.threshold;
    if(Market.normalizeThreshold(display)===Market.normalizeThreshold(o.terms.threshold)){
      const question = `Will the price of Bitcoin be at or above the $${display} target price? `;
      terms = Market.parseAbout(question + o.terms.condition, title, window);
    }
  }
  const pairs = [];
  const allowedConflicts = ['Quote threshold conflicts with About','Conflicting quotes for one side',
    'Quote timestamp or provenance not verified'];
  const conflicts = Array.isArray(o.conflicts) ? o.conflicts.filter(value=>allowedConflicts.includes(value)) : [];
  const observedAt = timestamp(o.observedAt);
  for (const pair of Array.isArray(o.pairs) ? o.pairs.slice(0, 8) : []) {
    if (!pair || !['YES', 'NO'].includes(pair.side)) continue;
    const label = `${pair.side === 'YES' ? 'Yes' : 'No'} · $${pair.threshold} ${pair.condition}`;
    const parsed = Market.quoteValues(label, pair.bid, pair.ask);
    if (!parsed) continue;
    let pairTime;
    try { pairTime = timestamp(pair.observedAt === undefined ? observedAt : pair.observedAt); } catch { continue; }
    const publicFeed=['page-public-feed','companion-public-book'].includes(pair.provenance);
    const quoteEvidence=publicFeed?sanitizeQuoteEvidence(pair.quoteEvidence,o,terms,window,pairTime,parsed,maxAgeMs):null;
    if (Date.parse(pairTime) > Date.parse(observedAt)
      ||publicFeed&&(!quoteEvidence||(pair.provenance==='companion-public-book')!==(quoteEvidence.kind==='companion-public-book'))
      || (pair.provenance !== undefined && !['visible-dom','legacy-observation','page-public-feed','companion-public-book'].includes(pair.provenance))) {
      conflicts.push('Quote timestamp or provenance not verified');
      continue;
    }
    if (terms && parsed.threshold !== terms.threshold) {
      conflicts.push('Quote threshold conflicts with About');
      continue;
    }
    const existing = pairs.find(value => value.side === parsed.side);
    if (existing && (existing.bid !== parsed.bid || existing.ask !== parsed.ask
      || existing.threshold !== parsed.threshold)) conflicts.push('Conflicting quotes for one side');
    if (!existing) pairs.push({...parsed,
      thresholdProvenance: pair.thresholdProvenance === 'About' && terms ? 'About' : 'quote',
      observedAt:pairTime,provenance:pair.provenance || 'legacy-observation',...(quoteEvidence?{quoteEvidence}:{})});
  }
  const thresholds = [...new Set(pairs.map(pair => pair.threshold))];
  const threshold = terms?.threshold || (thresholds.length === 1 ? thresholds[0] : null);
  const instrumentIds=[...new Set(pairs.map(pair=>pair.quoteEvidence?.instrumentId).filter(Boolean))];
  if(instrumentIds.length>1)conflicts.push('Quote timestamp or provenance not verified');
  const exchangeContractId=conflicts.length?null:instrumentIds.length===1?instrumentIds[0]:null;
  return {
    sourceUrl:o.sourceUrl,
    eventId:o.sourceUrl.split('/').pop(),
    observedAt,
    title,
    window,
    terms,
    threshold,
    thresholdProvenance:terms ? 'About' : threshold ? 'quote' : null,
    roundKey:Market.roundKey(window, threshold, o.sourceUrl),
    exchangeContractId,
    labels:publicStrings(o.labels, /^(Yes|No) · \$(?:[\d,.]+|TBD) (?:or above|or below)$/),
    quotes:publicStrings(o.quotes, /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/),
    pairs:conflicts.length ? [] : pairs,
    selectedSide:conflicts.length ? null : ['YES','NO'].includes(o.selectedSide)
      && pairs.some(pair=>pair.side===o.selectedSide) ? o.selectedSide
        : o.selectedSide === undefined && pairs.length === 1 ? pairs[0].side : null,
    spotContext:sanitizeSpot(o.spotContext,maxAgeMs),
    ...(o.sourceHealth ? {sourceHealth:sanitizeSourceHealth(o.sourceHealth)} : {}),
    ...(o.acquisition ? {acquisition:sanitizeAcquisition(o.acquisition)} : {}),
    conflicts:[...new Set(conflicts)],
    unknownGaps:[
      ...(!terms ? ['Settlement rules not verified'] : []),
      ...(!exchangeContractId?['Exchange contract identifier unknown']:[]),
      'Actual fees and outcome forecast unknown',
    ],
  };
}

function mergeObservations(previous, incoming,maxAgeMs=4999) {
  const next = sanitizeObservation(incoming,maxAgeMs);
  let prior;
  try { prior = sanitizeObservation(previous,maxAgeMs); } catch { return next; }
  // A cached opposite side is only meaningful within the same verified event.
  // Current terms remain authoritative; a missing/conflicting new About block
  // cannot be repaired by silently carrying an earlier one forward.
  if (!prior.terms || !next.terms || !prior.roundKey || prior.roundKey !== next.roundKey
    || prior.sourceUrl !== next.sourceUrl || prior.threshold !== next.threshold
    || prior.conflicts.length || next.conflicts.length) return next;
  const sameTimeConflict=next.pairs.some(pair=>prior.pairs.some(old=>old.side===pair.side
    && old.observedAt===pair.observedAt && (old.bid!==pair.bid || old.ask!==pair.ask)));
  if(sameTimeConflict)return sanitizeObservation({...next,pairs:[...next.pairs,...prior.pairs]},maxAgeMs);
  const sides = new Set(next.pairs.map(pair=>pair.side));
  const retained = prior.pairs.filter(pair=>!sides.has(pair.side)
    && Date.parse(pair.observedAt) <= Date.parse(next.observedAt));
  return sanitizeObservation({...next,pairs:[...next.pairs,...retained]},maxAgeMs);
}

function quoteStatuses(observation, now, maxAgeMs=30000, inclusive=false) {
  const result = {};
  for (const side of ['YES','NO']) {
    const pair = observation?.pairs?.find(value=>value.side===side);
    const observedAt = pair?.observedAt ?? observation?.observedAt;
    const time = pair ? Date.parse(observedAt) : NaN;
    const ageMs = Number.isFinite(time) ? now - time : null;
    const inWindow = time >= Date.parse(observation?.window?.start) && time < Date.parse(observation?.window?.end)
      &&now>=Date.parse(observation?.window?.start)&&now<Date.parse(observation?.window?.end);
    const timely = inWindow && (inclusive ? observationTimeFresh(time,now,maxAgeMs)
      : ageMs !== null && ageMs >= 0 && ageMs < maxAgeMs);
    const fieldStatus = field => !Number.isFinite(pair?.[field]) ? 'unavailable' : timely ? 'fresh' : 'stale';
    const bidStatus=fieldStatus('bid'),askStatus=fieldStatus('ask');
    result[side] = {status:bidStatus==='unavailable' && askStatus==='unavailable' ? 'unavailable' : timely ? bidStatus==='fresh' && askStatus==='fresh' ? 'fresh' : 'partial' : 'stale',bidStatus,askStatus,
      observedAt:pair ? observedAt : null,ageMs,bid:pair?.bid ?? null,ask:pair?.ask ?? null,
      provenance:pair ? pair.provenance || 'legacy-observation' : null};
  }
  return result;
}

function inputExpiryMs(observation, spot, asOf, image = null) {
  const quotes = quoteStatuses(observation,asOf);
  const fresh = ['YES','NO'].filter(side=>quotes[side].bidStatus==='fresh'||quotes[side].askStatus==='fresh')
    .map(side=>Date.parse(quotes[side].observedAt)+30000);
  return Math.min(Date.parse(observation?.observedAt)+30000,Date.parse(spot?.observedAt)+30000,
    Date.parse(observation?.window?.end),...fresh,
    image ? Date.parse(image.capturedAt)+15000 : Infinity);
}

const promotionRefusals=new Set(['promotion_superseded','promotion_inactive','promotion_busy',
  'promotion_session_mismatch','promotion_market_unverified','promotion_context_unavailable','promotion_proof_mismatch',
  'promotion_scope_refused','promotion_confirmation_failed','promotion_scope_incident','promotion_scope_capture',
  'promotion_scope_market','promotion_scope_history','promotion_scope_persistence']);
const transitionReasons=new Set(['observer_replaced','observer_generation_changed','provider_purpose_changed','incident_changed',
  'ratings_binding_unverified','ratings_inputs_unavailable','countdown_anchor_changed','countdown_deadline_changed','countdown_limit_changed',
  'countdown_phase_changed','successor_contract_unverified','provider_transition_unverified','provider_status_timeout',
  'private_state_unverified','private_read_unavailable','private_data_stale','private_identity_unverified','private_state_unknown',
  'context_read_stale','automatic_context_unavailable','order_not_idle','order_pending','manual_edit','previous_round_unresolved',
  'own_submission_unresolved','session_unverified','forecast_unavailable_or_changed','native_pause_pending']);
const sanitizeTransitionReason=value=>transitionReasons.has(value)?value:null;
const sanitizePromotionRefusal=value=>promotionRefusals.has(value)?value:null;
const entryDiagnosticReasons=new Set(['waiting_for_market','provider_busy','checking_order_proof',
  'own_submission_unresolved','current_market_unverified','own_ledger_unavailable','private_identity_unverified',
  'native_pause_unconfirmed','prior_order_proof_refused','proof_expired','forecast_unavailable_or_changed',
  'automatic_not_ready','ticket_unverified','coverage_unverified','spending_limit_reached','loss_limit_reached','loss_budget_unverified','declared_pool_required','private_data_stale','order_pending','execution_uncertain']);
const entryChecks=new Set(['eligible','below_threshold','fresh_quote_required','other_gate']);
const entrySubmissionStages=new Set(['commit_requested','not_clicked','pending_receipt','partial_receipt','filled_receipt',
  'terminal_receipt','execution_uncertain']);
function sanitizeEntryDiagnostics(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null;
  const result={};
  if (['held','forecast'].includes(value.phase)) {
    result.phase=value.phase;
    result.reason=sanitizePromotionRefusal(value.reason)??(entryDiagnosticReasons.has(value.reason)?value.reason:'other_gate');
  }
  if (Number.isInteger(value.threshold)&&value.threshold>=1&&value.threshold<=10
    &&entryChecks.has(value.YES)&&entryChecks.has(value.NO)) {
    Object.assign(result,{threshold:value.threshold,YES:value.YES,NO:value.NO});
  }
  if (entrySubmissionStages.has(value.lastSubmission)) result.lastSubmission=value.lastSubmission;
  if (result.lastSubmission&&['not_clicked','pending_receipt','partial_receipt','filled_receipt','terminal_receipt',
    'awaiting_receipt','reference_pending','completion_unlinked'].includes(value.lastReceipt))result.lastReceipt=value.lastReceipt;
  return Object.keys(result).length?result:null;
}
function sanitizeRolloverMarkers(value) {
  const keys=['windowGap','marketBoundary','providerWait'];
  return value&&typeof value==='object'&&!Array.isArray(value)&&keys.every(key=>typeof value[key]==='boolean')
    ?Object.fromEntries(keys.map(key=>[key,value[key]])):null;
}

const manualUiBlockers=new Set(['ratings_only','ticket_unverified','coverage_unverified','provider_busy','private_identity_unverified','private_data_stale','ticket_target_pending','ticket_contract_identity','ambiguous_ticket','current_market_not_verified',
  'review_pending','awaiting_receipt','review_fields_unverified','review_mapping_unavailable','review_not_verified','review_changed','quote_changed',
  'proposal_changed','proposal_expired','review_expired','reviewed_edge_unverified','review_control_unavailable','native_entry_quote_unverified',
  'ticket_quantity_unverified','ticket_write_unverified','side_control_unavailable','selected_action_unverified',
  'private_read_unverified','workflow_stopped','review_or_proposal_changed','edit_review_control_unavailable',
  'fresh_entry_evidence_required','quote_state_unverified','reviewed_edge_not_positive','entry_threshold_invalid',
  'current_market_unverified','entry_edge_not_positive','no_eligible_opportunity','entry_quantity_invalid','opposite_entry_fill_unresolved',
  'own_quarter_identity_changed','current_entry_already_attempted','unrecognized_blocker','order_action_in_progress','jev_control_pending','observations_stopped',
  'run_status_unverified','run_change_in_progress','waiting_for_fresh_data','auto_mode_active','safety_paused','position_needs_verification','proposal_unavailable',
  'manual_run_unknown','manual_run_stopped','manual_run_paused','manual_run_starting','manual_run_completed',
  'not_started','source_recovery_wait','workflow_status_unavailable','stop_unconfirmed','countdown_complete','pending_next_cycle','user_stopped',
  'clock_changed','session_changed','spending_limit_reached','loss_limit_reached','loss_budget_unverified','source_or_safety_paused','automatic_paused','jev_paused','jev_not_connected',
  'countdown_unverified','startup_waiting_for_sources','startup_waiting_for_forecast','startup_data_unavailable','startup_forecast_unavailable',
  'workflow_start_failed','automatic_not_ready','execution_uncertain','live_inputs_unavailable','model_action_unverified','forecast_unavailable_or_changed',
  'fresh_observed_quote_required','strength_below_entry_threshold','opposite_position_held','ask_above_maximum','limit_unavailable',
  'sizing_settings_invalid','sizing_quote_unavailable','auto_sizing_not_configured','quantity_outside_budget','own_ledger_unavailable',
  'declared_pool_required','own_run_unavailable','own_submission_unresolved','own_order_pending','own_fees_unknown','own_contract_conflict',
  'own_opposite_positions','declared_cap_exceeded','run_cap_exceeded','price_cap_exceeded','entry_limit_reached','order_state_unknown',
  'order_submission_pending','position_state_unknown','order_pending','order_exposure_unknown','opposite_entry_exposure','research_entry_held']);
function manualUiBlocker(value){return value===null?null:manualUiBlockers.has(value)?value:'unrecognized_blocker';}
const manualUiTicketReasons=new Set(['ticket_not_open','current_market_not_verified','contracts_or_limit_price_label','ticket_contract_identity','ticket_target_pending',
  'ambiguous_ticket','selected_side_or_action','limit_price_unit','buy_in_contracts','time_in_force','unknown']);
function manualUiTicketReason(value){return manualUiTicketReasons.has(value)?value:'unknown';}
const ticketIdentityReasons=new Set(['market_disabled','market_terms','market_route','market_window','market_heading',
  'split_heading','split_form','split_direction_only','split_target','split_fields','split_units','split_action',
  'split_quote','split_book','split_summary','split_about','split_venue']);
const panelStartupCodes=new Set(['HOST_NOT_INSTALLED','HOST_PERMISSION_REQUIRED','HOST_ORIGIN_REJECTED','HOST_PROTOCOL_REJECTED','HOST_CONFIG_UNVERIFIED',
  'SOURCE_MISMATCH','NODE_MISMATCH','WINDOWS_USER_MISMATCH','PORT_OWNER_UNVERIFIED','MULTIPLE_COMPANIONS','STARTUP_BUSY','STARTUP_TIMEOUT',
  'STARTUP_BUDGET_EXHAUSTED','MAINTENANCE_HOLD','COMPANION_READY','HOST_DISCONNECTED','HOST_RESPONSE_UNVERIFIED','HOST_STATE_UNAVAILABLE','HOST_TRANSPORT_UNAVAILABLE',
  'HOST_REQUEST_EXPIRED','HOST_UNAVAILABLE','COMPANION_IDENTITY_UNVERIFIED','NEW_COMPANION_NOT_STOPPED','STARTUP_FAILED','LAUNCH_RECONCILIATION_REQUIRED']);
function sanitizeManualUiDiagnostic(value){
  const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===keys.slice().sort().join(',');
  const v2=value?.version===2,contextKeys=['bookPresent','bookTagged','bookReady','activeRun','nativeBindingPresent'];
  const failed=v2&&Object.hasOwn(value,'lastBuy');
  const startup=v2&&Object.hasOwn(value,'startup');
  if(startup&&(!exact(value.startup,['state','code','checkedAt'])
    ||!['unavailable','starting','blocked','ready_preserved','ready_started'].includes(value.startup.state)
    ||!panelStartupCodes.has(value.startup.code)||value.startup.checkedAt!==null&&(!Number.isSafeInteger(value.startup.checkedAt)
      ||value.startup.checkedAt<0||value.startup.checkedAt>value.capturedAt)))throw Error('invalid manual UI diagnostic');
  if(failed&&(!exact(value.lastBuy,['side','stage','reason'])||!['YES','NO'].includes(value.lastBuy.side)
    ||!['ticket','prepare','review'].includes(value.lastBuy.stage)||!manualUiBlockers.has(value.lastBuy.reason)))throw Error('invalid manual UI diagnostic');
  if(!exact(value,['version','view','sequence','capturedAt','surface','buy','context','privateStatus',...(v2?['ticket']:[]),...(failed?['lastBuy']:[]),...(startup?['startup']:[])])||![1,2].includes(value.version)
    ||typeof value.view!=='string'||! /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.view)
    ||!Number.isSafeInteger(value.sequence)||value.sequence<1||!Number.isSafeInteger(value.capturedAt)||value.capturedAt<0
    ||!['panel','legacy-popup'].includes(value.surface)||!['OFF','ARMED','SYNCING','PAUSED','unknown'].includes(value.privateStatus)
    ||!exact(value.buy,['YES','NO'])||!exact(value.context,[...contextKeys,...(v2?['verification']:[])])
    ||contextKeys.some(key=>typeof value.context[key]!=='boolean'))throw Error('invalid manual UI diagnostic');
  if(v2){
    const verification=value.context.verification,ticket=value.ticket;
    const detail=ticket&&Object.hasOwn(ticket,'identityReason');
    if(detail&&(ticket.reason!=='current_market_not_verified'||!ticketIdentityReasons.has(ticket.identityReason)))
      throw Error('invalid manual UI diagnostic');
    if(!exact(verification,['nativeFresh','bookFresh','bookSchema','bookRoundComplete','nativeMatchesPublic','bookMatchesNative'])
      ||Object.values(verification).some(v=>typeof v!=='boolean')||!exact(ticket,['state','reason',...(detail?['identityReason']:[])])
      ||!(ticket.state==='verified'&&ticket.reason==='none'||ticket.state==='unverified'&&manualUiTicketReasons.has(ticket.reason)
        ||ticket.state==='unknown'&&ticket.reason==='unknown'))throw Error('invalid manual UI diagnostic');
  }
  const buy={};for(const side of ['YES','NO']){
    const v=value.buy[side];
    if(v!==null&&(!exact(v,['hidden','disabled','blocker'])||typeof v.hidden!=='boolean'||typeof v.disabled!=='boolean'
      ||v.blocker!==null&&!manualUiBlockers.has(v.blocker)||v.disabled!==(v.blocker!==null)))throw Error('invalid manual UI diagnostic');
    buy[side]=v===null?null:{hidden:v.hidden,disabled:v.disabled,blocker:v.blocker};
  }
  return {version:value.version,view:value.view,sequence:value.sequence,capturedAt:value.capturedAt,surface:value.surface,buy,
    ...(failed?{lastBuy:{...value.lastBuy}}:{}),
    ...(startup?{startup:{...value.startup}}:{}),
    context:{...value.context,...(v2?{verification:{...value.context.verification}}:{})},privateStatus:value.privateStatus,...(v2?{ticket:{...value.ticket}}:{})};
}

function sanitizeCollectorDiagnostics(value) {
  const actions=['NONE','OBSERVE','WAIT','CLICK_CURRENT','RELOAD','FIND_CURRENT'];
  const feedReasons=['dom_binding_missing','round_not_current','event_url_invalid','ambiguous_contract',
    'metadata_not_matched','conflicting_quote','quote_missing','quote_identity_or_state','quote_stale',
    'dom_quote_not_corroborated','reader_unavailable','invalid_feed','validation_failed','read_failed'];
  if (!['title_guard','closed_window','event','hub'].includes(value?.phase)
    || !actions.includes(value.plannedAction) || !actions.includes(value.attemptedAction)) throw Error('invalid collector diagnostic');
  const count=(name,max)=>Number.isInteger(value[name])&&value[name]>=0&&value[name]<=max?value[name]:null;
  const flag=name=>typeof value[name]==='boolean'?value[name]:null;
  let sourceUrl=null;
  try {
    const url=new URL(value.sourceUrl);
    if(url.origin==='https://robinhood.com'&&!url.username&&!url.password
      &&/^\/(?:events\/[A-Za-z0-9-]{1,200}|prediction-markets\/?|crypto\/BTC)$/.test(url.pathname))sourceUrl=url.origin+url.pathname;
  }catch{}
  const time=name=>{try{return value[name]?timestamp(value[name]):null;}catch{return null;}};
  const titleChecks=['heading','split_heading','tab_title','heading_missing','heading_conflict',
    'heading_ambiguous','about_unverified','book_unverified'];
  const headingReasons=['title_missing','title_prefix','heading_count','split_count','label','url_path','url_query',
    'range_missing','range_multiple','range_mismatch','range_order','source_missing','source_multiple','source_link',
    'source_mismatch','target_missing','target_mismatch','card_missing','card_multiple','card_condition','card_target',
    'date_conflict','slug_mismatch'];
  return {at:timestamp(value.at),phase:value.phase,titleRecognized:flag('titleRecognized'),
    ...(titleChecks.includes(value.titleCheck)?{titleCheck:value.titleCheck}:{}),
    ...(value.phase==='title_guard'&&['heading_missing','heading_conflict','heading_ambiguous','about_unverified'].includes(value.titleCheck)
      &&headingReasons.includes(value.headingReason)?{headingReason:value.headingReason}:{}),
    windowVerified:flag('windowVerified'),termsVerified:flag('termsVerified'),observedSideCount:count('observedSideCount',2),
    pairedQuoteCount:count('pairedQuoteCount',2),currentControlCount:count('currentControlCount',1000),
    selectedSide:['YES','NO'].includes(value.selectedSide)?value.selectedSide:null,
    plannedAction:value.plannedAction,attemptedAction:value.attemptedAction,recoveryAttemptCount:count('recoveryAttemptCount',3),
    sourceUrl,windowStart:time('windowStart'),windowEnd:time('windowEnd'),
    publicFeedStatus:['not_checked','verified','unavailable','error'].includes(value.publicFeedStatus)?value.publicFeedStatus:null,
    publicFeedReason:feedReasons.includes(value.publicFeedReason)?value.publicFeedReason:null,
    discoveryCandidateCount:count('discoveryCandidateCount',1000)};
}

function sanitizeStrengthEvidence(value, displayStrength) {
  const bins=Array.from({length:10},(_,i)=>String(i));
  if (!value || !Number.isFinite(value.score) || value.score<0 || value.score>9
    || !Number.isFinite(value.confidence) || value.confidence<0 || value.confidence>1
    || !value.probabilities || Array.isArray(value.probabilities) || Object.keys(value.probabilities).length!==10
    || !bins.every(key=>Number.isFinite(value.probabilities[key]) && value.probabilities[key]>=0 && value.probabilities[key]<=1)
    || Math.abs(bins.reduce((sum,key)=>sum+value.probabilities[key],0)-1)>0.001
    || (displayStrength!==undefined && displayStrength!==Math.min(10,Math.max(1,Math.round(value.score)+1)))) {
    throw Error('invalid strength evidence');
  }
  return {score:value.score,confidence:value.confidence,
    probabilities:Object.fromEntries(bins.map(key=>[key,value.probabilities[key]]))};
}

function sanitize(record,maxAgeMs=4999) {
  if (!record || !RECORD_TYPES.has(record.type)) throw Error('invalid record');
  const out = {type:record.type, at:timestamp(record.at)};
  if (record.evidenceReceivedAt) out.evidenceReceivedAt = timestamp(record.evidenceReceivedAt);
  if (record.type === 'observation') {
    out.observation = sanitizeObservation(record.observation,maxAgeMs);
  } else if (record.type === 'spot') {
    out.spot = sanitizeSpot(record.spot,maxAgeMs);
    if (!out.spot) throw Error('invalid spot');
  } else if (record.type === 'forecast') {
    const f = record.forecast;
    if (!f || !/^[a-f0-9]{64}$/.test(record.reference || '')
      || !Number.isFinite(f.probabilityYes) || f.probabilityYes < 0 || f.probabilityYes > 1
      || !Number.isFinite(f.actionConfidence) || f.actionConfidence < 0 || f.actionConfidence > 1
      || !Number.isInteger(f.strength) || f.strength < 1 || f.strength > 10
      || !/^(?:~)?typesafe\/jev[-\w.]+$/.test(f.model || '')
      || !/^[a-f0-9]{64}$/.test(f.inputHash || '')
      || !Number.isFinite(f.reportedCost) || f.reportedCost < 0) throw Error('invalid forecast');
    const input = sanitizeObservation(f.inputObservation);
    const inputAsOf = timestamp(f.inputAsOf);
    if (!input.roundKey || input.roundKey !== f.roundKey || Date.parse(inputAsOf) > Date.parse(out.at)
      || Date.parse(input.observedAt) > Date.parse(inputAsOf)) throw Error('invalid forecast binding');
    const r = f.recommendation;
    if (!r || !['WAIT','BUY YES','BUY NO'].includes(r.action)) throw Error('invalid recommendation');
    const limit = value => Number.isInteger(value) && value >= 1 && value <= 99 ? value : null;
    const recommendation = {action:r.action, strength:f.strength,
      side:r.action === 'WAIT' ? null : r.action.slice(4),
      limitCents:r.action === 'WAIT' ? null : limit(r.limitCents),
      method:'jev-noul-v1', uncalibrated:true, executionEnabled:false,
      reasons:['2¢ opening fee and 3¢ margin are hypothetical', 'No financial execution']};
    if (r.action !== 'WAIT' && (recommendation.limitCents === null || f.strength < 7)) throw Error('invalid entry candidate');
    if (f.strength === 6 && ['YES','NO'].includes(r.watchSide)) {
      recommendation.watchSide = r.watchSide; recommendation.watchLimitCents = limit(r.watchLimitCents);
    }
    let image = null;
    if (f.image) {
      const value = f.image;
      const capturedAt = timestamp(value.capturedAt);
      if (value.kind !== 'about-settlement-terms' || !/^[a-f0-9]{64}$/.test(value.imageHash || '')
        || value.roundKey !== input.roundKey || value.sourceUrl !== input.sourceUrl
        || !Number.isInteger(value.width) || value.width < 256 || value.width > 1024
        || !Number.isInteger(value.height) || value.height < 256 || value.height > 1024
        || value.width * value.height < 78400 || !Number.isInteger(value.bytes)
        || value.bytes < 1 || value.bytes > 512 * 1024
        || Date.parse(capturedAt) > Date.parse(inputAsOf) || Date.parse(capturedAt) < Date.parse(input.window?.start)
        || typeof f.researchOnly !== 'boolean') throw Error('invalid forecast image binding');
      image = {kind:value.kind,imageHash:value.imageHash,capturedAt,roundKey:input.roundKey,
        sourceUrl:input.sourceUrl,width:value.width,height:value.height,bytes:value.bytes};
      if (f.researchOnly && recommendation.action !== 'WAIT') throw Error('image research cannot authorize entry');
    } else if (f.researchOnly) throw Error('image required for research');
    const expiresAt = new Date(Math.min(inputExpiryMs(input,input.spotContext,Date.parse(inputAsOf),image),
      f.expiresAt === undefined ? Infinity : Date.parse(timestamp(f.expiresAt)),
    )).toISOString();
    out.reference = record.reference;
    out.forecast = {kind:'uncalibrated', method:'jev-noul-v1', probabilityYes:f.probabilityYes,
      actionConfidence:f.actionConfidence, strength:f.strength, model:f.model,
      ...(f.strengthEvidence===undefined?{}:{strengthEvidence:sanitizeStrengthEvidence(f.strengthEvidence,f.strength)}),
      ...(['YES','NO','WAIT'].includes(f.modelAction)?{modelAction:f.modelAction}:{}),
      inputTokens:Number.isSafeInteger(f.inputTokens) && f.inputTokens >= 0 ? f.inputTokens : null,
      reportedCost:f.reportedCost, inputAsOf, inputHash:f.inputHash, inputObservation:input,
      inputFingerprint:marketFingerprint(input,input.spotContext),
      contractFingerprint:contractFingerprint(input),
      roundKey:input.roundKey, expiresAt, recommendation,
      ...(image ? {image,researchOnly:f.researchOnly} : {})};
  } else if (record.type === 'signal') {
    if (record.action !== 'WAIT') throw Error('only WAIT is enabled');
    out.action = 'WAIT';
    out.method = 'deterministic hold';
    if (/^[a-f0-9]{64}$/.test(record.reference || '')) out.reference = record.reference;
  } else {
    if (!/^[a-f0-9]{64}$/.test(record.reference || '')) throw Error('invalid reference');
    out.reference = record.reference;
    if (record.type === 'user_reported_outcome') {
      if (!['win', 'loss', 'unknown'].includes(record.outcome)) throw Error('invalid outcome');
      out.outcome = record.outcome;
      out.evidence = 'user_reported';
    }
  }
  return out;
}

function snapshot(latest, latestSpot, stopped, logStatus, now, observationMaxAgeMs) {
  const spot = latestSpot || latest?.spotContext || null;
  const spotAgeMs = spot ? now - Date.parse(spot.observedAt) : null;
  const spotFresh = spotAgeMs !== null && spotAgeMs >= 0 && spotAgeMs < 30000;
  if (!latest) return {
    status:'unavailable', usable:false, liveUsable:false, collector:stopped ? 'stopped' : 'unknown',
    spotContext:spot, spotStatus:spotFresh ? 'fresh' : spot ? 'stale' : 'unavailable',
    spotAgeMs, logStatus, missing:['event', 'window', 'threshold', 'selected quote'],
    selectedQuote:null,selectedSide:null,quoteStatus:quoteStatuses(null,now),
  };
  const ageMs = now - Date.parse(latest.observedAt);
  const end = Date.parse(latest.window?.end);
  const start = Date.parse(latest.window?.start);
  const quoteStatus = quoteStatuses(latest,now);
  const freshPairs = latest.pairs.filter(pair=>quoteStatus[pair.side]?.bidStatus==='fresh'||quoteStatus[pair.side]?.askStatus==='fresh');
  const expiry = Math.min(Date.parse(latest.observedAt) + 30000,
    Number.isFinite(end) ? end : Infinity,...freshPairs.map(pair=>Date.parse(pair.observedAt ?? latest.observedAt)+30000));
  const timely = ageMs >= 0 && ageMs < 30000 && now >= start && now < end
    && Date.parse(latest.observedAt) >= start;
  const selected = freshPairs.find(pair=>pair.side===latest.selectedSide) || (freshPairs.length===1 ? freshPairs[0] : null);
  const missing = [
    ...(!latest.window ? ['window'] : []),
    ...(!latest.threshold ? ['threshold'] : []),
    ...(!freshPairs.length ? ['selected quote'] : []),
    ...(!latest.terms ? ['settlement terms'] : []),
    ...(!spotFresh ? ['fresh spot'] : []),
    ...latest.conflicts,
  ];
  const usable = timely && !stopped && missing.length === 0;
  const acquisition=latest.acquisition;
  const configured=observationMaxAgeMs!==undefined;
  const liveAge=configured?observationMaxAgeMs:4999;
  const paired=acquisition?.status==='paired' && acquisition.pairSkewMs<=(configured?liveAge:2000)
    && [acquisition.eventReadAt,acquisition.spotReadAt,acquisition.capturedAt].every(time=>observationTimeFresh(time,now,liveAge))
    && acquisition.spotReadAt===spot?.lastReadAt && acquisition.eventReadAt===latest.sourceHealth?.lastReadAt
    && (!configured || [acquisition.eventReadAt,acquisition.spotReadAt].every(time=>Date.parse(time)>=start
      && Date.parse(time)<=Date.parse(acquisition.capturedAt))
      && acquisition.pairSkewMs===Math.abs(Date.parse(acquisition.eventReadAt)-Date.parse(acquisition.spotReadAt)));
  const liveQuotes=configured?quoteStatuses(latest,now,liveAge,true):null;
  const liveMissing=[...missing,...(!paired?['fresh paired capture']:[]),
    ...(!sourceFresh(latest.sourceHealth,now,liveAge)?['event source freshness unverified']:[]),
    ...(!sourceFresh(spot,now,liveAge)?['BTC source freshness unverified']:[]),
    ...(configured&&!['YES','NO'].every(side=>liveQuotes[side].status==='fresh')?['fresh YES and NO quotes']:[]),
    ...(configured&&!(Date.parse(spot?.lastSourceUpdateAt)>=start)?['BTC source update predates market']:[]),
    ...(configured&&![latest.observedAt,spot?.observedAt].every(value=>observationTimeFresh(value,now,liveAge))?['fresh source readings']:[])];
  const liveUsable=usable&&liveMissing.length===0;
  return {
    status:stopped ? 'unavailable' : !timely ? 'stale' : missing.length ? 'incomplete' : 'fresh',
    usable,
    liveUsable,liveMissing,acquisition:acquisition||null,sourceHealth:latest.sourceHealth||null,
    collector:stopped ? 'stopped' : timely ? 'recent' : 'unconfirmed',
    observedAt:latest.observedAt, ageMs, expiresAt:new Date(expiry).toISOString(),
    eventUrl:latest.sourceUrl, window:latest.window,
    threshold:latest.threshold, thresholdProvenance:latest.thresholdProvenance,
    selectedQuote:selected,selectedSide:latest.selectedSide ?? null,
    quoteStatus:Object.fromEntries(['YES','NO'].map(side=>{
      const pair=latest.pairs.find(value=>value.side===side);
      return [side,{...quoteStatus[side],side,threshold:pair?.threshold??null,condition:pair?.condition??null,
        thresholdProvenance:pair?.thresholdProvenance??latest.thresholdProvenance??null,quoteEvidence:pair?.quoteEvidence??null}];
    })),terms:latest.terms,
    roundKey:latest.roundKey, exchangeContractId:latest.exchangeContractId||null,
    spotContext:spot, spotAgeMs,
    spotStatus:spotFresh ? 'fresh' : spot ? 'stale' : 'unavailable',
    logStatus, missing,
  };
}

function marketFingerprint(observation, spot) {
  const pairs = Array.isArray(observation?.pairs) ? observation.pairs.map(pair=>({
    side:pair.side,threshold:pair.threshold,condition:pair.condition,bid:pair.bid,ask:pair.ask,
    ...(pair.thresholdProvenance !== undefined ? {thresholdProvenance:pair.thresholdProvenance} : {}),
  })).sort((a,b)=>a.side===b.side ? 0 : a.side==='YES' ? -1 : 1) : observation?.pairs;
  return JSON.stringify({roundKey:observation?.roundKey,threshold:observation?.threshold,
    terms:canonicalTerms(observation?.terms),pairs,spotPrice:spot?.price});
}
function contractFingerprint(observation) {
  return JSON.stringify({roundKey:observation?.roundKey,sourceUrl:observation?.sourceUrl,
    threshold:observation?.threshold,terms:orderedContractTerms(canonicalTerms(observation?.terms))});
}
function orderedContractTerms(value){return Array.isArray(value)?value.map(orderedContractTerms)
  :value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,orderedContractTerms(value[key])])):value;}
function canonicalTerms(value){if(!value)return value;const {displayThreshold,...terms}=value;return terms;}

function researchEntryAllowed(entry,roundKey,{running=false,allowReported=false,now=Date.now()}={}) {
  if(!entry||typeof roundKey!=='string'||!roundKey||typeof entry.hold!=='boolean'
    ||!['unknown','none','filled'].includes(entry.state)||entry.roundKey!==undefined&&entry.roundKey!==roundKey)return false;
  const acknowledged=entry.hold===false&&(entry.state==='none'||allowReported&&entry.state==='filled');
  if(entry.origin===undefined)return !('asOf' in entry)&&!('researchRunning' in entry)&&acknowledged;
  const at=typeof entry.asOf==='string'?Date.parse(entry.asOf):NaN;
  if(!['default','user'].includes(entry.origin)||entry.roundKey!==roundKey||running!==true||entry.researchRunning!==true
    ||!Number.isFinite(now)||!Number.isFinite(at)||now<at||now-at>=5000)return false;
  return entry.origin==='default'?entry.state==='unknown'&&entry.hold===true:acknowledged;
}

function sanitizePauseRoute(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||!['state_lookup','tab_lookup','delivery'].includes(value.stage)
    ||!['rejected','deadline'].includes(value.failure)||!['no_target','rejected','deadline','unverified','replied'].includes(value.cancel))return null;
  return {stage:value.stage,failure:value.failure,cancel:value.cancel};
}

const publicFeedReasons=new Set(['event_missing','event_stale','btc_missing','btc_stale','quotes_missing','quotes_stale',
  'capture_unpaired','source_unverified','round_expired','transport_disconnected','round_unverified']);
const recoveredMarketKeys=['eventId','instrumentId','roundKey','sourceUrl','symbol'];
function publicFeedResumeProof(safety){
  if(safety?.state!=='paused'||safety.ready!==false||safety.resumeAvailable!==true||safety.ratingsOnlyReady!==false
    ||safety.persistence!=='durable'||typeof safety.incidentId!=='string'||!safety.incidentId
    ||typeof safety.observerGeneration!=='string'||!safety.observerGeneration
    ||!Array.isArray(safety.reasons)||!safety.reasons.length||safety.reasons.length>publicFeedReasons.size
    ||new Set(safety.reasons).size!==safety.reasons.length||![...safety.reasons].every(reason=>publicFeedReasons.has(reason)))return null;
  const proof={incidentId:safety.incidentId,observerGeneration:safety.observerGeneration,reasons:[...safety.reasons].sort()};
  if(safety.reasons.includes('round_unverified')){
    const market=safety.recoveredPublicMarket;
    if(!market||Object.keys(market).sort().join(',')!==recoveredMarketKeys.join(',')
      ||!recoveredMarketKeys.every(key=>typeof market[key]==='string'&&market[key].trim()))return null;
    proof.market={...market};
  }
  return proof;
}
function matchesPublicFeedResume(safety,proof){
  const current=publicFeedResumeProof(safety);
  return !!current&&!!proof&&typeof proof==='object'&&!Array.isArray(proof)
    &&Object.keys(proof).sort().join(',')===Object.keys(current).sort().join(',')
    &&(!current.market||!!proof.market&&Object.keys(proof.market).sort().join(',')===recoveredMarketKeys.join(',')
      &&recoveredMarketKeys.every(key=>proof.market[key]===current.market[key]))
    &&proof.incidentId===current.incidentId&&proof.observerGeneration===current.observerGeneration
    &&Array.isArray(proof.reasons)&&proof.reasons.length===current.reasons.length
    &&current.reasons.every((reason,i)=>proof.reasons[i]===reason);
}

  const api = {sanitize, sanitizeObservation, mergeObservations, sanitizeSpot, snapshot, quoteStatuses,inputExpiryMs,sanitizeCollectorDiagnostics,sanitizeManualUiDiagnostic,sanitizeEntryDiagnostics,sanitizePromotionRefusal,sanitizeTransitionReason,sanitizeRolloverMarkers,manualUiBlocker,manualUiTicketReason,timestamp,marketFingerprint,contractFingerprint,sanitizeSourceHealth,sanitizeAcquisition,sourceFresh,observationFreshnessMs,observationTimeFresh,sanitizeStrengthEvidence,researchEntryAllowed,sanitizePauseRoute,publicFeedResumeProof,matchesPublicFeedResume};
  if (typeof module !== 'undefined') module.exports = api;
  root.PublicRecords = api;
})(globalThis);
