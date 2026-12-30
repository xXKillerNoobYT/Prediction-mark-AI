'use strict';
// Read-only local observer verification. Importing this module never starts a run.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const Market = require('../extension/market.js');
const {workflowHealth} = require('../companion/observer-transport.cjs');
const RUN_ID = 'PMAI-006-ROLLOVER-SOAK-20261115';
const QUARTER = 900000, FRESH_MS = 5000, RECOVERY_MS = 120000, INTERVAL_MS = 1000, MAX_SAMPLE_GAP_MS = 2500;
const ENDPOINT = 'http://127.0.0.1:8765/snapshot';
const BTC_PAIR = '3d961844-d360-45fc-989b-f6fca761d511';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const iso = value => new Date(value).toISOString();
const date = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)
  && Number.isFinite(Date.parse(value)) ? value : null;
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;
const number = value => Number.isFinite(value) ? value : null;
const token = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : null;
const choice = (value, values) => values.includes(value) ? value : null;
function navigation(value) {
  if (!value || typeof value !== 'object') return null;
  const count=(key,max)=>Number.isInteger(value[key])&&value[key]>=0&&value[key]<=max?value[key]:null;
  const flag=key=>typeof value[key]==='boolean'?value[key]:null;
  const actions=['NONE','OBSERVE','WAIT','CLICK_CURRENT','RELOAD','FIND_CURRENT'];
  return {at:date(value.at),phase:choice(value.phase,['title_guard','closed_window','event','hub']),
    plannedAction:choice(value.plannedAction,actions),attemptedAction:choice(value.attemptedAction,actions),
    recoveryAttemptCount:count('recoveryAttemptCount',3),currentControlCount:count('currentControlCount',1000),
    discoveryCandidateCount:count('discoveryCandidateCount',1000),titleRecognized:flag('titleRecognized'),
    windowVerified:flag('windowVerified'),termsVerified:flag('termsVerified'),
    windowStart:date(value.windowStart),windowEnd:date(value.windowEnd),
    publicFeedStatus:choice(value.publicFeedStatus,['not_checked','verified','unavailable','error'])};
}
const fresh = (value, now) => Number.isFinite(time(value)) && now >= time(value) && now - time(value) < FRESH_MS;
const eventUrl = value => token(value, /^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]{1,160}$/);
const threshold = value => {try {return Market.normalizeThreshold(value) || null;} catch {return null;}};
const roundKey = value => typeof value === 'string' && value.length < 400
  && /^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+\|[\d:T.Z-]+\|[\d:T.Z-]+\|[\d,.]+$/.test(value) ? value : null;

function health(value) {
  return {sourceStatus:choice(value?.sourceStatus, ['fresh','stale','missing','unknown']),
    lastReadAt:date(value?.lastReadAt),lastSourceUpdateAt:date(value?.lastSourceUpdateAt)};
}
function receipt(value) {
  if (!value || !date(value.at) || !Number.isSafeInteger(value.cycleId) || value.cycleId<1) return null;
  const results=['missing','pending','wrong_tab','discarded','frozen','document_changed','captured','incomplete',
    'coalesced','inactive','context_invalidated','unavailable','timeout'];
  const d=value.diagnostics;
  const bounded=(key,max)=>Number.isInteger(d?.[key])&&d[key]>=0&&d[key]<=max?d[key]:null;
  return {at:date(value.at),cycleId:value.cycleId,
    status:choice(value.status,['received','completed','coalesced','inactive','superseded','reattached','unavailable','incomplete','stale','skewed','finding_current_market']),
    diagnostics:d?{eventResult:choice(d.eventResult,results),spotResult:choice(d.spotResult,results),
      eventSource:choice(d.eventSource,['fresh','stale','missing','unknown']),spotSource:choice(d.spotSource,['fresh','stale','missing','unknown']),
      pairStatus:choice(d.pairStatus,['paired','incomplete','stale','skewed','unavailable']),
      automaticState:choice(d.automaticState,['disarmed','armed','submitting','paused','completed']),
      workflow:workflowHealth(d.workflow),
      ...Object.fromEntries(['networkMs','refreshMs','eventCaptureMs','spotCaptureMs'].map(key=>[key,bounded(key,60000)])),
      ...Object.fromEntries(['eventAttempts','spotAttempts'].map(key=>[key,bounded(key,3)])),
      retryRole:choice(d.retryRole,['none','event','spot']),rereadRole:choice(d.rereadRole,['none','event','spot'])}:null};
}
function quote(value,snapshot) {
  const e = value?.quoteEvidence;
  const symbol=typeof e?.symbol==='string'&&Market.matchesQuoteSymbol(e.symbol,snapshot.terms)
    &&(!e.symbol.startsWith('BTC15M-')||Market.settlementFamily(snapshot)==='closing_brti_at_least_target')
    ?e.symbol:null;
  return {side:choice(value?.side,['YES','NO']),bid:number(value?.bid),ask:number(value?.ask),
    threshold:threshold(value?.threshold),condition:choice(value?.condition,['or above','or below']),
    thresholdProvenance:choice(value?.thresholdProvenance,['About','quote']),
    observedAt:date(value?.observedAt),status:choice(value?.status,['fresh','stale','unavailable']),
    provenance:choice(value?.provenance,['visible-dom','page-public-feed','companion-public-book','legacy-observation','implied']),
    quoteEvidence:e ? {kind:choice(e.kind,['public-marketdata','companion-public-book']),eventId:token(e.eventId,uuid),
      instrumentId:token(e.instrumentId,uuid),symbol,
      sourceUrl:eventUrl(e.sourceUrl),roundKey:roundKey(e.roundKey),sourceUpdatedAt:date(e.sourceUpdatedAt),
      receivedAt:date(e.receivedAt),validatedAt:date(e.validatedAt),
      identityVerifiedAt:date(e.identityVerifiedAt),metadataReceivedAt:date(e.metadataReceivedAt),
      domCorroboratedSide:choice(e.domCorroboratedSide,['YES','NO']),domCorroboratedAt:date(e.domCorroboratedAt),
      bidVenueTimestamp:date(e.bidVenueTimestamp),askVenueTimestamp:date(e.askVenueTimestamp)} : null};
}

// Whitelist fields individually: never serialize the response, diagnostics, paths,
// repair payloads, forecasts, positions, account data, or arbitrary error messages.
function frame(snapshot, before, after, httpDate = null) {
  const s = snapshot || {}, spot = s.spotContext, a = s.acquisition, e = spot?.sourceEvidence;
  const httpAt = typeof httpDate === 'string' && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d\d (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d\d:\d\d:\d\d GMT$/.test(httpDate)
    && Number.isFinite(Date.parse(httpDate)) ? httpDate : null;
  const providerState = choice(s.providerState,
    ['configured_stopped','unconfigured','not_connected','safety_paused','running','requesting','waiting_for_current_data','provider_unavailable','provider_blocked','provider_backoff']);
  return {receivedAtBefore:iso(before),receivedAtAfter:iso(after),httpDate:httpAt,
    httpClockOffsetMs:httpAt ? time(httpAt) - (before + after) / 2 : null,
    httpClockUncertaintyMs:httpAt ? 1000 + (after - before) / 2 : null,
    eventAt:date(s.observedAt),window:{start:date(s.window?.start),end:date(s.window?.end)},
    eventUrl:eventUrl(s.eventUrl),roundKey:roundKey(s.roundKey),threshold:threshold(s.threshold),
    thresholdProvenance:choice(s.thresholdProvenance,['About','quote']),instrumentId:token(s.exchangeContractId,uuid),
    eventSource:health(s.sourceHealth),spot:spot ? {price:token(spot.price,/^\$[\d,]+(?:\.\d{2})?$/),
      observedAt:date(spot.observedAt),...health(spot),sourceEvidence:e ? {
        kind:choice(e.kind,['robinhood-public-btc']),pairId:token(e.pairId,uuid),symbol:choice(e.symbol,['BTCUSD']),
        sourceUpdatedAt:date(e.sourceUpdatedAt),receivedAt:date(e.receivedAt)} : null} : null,
    spotStatus:choice(s.spotStatus,['fresh','stale','unavailable']),quotes:{YES:quote(s.quoteStatus?.YES,s),NO:quote(s.quoteStatus?.NO,s)},
    acquisition:a ? {generation:token(a.generation,/^[a-zA-Z0-9-]{1,80}$/),cycleId:Number.isSafeInteger(a.cycleId) ? a.cycleId : null,
      capturedAt:date(a.capturedAt),eventReadAt:date(a.eventReadAt),spotReadAt:date(a.spotReadAt),
      pairSkewMs:number(a.pairSkewMs),status:choice(a.status,['paired','incomplete'])} : null,
    liveUsable:s.liveUsable === true,status:choice(s.status,['fresh','stale','incomplete','unavailable']),
    connected:s.observerConnection?.connected === true,generation:token(s.observerConnection?.generation,/^[a-zA-Z0-9-]{1,80}$/),
    lastReceipt:receipt(s.observerConnection?.lastReceipt),
    navigation:navigation(s.collectorDiagnostics),
    collectorPhase:choice(s.collectorPhase,['stopped','burst','observing','waiting','recovering','recovery_failed','boundary_wait','catching_up','verifying','clock_uncertain']),
    collectorPhaseAt:date(s.collectorPhaseAt),
    providerState,providerRunning:typeof s.providerRunning === 'boolean' ? s.providerRunning : null,
    safetyState:choice(s.safety?.state,['stopped','syncing','healthy','paused']),error:null};
}
function errorFrame(before, after, code) {
  return {receivedAtBefore:iso(before),receivedAtAfter:iso(after),error:choice(code,
    ['http_error','request_failed','invalid_json','response_too_large','clock_reversed']) || 'request_failed'};
}
function paused(row) {
  if (row.error || row.providerRunning === true) return false;
  if (row.providerState === 'safety_paused') return row.providerRunning === false;
  return ['configured_stopped','unconfigured','not_connected'].includes(row.providerState);
}
function sourceFresh(value, now) {
  return value?.sourceStatus === 'fresh' && fresh(value.lastReadAt,now) && fresh(value.lastSourceUpdateAt,now)
    && time(value.lastSourceUpdateAt) <= time(value.lastReadAt);
}
function btcFresh(row, now) {
  const s = row.spot, e = s?.sourceEvidence;
  return row.spotStatus === 'fresh' && !!s?.price && fresh(s.observedAt,now) && sourceFresh(s,now)
    && time(s.lastReadAt) <= time(s.observedAt)
    && (!e || e.kind === 'robinhood-public-btc' && e.pairId === BTC_PAIR && e.symbol === 'BTCUSD'
      && e.sourceUpdatedAt === s.lastSourceUpdateAt && fresh(e.receivedAt,now)
      && time(e.sourceUpdatedAt) <= time(e.receivedAt) && time(e.receivedAt) <= time(s.lastReadAt));
}
function actualQuote(row, side, now) {
  const q = row.quotes?.[side], e = q?.quoteEvidence;
  const begin = time(row.window?.start), end = time(row.window?.end);
  if (!q || q.side !== side || q.threshold !== row.threshold || !['About','quote'].includes(q.thresholdProvenance)
    || !['or above','or below'].includes(q.condition) || q.status !== 'fresh'
    || !Number.isFinite(q.bid) || !Number.isFinite(q.ask) || q.bid < 0 || q.ask > 100 || q.bid > q.ask
    || !fresh(q.observedAt,now) || time(q.observedAt) < begin || time(q.observedAt) >= end
    || time(q.observedAt) > time(row.eventAt)) return false;
  if (q.provenance === 'visible-dom') return true;
  const passive=q.provenance === 'page-public-feed' && e?.kind === 'public-marketdata';
  const network=q.provenance === 'companion-public-book' && e?.kind === 'companion-public-book';
  const identityProof=network
    ? ['identityVerifiedAt','metadataReceivedAt'].every(key=>fresh(e[key],now) && time(e[key])>=begin && time(e[key])<=time(e.validatedAt))
      && time(e.metadataReceivedAt)<=time(e.identityVerifiedAt)
      && time(e.sourceUpdatedAt)<=time(e.receivedAt)
    : passive && ['YES','NO'].includes(e.domCorroboratedSide) && fresh(e.domCorroboratedAt || e.validatedAt,now)
      && time(e.domCorroboratedAt || e.validatedAt)<=time(e.validatedAt)
      && time(e.domCorroboratedAt || e.validatedAt)>=begin;
  return (passive || network) && identityProof && q.thresholdProvenance === 'About' && !!e.eventId && !!e.symbol
    && !!e.instrumentId && e.instrumentId === row.instrumentId && e.sourceUrl === row.eventUrl && e.roundKey === row.roundKey
    && e.sourceUpdatedAt === q.observedAt && ['receivedAt','validatedAt'].every(key=>fresh(e[key],now))
    && time(e.sourceUpdatedAt) <= time(e.validatedAt) && time(e.receivedAt) <= time(e.validatedAt)
    && time(e.validatedAt) <= time(row.eventAt);
}
function evaluate(row) {
  const now = time(row.receivedAtAfter), begin = time(row.window?.start), end = time(row.window?.end), a = row.acquisition;
  const currentRound = Number.isFinite(begin) && begin % QUARTER === 0 && end - begin === QUARTER && begin <= now && now < end;
  const identity = currentRound && !!row.eventUrl && row.thresholdProvenance === 'About'
    && !!row.threshold && row.roundKey === Market.roundKey(row.window,row.threshold,row.eventUrl);
  const eventFresh = fresh(row.eventAt,now) && time(row.eventAt) >= begin && sourceFresh(row.eventSource,now)
    && time(row.eventSource.lastReadAt) <= time(row.eventAt);
  const btc = btcFresh(row,now), yes = actualQuote(row,'YES',now), no = actualQuote(row,'NO',now);
  const ye = row.quotes?.YES?.quoteEvidence, ne = row.quotes?.NO?.quoteEvidence;
  // YES and NO are outcomes of the same displayed contract. Its condition does
  // not become an inferred complementary equality rule on the NO side.
  const pairIdentity = identity && row.quotes?.YES?.condition === row.quotes?.NO?.condition
    && (!ye || !ne || ye.eventId === ne.eventId && ye.symbol === ne.symbol && ye.instrumentId === ne.instrumentId);
  const paired = a?.status === 'paired' && Number.isSafeInteger(a.cycleId) && a.cycleId >= 0 && !!a.generation
    && a.generation === row.generation && a.eventReadAt === row.eventSource?.lastReadAt && a.spotReadAt === row.spot?.lastReadAt
    && [a.capturedAt,a.eventReadAt,a.spotReadAt].every(value=>fresh(value,now))
    && a.pairSkewMs === Math.abs(time(a.eventReadAt)-time(a.spotReadAt)) && a.pairSkewMs <= 2000
    && time(a.capturedAt) >= Math.max(time(a.eventReadAt),time(a.spotReadAt));
  return {paused:paused(row),currentRound,eventFresh,btcFresh:btc,actualFourQuotes:yes && no,
    fullPairIdentity:!!pairIdentity,paired:!!paired,ready:!row.error && currentRound && pairIdentity && eventFresh && btc && yes && no
      && paired && row.connected && row.liveUsable && row.status === 'fresh'};
}
function gaps(rows, predicate) {
  const result = []; let active = null;
  for (const row of rows) {
    if (predicate(row)) {
      if (!active) active = {from:row.receivedAtAfter,last:row.receivedAtAfter,samples:0};
      active.last = row.receivedAtAfter; active.samples++;
    } else if (active) {result.push({...active,recoveredAt:row.receivedAtAfter});active=null;}
  }
  if (active) result.push({...active,recoveredAt:null});
  return result;
}
function summarize(rows, boundaries, startAt, endedAt, {finishAt = boundaries.at(-1) + 150000, stopReason = 'in_progress', sourceUnchanged = true} = {}) {
  const evaluated = rows.map(row=>({row,check:evaluate(row)}));
  const checks = new Map(evaluated.map(({row,check})=>[row,check]));
  const transitions = boundaries.map(boundary=>{
    const matches = evaluated.filter(({row})=>time(row.receivedAtAfter) >= boundary && time(row.window?.start) === boundary);
    const current = matches.find(({check})=>check.currentRound && check.eventFresh);
    const complete = matches.find(({check})=>check.ready);
    const elapsed = complete ? time(complete.row.receivedAtAfter) - boundary : null;
    return {boundary:iso(boundary),deadline:iso(boundary+RECOVERY_MS),currentRoundAt:current?.row.receivedAtAfter || null,
      fourActualQuotesAndBtcAt:complete?.row.receivedAtAfter || null,recoveryMs:elapsed,
      withinTwoMinutes:elapsed !== null && elapsed <= RECOVERY_MS};
  });
  const recoveryWindow = now => transitions.some(t=>now >= time(t.boundary)
    && now < Math.min(time(t.boundary)+RECOVERY_MS,time(t.fourActualQuotesAndBtcAt) || Infinity));
  const btcGaps = gaps(rows,row=>!checks.get(row).btcFresh);
  const allDataGaps = gaps(rows,row=>!checks.get(row).ready);
  const outsideRecoveryGaps = gaps(rows,row=>!recoveryWindow(time(row.receivedAtAfter)) && !checks.get(row).ready);
  const samplingGaps = [], endpoints = [startAt,...rows.map(row=>time(row.receivedAtAfter)),endedAt];
  for (let i=1;i<endpoints.length;i++) if (endpoints[i]-endpoints[i-1] > MAX_SAMPLE_GAP_MS || endpoints[i]<endpoints[i-1])
    samplingGaps.push({from:iso(endpoints[i-1]),to:iso(endpoints[i]),durationMs:endpoints[i]-endpoints[i-1]});
  const errorCounts = {};
  for (const row of rows) if (row.error) errorCounts[row.error]=(errorCounts[row.error] || 0)+1;
  const successful = evaluated.filter(({row})=>!row.error);
  const jevPausedThroughout = successful.length > 0 && successful.every(({check})=>check.paused);
  const completed = stopReason === 'finished' && endedAt >= finishAt && rows.length > 0;
  const rolloverPass = completed && jevPausedThroughout && transitions.every(t=>t.withinTwoMinutes);
  const captureContinuityPass = completed && btcGaps.length === 0 && outsideRecoveryGaps.length === 0 && samplingGaps.length === 0;
  return {runId:RUN_ID,startAt:iso(startAt),endedAt:iso(endedAt),finishAt:iso(finishAt),stopReason,
    completed,samples:rows.length,errors:rows.filter(row=>row.error).length,errorCounts,sourceUnchanged,
    jevPausedThroughout,providerUnknownSamples:successful.filter(({check})=>!check.paused).length,
    freshBtcSamples:evaluated.filter(({check})=>check.btcFresh).length,
    completeCurrentSamples:evaluated.filter(({check})=>check.ready).length,
    distinctEventCaptures:new Set(rows.map(row=>row.eventAt).filter(Boolean)).size,
    distinctBtcCaptures:new Set(rows.map(row=>row.spot?.observedAt).filter(Boolean)).size,
    transitions,gaps:{btc:btcGaps,allData:allDataGaps,outsideRolloverRecovery:outsideRecoveryGaps,sampling:samplingGaps},
    gapCounts:{btc:btcGaps.length,allData:allDataGaps.length,outsideRolloverRecovery:outsideRecoveryGaps.length,sampling:samplingGaps.length},
    rolloverPass,captureContinuityPass,
    pass:rolloverPass && captureContinuityPass && sourceUnchanged && Object.keys(errorCounts).length === 0};
}

function sourceBinding(root) {
  const git = args => spawnSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
  const head = git(['rev-parse','HEAD']), status = git(['status','--porcelain','--','extension','companion','scripts']);
  if (head.status !== 0 || status.status !== 0 || !/^[a-f0-9]{40}$/.test(head.stdout.trim())) throw Error('source_binding_unavailable');
  const digest = crypto.createHash('sha256');
  for (const dir of ['extension','companion','scripts']) {
    for (const file of fs.readdirSync(path.join(root,dir)).filter(name=>/\.(?:c?js|html|css|json)$/.test(name)).sort()) {
      digest.update(dir+'/'+file+'\0');digest.update(fs.readFileSync(path.join(root,dir,file)));
    }
  }
  return {head:head.stdout.trim(),dirty:!!status.stdout.trim(),sourceSha256:digest.digest('hex')};
}
async function readSnapshot(fetchImpl = fetch, now = Date.now) {
  const before = now(); let code = 'request_failed';
  try {
    const response = await fetchImpl(ENDPOINT,{method:'GET',redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(3000)});
    if (!response.ok) return errorFrame(before,now(),'http_error');
    const body = await response.text();
    if (body.length > 2*1024*1024) return errorFrame(before,now(),'response_too_large');
    code = 'invalid_json'; const snapshot = JSON.parse(body), after = now();
    return after < before ? errorFrame(before,after,'clock_reversed') : frame(snapshot,before,after,response.headers.get('date'));
  } catch {return errorFrame(before,now(),code);}
}
async function run() {
  const root = path.resolve(__dirname,'..'), initialSource = sourceBinding(root), startAt = Date.now();
  const first = (Math.floor(startAt/QUARTER)+1)*QUARTER;
  const boundaries = [0,1,2,3].map(index=>first+index*QUARTER), finishAt = boundaries.at(-1)+150000;
  const artifactRoot = path.join(root,'.test-artifacts');fs.mkdirSync(artifactRoot,{recursive:true});
  const dir = fs.mkdtempSync(path.join(artifactRoot,RUN_ID+'-'+startAt+'-'));
  const stopFile = path.join(dir,'stop-requested.json'), rows = [];
  let stopReason = 'in_progress', lastNotice = startAt-60000;
  const write = (name,value) => fs.writeFileSync(path.join(dir,name),JSON.stringify(value,null,2));
  write('config.json',{runId:RUN_ID,source:initialSource,startAt:iso(startAt),boundaries:boundaries.map(iso),finishAt:iso(finishAt),
    intervalMs:INTERVAL_MS,freshnessMs:FRESH_MS,recoveryDeadlineMs:RECOVERY_MS,maxSamplingGapMs:MAX_SAMPLE_GAP_MS,endpoint:ENDPOINT,
    stopFile:'stop-requested.json',httpClockPolicy:'Record offset and uncertainty; never adjust source timestamps or freshness.'});
  console.log(JSON.stringify({runId:RUN_ID,directory:dir,source:initialSource,finishAt:iso(finishAt)}));
  while (Date.now() < finishAt) {
    if (fs.existsSync(stopFile)) {stopReason='stop_requested';break;}
    const before = Date.now(), row = await readSnapshot();rows.push(row);
    fs.appendFileSync(path.join(dir,'samples.jsonl'),JSON.stringify(row)+'\n');
    if (!row.error && !paused(row)) {stopReason='provider_not_verified_paused';break;}
    if (row.error || Date.now()-lastNotice >= 60000) {
      const summary = summarize(rows,boundaries,startAt,Date.now(),{finishAt,stopReason});write('summary.json',summary);
      if (Date.now()-lastNotice >= 60000) {
        lastNotice=Date.now();console.log(JSON.stringify({at:iso(lastNotice),samples:summary.samples,errors:summary.errors,
          boundariesPassed:summary.transitions.filter(t=>t.withinTwoMinutes).length,gaps:summary.gapCounts,providerState:row.providerState}));
      }
    }
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,Math.min(INTERVAL_MS-(Date.now()-before),finishAt-Date.now()))));
  }
  if (stopReason === 'in_progress') stopReason='finished';
  let finalSource = null;try {finalSource=sourceBinding(root);} catch {}
  const sourceUnchanged = finalSource?.head === initialSource.head && finalSource?.sourceSha256 === initialSource.sourceSha256;
  const summary = summarize(rows,boundaries,startAt,Date.now(),{finishAt,stopReason,sourceUnchanged});
  write('summary.json',summary);write('checkpoint.json',{runId:RUN_ID,initialSource,finalSource,stopReason,pass:summary.pass,
    endedAt:summary.endedAt,samples:summary.samples,errors:summary.errors});
  console.log(JSON.stringify({finished:stopReason,pass:summary.pass,samples:summary.samples,errors:summary.errors,
    boundariesPassed:summary.transitions.filter(t=>t.withinTwoMinutes).length,gaps:summary.gapCounts,directory:dir}));
  return summary.pass ? 0 : 1;
}
if (require.main === module) {
  if (process.argv.length === 3 && process.argv[2] === '--run') run().then(code=>{process.exitCode=code;})
    .catch(()=>{console.error('Rollover soak stopped: runner failure; inspect its saved checkpoint.');process.exitCode=1;});
  else {console.log('Usage: node scripts/rollover-soak.cjs --run (read-only /snapshot; about 48–63 minutes).');process.exitCode=2;}
}
module.exports = {RUN_ID,QUARTER,FRESH_MS,RECOVERY_MS,frame,errorFrame,paused,evaluate,summarize,readSnapshot,sourceBinding};
