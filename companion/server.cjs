'use strict';

// OS and Node/V8 work before JavaScript entry is outside this measurement.
const cliStartupTiming=require.main===module?createStartupTiming():null;
cliStartupTiming?.mark('dependencies','begin','pending');
const http = require('node:http');
const crypto = require('node:crypto');
const {sanitize,sanitizeObservation,snapshot,mergeObservations,sanitizeCollectorDiagnostics,sanitizeManualUiDiagnostic,sanitizePromotionRefusal,observationFreshnessMs} = require('../extension/public-records.js');
const ExportData = require('../extension/export-data.js');
const {parseDecision} = require('./decision-parser.cjs');
const {createHistory} = require('./market-context.cjs');
const {createBtcComparison,createBtcCycles,currentStats} = require('./btc-cycles.cjs');
const {fitContextBudget}=require('./context-budget.cjs');
const {createProviderSession} = require('./provider-session.cjs');
const {sanitizeMatchedPayouts}=require('./forecast.cjs');
const {MAX_IMAGE_BODY} = require('./screenshot.cjs');
const {resolveLogFile,appendRecord,readArchive} = require('./log-store.cjs');
const {attachObserver} = require('./observer-transport.cjs');
const {createSafetySupervisor}=require('./safety-supervisor.cjs');
const {createIncidentStore}=require('./incident-store.cjs');
const {createRepairDispatcher,createRepairControl,createLogWatch}=require('./repair-dispatcher.cjs');
const {createPublicBtcReader}=require('./public-btc.cjs');
const {createPublicBookReader}=require('./public-book.cjs');
const {createShadowLedger}=require('./shadow-ledger.cjs');
const {createPublicSettlementReader,sanitizeIdentity}=require('./public-settlement.cjs');
const SettlementProof=require('../extension/public-settlement-proof.js');
const {createRunningCostEstimator}=require('./running-cost.cjs');
const Research=require('./research-evaluation.cjs'),Review=require('../extension/research-review.js');
const {planRecord}=require('./research-store.cjs');
const fs=require('node:fs');
const path=require('node:path');
const BUILD_VERSION=require('../package.json').version;
cliStartupTiming?.mark('dependencies','end','returned');

const PORT = 8765;
const MAX_BODY = 8192;
const WRITE_ROUTES = ['/records', '/decisions', '/collector', '/provider/key', '/provider/forget', '/provider/control', '/provider/settings', '/provider/tick', '/provider/image', '/entry','/safety/ack','/safety/issue','/safety/prior-order-start','/public-book','/public-settlement','/research/study'];
const researchHash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceBytes=new Map();
const readSource=file=>{const absolute=path.resolve(__dirname,file);if(!sourceBytes.has(absolute))sourceBytes.set(absolute,fs.readFileSync(absolute));return sourceBytes.get(absolute);};
const sourceHash=files=>researchHash(files.map(file=>[file,readSource(file).toString('utf8')]));
// Deliberately conservative public implementation identity, captured once at load.
// These are repository code/dependency files, never credential backing stores,
// environment files, runtime state, logs or agent instructions.
const RUNTIME_FILES=[
  'server.cjs','btc-cycles.cjs','shadow-ledger.cjs','research-store.cjs','research-evaluation.cjs','decision-math.cjs','decision-parser.cjs',
  'forecast.cjs','market-context.cjs','context-budget.cjs','provider-session.cjs','provider-state-store.cjs','running-cost.cjs','key-cost-study.cjs',
  'public-settlement.cjs','public-book.cjs','public-btc.cjs','legend-public.cjs','observer-transport.cjs','safety-supervisor.cjs',
  'screenshot.cjs','log-store.cjs','incident-store.cjs','repair-dispatcher.cjs','credential-store.cjs','codex-usage.cjs','jev.cjs',
  '../extension/acquisition.js','../extension/auto-policy.js','../extension/auto-session.js','../extension/background.js','../extension/companion-startup.js',
  '../extension/capture-background.js','../extension/capture-region.js','../extension/collector-policy.js','../extension/content.js',
  '../extension/estimate.js','../extension/export-data.js','../extension/live-sync.js','../extension/market.js','../extension/order-controller.js',
  '../extension/order-sizing.js','../extension/popup.js','../extension/proposals.js','../extension/public-quote-bridge.js',
  '../extension/public-quote-feed.js','../extension/public-quote-main.js','../extension/public-records.js','../extension/research-review.js',
  '../extension/public-settlement-proof.js',
  '../extension/settings.js','../extension/ticket.js','../extension/workflow-session.js','../package.json','../package-lock.json',
];
cliStartupTiming?.mark('source_identity','begin','pending');
const RESEARCH_RUNTIME=sourceHash(RUNTIME_FILES);
const BOOTSTRAP_SOURCE_FILES=Object.freeze(RUNTIME_FILES.map(file=>path.relative(path.dirname(__dirname),path.resolve(__dirname,file)).replace(/\\/g,'/')).sort());
const BOOTSTRAP_SOURCE_HASH=crypto.createHash('sha256').update(BOOTSTRAP_SOURCE_FILES.map(file=>file+' '+crypto.createHash('sha256')
  .update(readSource(path.resolve(__dirname,'..',file))).digest('hex')+'\n').join(''),'utf8').digest('hex');
const RESEARCH_CODE=Object.freeze(Object.fromEntries(['rule','input','cost','regime'].map(role=>[role,researchHash([role,RESEARCH_RUNTIME])])));
cliStartupTiming?.mark('source_identity','end','returned');

function createStartupTiming({now=Date.now,monotonic=()=>process.hrtime.bigint(),disabled=false}={}) {
  const phases=new Set(['dependencies','source_identity','cli_stores','create_server','shadow_restore','archive_read','history_replay','provider_create','listen','first_bootstrap']);
  const entries=[];let start=null,entered=null,lastAt=null,droppedCount=0,expired=false,clockRegressed=false,frozen=disabled,unavailable=disabled;
  function fail(){unavailable=true;frozen=true;}
  function clock(){
    try{
      const at=now(),ns=monotonic();
      if(!Number.isSafeInteger(at)||typeof ns!=='bigint'||ns<0n)throw Error();
      const stamp=new Date(at).toISOString();if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(stamp))throw Error();
      if(start===null){start=ns;entered=stamp;}
      const elapsed=ns-start;if(elapsed<0n)throw Error();
      if(lastAt!==null&&at<lastAt)clockRegressed=true;lastAt=at;
      if(elapsed>=120000000000n){expired=true;frozen=true;return null;}
      return {at:stamp,elapsedUs:Number(elapsed/1000n)};
    }catch{fail();return null;}
  }
  if(!disabled)clock();
  function mark(phase,edge,result){
    if(frozen)return;
    try{
      if(!phases.has(phase)||!['begin','end'].includes(edge)||!(edge==='begin'?result==='pending':['returned','threw','finished'].includes(result))
        ||result==='finished'&&phase!=='first_bootstrap')return fail();
      const time=clock();if(!time)return;
      if(entries.length>=32){droppedCount=Math.min(Number.MAX_SAFE_INTEGER,droppedCount+1);if(phase==='first_bootstrap'&&edge==='end'&&result==='finished')frozen=true;return;}
      entries.push({sequence:entries.length+1,phase,edge,at:time.at,elapsedUs:time.elapsedUs,result});
      if(phase==='first_bootstrap'&&edge==='end'&&result==='finished')frozen=true;
    }catch{fail();}
  }
  function snapshot(identity){
    if(!frozen)clock();
    let pid=null,instanceId=null,sourceHash=null,invalid=false;
    try{
      const d=Object.getOwnPropertyDescriptors(identity);
      if(Object.keys(d).length!==3||!['pid','instanceId','sourceHash'].every(k=>d[k]&&Object.hasOwn(d[k],'value')))throw Error();
      if(!Number.isSafeInteger(d.pid.value)||d.pid.value<=0||typeof d.instanceId.value!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(d.instanceId.value)
        ||typeof d.sourceHash.value!=='string'||!/^[a-f0-9]{64}$/.test(d.sourceHash.value))throw Error();
      pid=d.pid.value;instanceId=d.instanceId.value;sourceHash=d.sourceHash.value;
    }catch{invalid=true;}
    const value={schema:'companion-startup-timing/v1',pid,instanceId,sourceHash,moduleEnteredAt:entered,
      entries:invalid?[]:entries.map(e=>({...e})),droppedCount,expired,clockRegressed,frozen:frozen||invalid,unavailable:unavailable||invalid};
    try{if(Buffer.byteLength(JSON.stringify(value),'utf8')<=8192)return value;}catch{}
    return {...value,entries:[],frozen:true,unavailable:true};
  }
  function measure(phase,work){mark(phase,'begin','pending');try{const value=work();mark(phase,'end','returned');return value;}catch(error){mark(phase,'end','threw');throw error;}}
  return Object.freeze({mark,measure,snapshot});
}

function recordedExport(logFile, now) {
  const archive=readArchive(logFile,now);
  return ExportData.bundle(archive.records, 'companion_recorded_log', new Date(now).toISOString(),
    {...archive.metadata,logDestination:logFile});
}

function remember(set, value) {
  set.add(value);
  if (set.size > 1000) set.delete(set.values().next().value);
}

// Installer-only evidence. Never expose paths, account state or arbitrary file contents.
function readyExtensionUpdate(folder,root,extensionId,instanceId,at){
  if(!folder)return null;
  try{
    const file=path.join(folder,'verified-extension-update.json');
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.nlink!==1||stat.size>2048)return null;
    const r=JSON.parse(fs.readFileSync(file,'utf8'));
    const from=Date.parse(r.verifiedAt),to=Date.parse(r.expiresAt);
    const validBuild=v=>typeof v==='string'&&/^pmai-\d{8}-[1-9]\d{0,5}$/.test(v);
    if(r.version!==1||r.sourceHash!==BOOTSTRAP_SOURCE_HASH||r.instanceId!==instanceId||r.extensionId!==extensionId
      ||!validBuild(r.fromBuild)||!validBuild(r.toBuild)||r.fromBuild===r.toBuild
      ||typeof r.nonce!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.nonce)
      ||!(from<=at&&at<to&&to-from===3600000)||new Date(from).toISOString()!==r.verifiedAt||new Date(to).toISOString()!==r.expiresAt)return null;
    const dir=path.join(root,'extension'),files=[];
    for(const item of fs.readdirSync(dir,{recursive:true,withFileTypes:true})){
      if(item.isDirectory())continue;
      if(!item.isFile())return null;
      files.push(path.relative(root,path.join(item.parentPath,item.name)).replaceAll('\\','/'));
    }
    if(files.length!==37)return null;
    const hash=data=>crypto.createHash('sha256').update(data).digest('hex');
    const digest=hash(files.sort().map(f=>f+' '+hash(fs.readFileSync(path.join(root,f)))+'\n').join(''));
    if(digest!==r.inventoryHash||!fs.readFileSync(path.join(dir,'background.js'),'utf8')
      .includes("const observerWorkerBuild='"+r.toBuild+"';"))return null;
    return {nonce:r.nonce,fromBuild:r.fromBuild,toBuild:r.toBuild,verifiedAt:r.verifiedAt,expiresAt:r.expiresAt,instanceId};
  }catch{return null;}
}

function createServer({extensionId, logFile = resolveLogFile(), fetchImpl,publicFetchImpl,usageFetchImpl=null, now = Date.now, credentialStore = null, stateStore = null,
  incidentStore=null,repairControlStore=null,repairDispatcherFactory=createRepairDispatcher,repoRoot=path.dirname(__dirname),healthIntervalMs=1000,
  shadowLedgerFactory=createShadowLedger,settlementReaderFactory=createPublicSettlementReader,startupTiming=null}) {
  if (!/^[a-p]{32}$/.test(extensionId || '')) throw Error('invalid extension ID');
  const timing=startupTiming||createStartupTiming({disabled:true});timing.mark('create_server','begin','pending');
  const bootstrapInstanceId=crypto.randomUUID();
  const origin = `chrome-extension://${extensionId}`;
  const seen = new Set();
  const signals = new Set();
  let latest = null;
  let latestPayouts=null;
  let latestSpot = null;
  let collectorStopped = false;
  let collectorPhase = 'waiting';
  let collectorPhaseAt = null;
  let lastCommandId = 0;
  let logStatus = 'unknown';
  let activeLogFile=logFile;
  const entryEligibility = new Map();
  let provider=null;
  function entryForRound(roundKey){
    const saved=entryEligibility.get(roundKey);
    return {roundKey:roundKey||null,...(saved||{state:'unknown',hold:true}),origin:saved?'user':'default',
      researchRunning:!!roundKey&&roundKey===latest?.roundKey&&provider?.entryResearchRunning?.()===true,asOf:new Date(now()).toISOString()};
  }
  const history = createHistory();
  let archiveMetadata=null;
  let collectorDiagnostics=null;
  const manualUiViews=new Map();
  let executionUncertain=null,executionIssueRound,observerTransport=null,healthTimer=null;
  const safety=createSafetySupervisor({now,store:incidentStore,buildVersion:BUILD_VERSION});
  const repair=repairDispatcherFactory({supervisor:safety,repoRoot,release:BUILD_VERSION,
    controlStore:repairControlStore||{load:()=>null,folder:null},now});
  const logWatch=createLogWatch({folder:repairControlStore?.folder,now});
  let publicReaders=null;
  const publicReaderFaults=new Map();
  function readerAge(){
    const connection=observerTransport?.status();
    return connection?.connected?observationFreshnessMs(connection.intervalSeconds):4999;
  }
  function currentPublicReaders(){
    const generation=observerTransport?.status()?.generation??null;
    if(publicReaders?.generation===generation&&publicReaders.run===comparisonRun)return publicReaders;
    const options={...(publicFetchImpl?{fetchImpl:publicFetchImpl}:{}),now,observationMaxAge:readerAge};
    publicReaderFaults.clear();
    return publicReaders={generation,run:comparisonRun,spot:createPublicBtcReader(options),event:createPublicBookReader(options)};
  }
  // Last completed reader calls only. A snapshot must not initiate a refresh
  // or present an older result as evidence for the current tab or cycle.
  const publicReaderDiagnostics={event:null,spot:null};
  const readerReasons=new Set(['response_invalid','identity_invalid','network_identity_unverified','quote_identity_or_state',
    'quote_stale','book_incomplete','source_regressed','conflicting_quote','body_too_large','body_unavailable','body_invalid',
    'request_timeout','network_unavailable','http_unavailable','rate_limited','request_failed','source_stale',
    'reader_busy','source_url_invalid','not_read']);
  function readerResult(kind,result,readers,sourceUrl=null){
    if(readers!==publicReaders||readers.generation!==(observerTransport?.status()?.generation??null)
      ||readers.run!==comparisonRun)return result;
    publicReaderDiagnostics[kind]={at:new Date(now()).toISOString(),status:result.status==='fresh'?'fresh':'unavailable',
      reason:readerReasons.has(result.reason)?result.reason:result.reason==null?null:'unknown'};
    if(latest?.acquisition?.generation===readers.generation&&(kind==='spot'||sourceUrl===latest.sourceUrl)
      &&['conflicting_quote','quote_identity_or_state'].includes(result.reason)){
      const source=kind==='spot'?latest.spotContext:latest.sourceHealth;
      publicReaderFaults.set(kind,{generation:readers.generation,roundKey:latest.roundKey,run:comparisonRun,
        updateAt:Date.parse(source?.lastSourceUpdateAt),at:now()});
    }
    return result;
  }
  const settlementReader=settlementReaderFactory({...(publicFetchImpl?{fetchImpl:publicFetchImpl}:{}),now});
  const cycles=createBtcCycles(logFile+'.btc-cycles.sqlite');
  const comparison=createBtcComparison();
  let comparisonRun=0,comparisonStartedAt=-Infinity;
  const shadow=timing.measure('shadow_restore',()=>shadowLedgerFactory({filePath:logFile+'.shadow.jsonl',now,settlementReader}));
  const runningCosts=createRunningCostEstimator({now});
  let shadowError=false;
  const researchMarks=[];let trimmedMarks=0,researchAt=-Infinity,researchCache=null,researchError=false;
  function rememberResearchMark(record){
    if(record.type!=='observation')return;
    // Restore and HTTP ingestion have already crossed the public-record sanitizer.
    researchMarks.push(structuredClone({type:'observation',at:record.at,
      evidenceReceivedAt:record.evidenceReceivedAt||new Date(now()).toISOString(),observation:record.observation}));
    while(researchMarks.length>4096){researchMarks.shift();trimmedMarks++;}
  }
  function pairedObservationAge(){
    const connection=observerTransport?.status();
    if(!connection?.connected||latest?.acquisition?.generation!==connection.generation
      ||![latest.acquisition.eventReadAt,latest.acquisition.spotReadAt].every(at=>Date.parse(at)>=Math.max(comparisonStartedAt,connection.samplingResumedAt??-Infinity)))return null;
    for(const [kind,fault] of publicReaderFaults){
      if(fault.generation!==connection.generation||fault.roundKey!==latest.roundKey||fault.run!==comparisonRun)continue;
      const source=kind==='spot'?latest.spotContext:latest.sourceHealth;
      if(!(Date.parse(source?.lastSourceUpdateAt)>fault.updateAt&&Date.parse(source?.lastReadAt)>fault.at))return null;
    }
    return observationFreshnessMs(connection.intervalSeconds);
  }
  function publicSnapshot(at){return snapshot(latest,latestSpot,collectorStopped,logStatus,at,pairedObservationAge());}
  function safetyStatus(){return safety.observe({snapshot:publicSnapshot(now()),observationMaxAgeMs:pairedObservationAge(),
    connection:observerTransport?.status()||{},collectorStopped,executionUncertain,executionIssueRound,identityConflict:latest?.conflicts?.length>0});}
  function scopePriorOrderStart(proof,reportRefusal){
    safetyStatus();
    if(!safety.scopePriorOrderStart(proof,latest,observerTransport?.acceptsRecord(latest?.acquisition),reportRefusal))return false;
    executionUncertain=null;executionIssueRound=undefined;
    return true;
  }
  try {
    const archive=timing.measure('archive_read',()=>readArchive(logFile,now()));archiveMetadata=archive.metadata;
    if (archive.metadata.archivePartial) logStatus='restore_partial';
    timing.measure('history_replay',()=>{for (const record of archive.restoreRecords) {
      history.ingest(record, new Date(now()).toISOString());
      rememberResearchMark(record);
      if ((record.type === 'signal' || record.type === 'forecast') && record.reference) remember(signals, record.reference);
    }});
  } catch { logStatus = 'restore_unavailable'; }
  function context(settings = {}) {
    const packet = history.packet(latest, latestSpot, now(), {...settings, stopped:collectorStopped,observationMaxAgeMs:pairedObservationAge()});
    const stats=currentStats(cycles.snapshot(Date.parse(packet.asOf),collectorStopped,packet.current.observation));
    if(stats)packet.btcCycleStats=stats;
    packet.evidenceAvailability.archiveStatus = logStatus;
    packet.evidenceAvailability.importedArchive = archiveMetadata ? {
      loadedAt:archiveMetadata.loadedAt,partial:archiveMetadata.archivePartial,
      duplicateRecords:archiveMetadata.duplicateRecordCount,withheldForAmbiguousReference:archiveMetadata.historyWithheldRecordCount,
    } : {status:'unavailable'};
    return fitContextBudget(packet);
  }
  const chartObservationFields=new Set(['sourceUrl','title','observedAt','window','terms','threshold','roundKey',
    'exchangeContractId','pairs','sourceHealth','conflicts']);
  function acceptChartEvent(frame,read,receivedAt,issuedAt) {
    const raw=frame.observation, index=frame.eventIndex;
    if (collectorStopped || issuedAt<comparisonStartedAt || read<=comparisonStartedAt
      || !raw || typeof raw!=='object' || Array.isArray(raw) || raw.observedAt!==frame.eventReadAt
      || Object.keys(raw).some(key=>!chartObservationFields.has(key))
      || !index || Object.keys(index).length!==2 || index.status!=='observed' || typeof index.usd!=='number') return false;
    // The general observation sanitizer coalesces duplicate rows.
    const pairs=raw.pairs;
    if (!Array.isArray(pairs) || pairs.length!==2 || !['YES','NO'].every(side=>pairs.some(pair=>pair?.side===side))
      || !pairs.every(pair=>[pair.bid,pair.ask].every(price=>price===null||Number.isFinite(price)&&price>=0&&price<=100))
      || (raw.conflicts!==undefined && (!Array.isArray(raw.conflicts)||raw.conflicts.length))) return false;
    let event;
    try {event=sanitizeObservation(raw);} catch {return false;}
    if (!event.title || Date.parse(event.window?.start)%900000!==0) return false;
    return cycles.observeEvent(event,index,read,receivedAt,frame.generation,frame.cycleId)===true;
  }
  function append(record) {
    try {
      activeLogFile=appendRecord(logFile,record);
      logStatus = 'recording'; return true;
    } catch { logStatus = 'unavailable'; return false; }
  }
  provider = timing.measure('provider_create',()=>createProviderSession({getContext:context, fetchImpl,usageFetchImpl, now, credentialStore, stateStore,requireLive:true,
    onAcceptedForecast:()=>advanceShadow(),
    getRunningCost:at=>runningCosts.estimate(at),onUsage:(kind,event)=>runningCosts[kind](event),
    getSafety:safetyStatus,getObserverConnection:()=>observerTransport?.status(),
    resumeSafety:(id,proof)=>safety.resume(id,proof),recoverSafetyData:value=>safety.recoverData(value),scopePriorOrderStart,
    requestReady:packet=>packet.current?.liveUsable===true&&observerTransport.accepts(packet.current?.observation?.acquisition),
    getMatchedPayouts(capture){
      const current=latest?.acquisition;
      return current&&capture?.generation===current.generation&&capture.cycleId===current.cycleId
        &&capture.capturedAt===current.capturedAt?latestPayouts:null;
    },
    // Issuing a capture does not invalidate the previous fresh paired capture for display.
    ratingsPublishReady:packet=>packet.current?.liveUsable===true&&observerTransport.acceptsRecord(packet.current?.observation?.acquisition),
    getEligibility:entryForRound, appendForecast(record) {
    const clean = sanitize({...record, evidenceReceivedAt:new Date(now()).toISOString()});
    if (!append(clean)) throw Error('archive unavailable');
    history.ingest(clean); remember(signals, clean.reference);
    try{
      const view=provider.simulationState(),o=clean.forecast.inputObservation;
      const plan=Review.buildPublicPlan({observation:o,spot:o.spotContext,forecast:clean.forecast,assumptions:researchAssumptions(view)},Date.parse(clean.at));
      if(shadow.recordResearch&&!shadow.recordResearch('research_plan',planRecord(clean.reference,plan)))researchError=true;
    }catch{researchError=true;}
  }}));
  function researchAssumptions(view){
    const costs=view.decisionCosts||view.settings?.decisionCosts||{},declared=costs.settlementFeeCents;
    const estimate=view.runningCostEstimate,expense=['assumed','calculated'].includes(estimate?.status)&&Number.isFinite(estimate.value)&&estimate.value>=0?estimate.value:null;
    return {jevExpenseCents:expense,fees:{openingFeeCentsPerContract:2,closingFeeCentsPerContract:2,
      settlementFeeCentsPerContract:Number.isFinite(declared)?Math.max(2,declared):null}};
  }
  function researchFeeBasis(settings){const costs=settings?.decisionCosts||{},amount=value=>Number.isFinite(value)&&value>=0?value:null;
    return {openingFeeCentsPerContract:2,closingFeeCentsPerContract:2,settlementFeeCentsPerContract:amount(costs.settlementFeeCents),
      declaredRunningCostPerRoundCents:amount(costs.runningCostPerRoundCents),developmentCostMethod:'previous-three-completed-rounds-else-two-cent-baseline',
      nativeFeeSchedule:null,actualFeesVerified:false};}
  function studyFingerprints(feeBasis){return {rule:RESEARCH_CODE.rule,input:RESEARCH_CODE.input,cost:researchHash([RESEARCH_CODE.cost,feeBasis])};}
  let researchFlight=null;
  function researchPanel(force=false){
    if(researchFlight)return force?researchFlight.then(()=>researchPanel(true)):researchFlight;
    const at=now();if(!force&&researchCache&&at>=researchAt&&at-researchAt<5000)return Promise.resolve(researchCache);
    researchFlight=buildResearchPanel(at).finally(()=>{researchFlight=null;});
    return researchFlight;
  }
  async function buildResearchPanel(at){
    const marks=researchMarks.slice(),trimmed=trimmedMarks;
    try{
      const p=provider.status(),state={...shadow.status(at),asOf:new Date(at).toISOString()},stored=shadow.research?.(at)||{plans:[],studies:[]};
      const review=latest&&latestSpot&&p.lastForecast?Review.buildPublicPlan({observation:latest,spot:latestSpot,forecast:p.lastForecast,
        decisionMath:p.decisionMath,assumptions:researchAssumptions(p)},at):null;
      const record=stored.studies.at(-1)||null,study={status:'not_frozen',reason:null,record,evaluation:null};
      const studyExport=record?shadow.export(at):null;
      const evaluation=await Research.evaluateResearchAsync({shadow:state,publicRecords:marks});
      if(record){
        const start=Date.parse(record.manifest.evaluationStart),end=Date.parse(record.manifest.evaluationEnd);
        const fingerprints=studyFingerprints(researchFeeBasis(p.settings));
        const sameProtocol=['rule','input','cost'].every(role=>fingerprints[role]===record.manifest[role+'Fingerprint'])
          &&RESEARCH_CODE.regime===record.manifest.regimeDefinitionFingerprint;
        if(!sameProtocol){study.status='protocol_changed';study.reason='frozen_protocol_does_not_match_current_runtime';}
        else{
          study.status=at<start?'waiting':at<end?'collecting':'completed';
          try{const exported=studyExport,rounds=(exported.history||exported.rounds).filter(r=>Date.parse(r.start)>=start&&Date.parse(r.end)<=end);
            study.evaluation=await Research.evaluateResearchAsync({shadow:{...exported,rounds,asOf:new Date(at).toISOString()},publicRecords:marks,
              holdoutManifest:record.manifest,fingerprints});
            if(study.evaluation.holdout.status==='invalid_or_leaking_manifest')study.status='unavailable';
          }catch{study.status='unavailable';}
        }
      }
      const archiveBlocked=['blocked','unavailable'].includes(state.status);
      researchCache={schemaVersion:'research-panel/v1',asOf:new Date(at).toISOString(),status:shadowError||researchError||archiveBlocked?'unavailable':'ready',
        reason:shadowError?'shadow_processing_failed':researchError||archiveBlocked?'research_archive_unavailable':null,plans:stored.plans,review,evaluation,study,
        budgets:Review.budgetComparison({history:evaluation.budgetHistory,feeScenario:null},at),
        markRetention:{count:marks.length,limit:4096,trimmed,firstAt:marks[0]?.at||null,lastAt:marks.at(-1)?.at||null,continuous:false}};
    }catch{researchCache={schemaVersion:'research-panel/v1',asOf:new Date(at).toISOString(),status:'unavailable',reason:'research_data_unavailable',
      plans:[],review:null,evaluation:null,study:{status:'unavailable',record:null,evaluation:null},budgets:null,
      markRetention:{count:marks.length,limit:4096,trimmed,firstAt:null,lastAt:null,continuous:false}};}
    researchAt=now();return researchCache;
  }
  async function freezeResearchStudy(){
    const at=now(),stored=shadow.research?.(at);if(!stored||!shadow.recordResearch)throw Error('research archive unavailable');
    const old=stored.studies.at(-1);if(old&&at<Date.parse(old.manifest.evaluationEnd))return {status:'already_frozen',study:old,research:await researchPanel(true)};
    const p=provider.status(),feeBasis=researchFeeBasis(p.settings),fingerprints=studyFingerprints(feeBasis),start=Math.floor(at/900000)*900000+900000;
    const previous=shadow.export(at).history||shadow.status(at).rounds;
    const manifest=Research.freezeHoldout({frozenAt:new Date(at).toISOString(),trainingEnd:new Date(at).toISOString(),
      evaluationStart:new Date(start).toISOString(),evaluationEnd:new Date(start+10*900000).toISOString(),
      trainingRoundIds:previous.filter(r=>Date.parse(r.end)<=at&&Date.parse(r.at)<=at).map(r=>r.id),
      ruleFingerprint:fingerprints.rule,inputFingerprint:fingerprints.input,costFingerprint:fingerprints.cost,regimeDefinitionFingerprint:RESEARCH_CODE.regime});
    const value={schemaVersion:'research-study-record/v1',id:manifest.fingerprint,createdAt:manifest.frozenAt,feeBasis,codeFingerprints:{...RESEARCH_CODE},manifest};
    if(!shadow.recordResearch('research_study',value))throw Error('research archive unavailable');
    return {status:'frozen',study:value,research:await researchPanel(true)};
  }
  function advanceShadow(){
    try{
      const view=provider.simulationState(),ready=safetyStatus().ready===true;
      shadow.observe({observation:latest,spot:latestSpot,forecast:view.forecast,
        observerRunning:!collectorStopped,jevRunning:view.running&&ready,
        decisionCosts:view.decisionCosts,runningCostEstimate:view.runningCostEstimate,sessionId:view.sessionId,sessionDeadline:view.sessionDeadline},now());
      shadowError=false;
    }catch{shadowError=true;}
  }
  let firstBootstrap=false;
  const server = http.createServer(async (req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, {
        'Content-Type':'application/json', 'Cache-Control':'no-store',
        ...(req.headers.origin === origin
          ? {'Access-Control-Allow-Origin':origin, 'Vary':'Origin'} : {}),
      });
      res.end(JSON.stringify(body));
    };
    if (req.headers.host !== `127.0.0.1:${server.address()?.port}`) return reply(403, {error:'forbidden'});
    if(req.url==='/extension-update'){
      if(req.method!=='GET'||req.headers.origin!==origin||req.headers['transfer-encoding']
        ||req.headers['content-length']&&req.headers['content-length']!=='0')return reply(403,{error:'forbidden'});
      const update=readyExtensionUpdate(repairControlStore?.folder,repoRoot,extensionId,bootstrapInstanceId,now());
      if(!update)return reply(200,{update:null});
      const status=provider.status();
      const idle=['configured_stopped','not_connected'].includes(status.state)
        &&['running','requestInFlight','analysisResumePending','forecastRefreshPending'].every(k=>status[k]===false);
      return reply(200,{update:idle?update:null});
    }

    if(req.url==='/diagnostics/startup-timing'){
      if(req.method!=='GET'||req.headers.origin&&req.headers.origin!==origin||req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0')return reply(403,{error:'forbidden'});
      return reply(200,timing.snapshot({pid:process.pid,instanceId:bootstrapInstanceId,sourceHash:BOOTSTRAP_SOURCE_HASH}));
    }
    if(req.method==='GET'&&req.url==='/bootstrap/status'&&(!req.headers.origin||req.headers.origin===origin)){
      // This GET has no native request ID. HTTP finish does not prove a native ACK.
      if(startupTiming&&!firstBootstrap){firstBootstrap=true;timing.mark('first_bootstrap','begin','pending');res.once('finish',()=>timing.mark('first_bootstrap','end','finished'));}
      const value=provider.status();
      return reply(200,{version:1,instanceId:bootstrapInstanceId,pid:process.pid,sourceHash:BOOTSTRAP_SOURCE_HASH,buildVersion:BUILD_VERSION,ready:true,
        provider:Object.fromEntries(['running','requestInFlight','analysisResumePending','forecastRefreshPending'].map(key=>[key,typeof value[key]==='boolean'?value[key]:null]))});
    }
    if(req.method==='GET'&&req.url==='/settlement-history'&&(!req.headers.origin||req.headers.origin===origin)){
      // Public contract resolutions only. The extension alone can join these to a private fill.
      let rows;
      try{if(!shadowError)rows=shadow.settlementHistory?.(now());}catch{rows=null;}
      return Array.isArray(rows)?reply(200,{version:1,rows}):reply(503,{error:'settlement_history_unavailable'});
    }
    if(req.method==='GET'&&['/shadow','/shadow/export'].includes(req.url)
      &&(!req.headers.origin||req.headers.origin===origin)){
      try{const at=now(),value=req.url==='/shadow'?shadow.status(at):shadow.export(at);
        if(req.url==='/shadow'&&!shadowError&&value.status!=='blocked'){
          try{value.simulatedIntervals=cycles.simulatedIntervals(shadow.entryHistory(),at);}
          catch{/* An unavailable simulation must not suppress shadow status. */}
        }
        return reply(200,{...value,
        ...(req.url==='/shadow/export'?{researchArchive:value.research||null}:{}),research:await researchPanel(),
        ...(shadowError?{status:'unavailable',reason:'shadow_processing_failed'}:{})});}
      catch{return reply(503,{version:1,mode:'shadow',status:'unavailable',reason:'shadow_processing_failed'});}
    }
    if(req.method==='GET'&&req.url==='/research'&&(!req.headers.origin||req.headers.origin===origin))return reply(200,await researchPanel());
    if(req.method==='GET'&&req.url==='/public-btc'&&(!req.headers.origin||req.headers.origin===origin)){
      const readers=currentPublicReaders();
      try{return reply(200,readerResult('spot',await readers.spot.read(),readers));}catch{return reply(503,{status:'unavailable',reason:'public_btc_unavailable',spot:null});}
    }
    if (req.method === 'GET' && req.url === '/snapshot'
      && (!req.headers.origin || req.headers.origin === origin)) {
      const runtime=provider.runtimeState();
      const snapshotAt=now();
      return reply(200, {...publicSnapshot(snapshotAt),
        btcCycleStats:cycles.snapshot(snapshotAt,collectorStopped),
        btcComparison:comparison.snapshot(snapshotAt,collectorStopped?null:observerTransport.status().generation,comparisonRun),
        publicReaderDiagnostics,
        collectorPhase:collectorStopped ? 'stopped' : collectorPhase, collectorPhaseAt,
        logDestination:activeLogFile,logArchive:archiveMetadata,collectorDiagnostics,
        manualUiDiagnostics:{version:1,views:[...manualUiViews.values()].map(value=>({...value,
          stale:!Number.isFinite(snapshotAt)||[value.capturedAt,value.receivedAt].some(at=>snapshotAt<at||snapshotAt-at>=5000)}))},
        capabilities:{observerStopStopsJev:true,perSideQuotes:true,currentQuoteEstimates:true,backgroundObserver:true,manualOrders:true},
        observerConnection:observerTransport.status(),buildVersion:BUILD_VERSION,providerState:runtime.state,providerRunning:runtime.running,
        safety:safetyStatus(),repair:repair.status(),logWatch:logWatch.status()});
    }
    if (req.method === 'GET' && ['/provider/status','/context','/entry','/safety'].includes(req.url)
      && (!req.headers.origin || req.headers.origin === origin)) {
      if (req.url === '/entry') {provider.runtimeState();return reply(200,entryForRound(latest?.roundKey));}
      if(req.url==='/safety')return reply(200,{...safetyStatus(),repair:repair.status(),logWatch:logWatch.status()});
      if(req.url==='/context'){
        try{return reply(200,context(provider.status().settings));}
        catch(error){return reply(503,{status:'unavailable',reason:error?.message==='context budget exceeded'?'context_budget_exceeded':'context_unavailable'});}
      }
      return reply(200,provider.status());
    }
    if (req.method === 'GET' && req.url === '/export'
      && (!req.headers.origin || req.headers.origin === origin)) {
      try { return reply(200, recordedExport(logFile, now())); }
      catch { return reply(503, {error:'recorded export unavailable'}); }
    }
    if (req.headers.origin !== origin) return reply(403, {error:'forbidden'});
    const requestedHeaders = req.headers['access-control-request-headers'];
    if (req.method === 'OPTIONS' && WRITE_ROUTES.includes(req.url)
      && requestedHeaders?.toLowerCase().split(/\s*,\s*/)
        .every(header => ['content-type', 'x-market-observer'].includes(header))) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin':origin, 'Access-Control-Allow-Methods':'POST',
        'Access-Control-Allow-Headers':'Content-Type, X-Market-Observer', 'Vary':'Origin',
      });
      return res.end();
    }
    if (req.method !== 'POST' || !WRITE_ROUTES.includes(req.url)
      || req.headers['x-market-observer'] !== '1'
      || req.headers['content-type'] !== 'application/json') {
      return reply(404, {error:'not found'});
    }
    let body = '';
    let size = 0;
    req.setTimeout(3000, () => req.destroy());
    req.on('data', chunk => {
      size += chunk.length;
      if (size > (req.url === '/provider/image' ? MAX_IMAGE_BODY : MAX_BODY)) req.destroy();
      else body += chunk;
    });
    req.on('end', async () => {
      try {
        const incoming = JSON.parse(body);
        if(req.url==='/public-settlement'){
          const fields=['sourceUrl','eventId','instrumentId','symbol','title','window','threshold','condition'];
          if(!incoming||Object.keys(incoming).join(',')!=='identity'||!incoming.identity
            ||Object.keys(incoming.identity).sort().join(',')!==[...fields].sort().join(',')
            ||Object.keys(incoming.identity.window||{}).sort().join(',')!=='end,start')throw Error('invalid settlement identity');
          const identity=sanitizeIdentity(incoming.identity);if(!identity)throw Error('invalid settlement identity');
          const {fingerprint,...canonical}=identity;
          if(fields.some(key=>key==='window'?JSON.stringify(canonical.window)!==JSON.stringify({start:incoming.identity.window.start,end:incoming.identity.window.end})
            :canonical[key]!==incoming.identity[key]))throw Error('noncanonical settlement identity');
          let result;try{result=await settlementReader.read(canonical);}catch{}
          const receipt=await SettlementProof.verifyTerminalProof(canonical,{status:'settled',identity,proof:result},now());
          if(receipt){
            const {reason,...proof}=receipt;
            return reply(200,{status:'settled',identity,proof});
          }
          const allowed=new Set(['closed','identity_or_cutoff_unverified','reader_busy','settlement_unverified','response_invalid','response_too_large','request_timeout','request_failed']);
          return reply(200,{status:'unknown',reason:allowed.has(result?.reason)?result.reason:'settlement_unverified',identityFingerprint:fingerprint});
        }
        if(req.url==='/research/study'){
          if(!incoming||Object.keys(incoming).join(',')!=='action'||incoming.action!=='freeze')throw Error('invalid research study request');
          try{return reply(200,await freezeResearchStudy());}catch{return reply(503,{status:'unavailable',reason:'research_archive_unavailable'});}
        }
        if(req.url==='/public-book'){
          if(!incoming||Object.keys(incoming).sort().join(',')!=='sourceUrl'||typeof incoming.sourceUrl!=='string')throw Error('invalid public book request');
          const readers=currentPublicReaders();
          return reply(200,readerResult('event',await readers.event.read(incoming.sourceUrl),readers,incoming.sourceUrl));
        }
        if(req.url==='/safety/ack'){
          if(Object.keys(incoming).sort().join(',')!=='incidentId'||typeof incoming.incidentId!=='string')throw Error('invalid acknowledgement');
          return reply(safety.acknowledge(incoming.incidentId)?200:409,safetyStatus());
        }
        if(req.url==='/safety/issue'){
          if(Object.keys(incoming).sort().join(',')!=='active,reason,roundKey'||incoming.reason!=='execution_uncertain'
            ||typeof incoming.active!=='boolean'||!latest?.roundKey||incoming.roundKey!==latest.roundKey)throw Error('invalid safety issue');
          if(!incoming.active&&((executionUncertain===true&&executionIssueRound!==incoming.roundKey)
            ||!safety.canClearExecutionIssue(incoming.roundKey)))return reply(409,safetyStatus());
          executionUncertain=incoming.active;executionIssueRound=incoming.roundKey;
          provider.reconcileContext();return reply(200,safetyStatus());
        }
        if(req.url==='/safety/prior-order-start'){
          const stopped=provider.status();
          if(stopped.manualRatingsPause||stopped.running!==false||stopped.requestInFlight!==false||stopped.analysisResumePending!==false||stopped.forecastRefreshPending!==false)return reply(409,safetyStatus());
          let entryRefusal='promotion_scope_refused';
          if(!scopePriorOrderStart(incoming,reason=>{entryRefusal=sanitizePromotionRefusal(reason)??'promotion_scope_refused';}))
            return reply(409,{...safetyStatus(),entryRefusal});
          const scoped=safetyStatus();
          return reply(scoped.ready===true&&scoped.state==='healthy'&&scoped.incidentId===null&&scoped.observerGeneration===incoming.observerGeneration?200:409,scoped);
        }
        if (req.url === '/entry') {
          if (!latest?.roundKey || incoming.roundKey !== latest.roundKey
            || !['none','filled','unknown'].includes(incoming.state) || typeof incoming.hold !== 'boolean') throw Error('invalid entry acknowledgement');
          const previous = entryEligibility.get(incoming.roundKey);
          if (previous?.state === 'filled' && incoming.state !== 'filled') return reply(409,{error:'entry already reported'});
          entryEligibility.set(incoming.roundKey,{state:incoming.state,hold:incoming.hold});
          if (entryEligibility.size > 11) entryEligibility.delete(entryEligibility.keys().next().value);
          return reply(200,{state:incoming.state,hold:incoming.hold});
        }
        if (req.url === '/provider/key') return reply(200, provider.configure(incoming));
        if (req.url === '/provider/forget') return reply(200, provider.forget(incoming));
        if (req.url === '/provider/control') {
          if(provider.canCaptureCostStart?.(incoming))try{await provider.captureCostBoundary('start',String(incoming.commandId));}catch{}
          return reply(200, provider.control(incoming));
        }
        if (req.url === '/provider/settings') return reply(200, provider.updateSettings(incoming));
        if (req.url === '/provider/image') return reply(200, provider.acceptImage(incoming));
        if (req.url === '/provider/tick') return reply(200, await provider.tick());
        if (req.url === '/collector') {
          if(incoming&&Object.hasOwn(incoming,'manualUiDiagnostic')){
            if(Object.keys(incoming).join(',')!=='manualUiDiagnostic'||Buffer.byteLength(body,'utf8')>1024)throw Error('invalid manual UI diagnostic');
            const value=sanitizeManualUiDiagnostic(incoming.manualUiDiagnostic),receivedAt=now(),previous=manualUiViews.get(value.view);
            if(!Number.isFinite(receivedAt)||receivedAt<value.capturedAt||receivedAt-value.capturedAt>=5000
              ||previous&&(value.sequence<=previous.sequence||value.capturedAt<previous.capturedAt))return reply(409,{status:'diagnostic_rejected'});
            let staleView=null;
            if(!previous&&manualUiViews.size>=4){
              staleView=[...manualUiViews].find(([,v])=>receivedAt>=v.capturedAt&&receivedAt-v.capturedAt>=5000)?.[0];
              if(!staleView)return reply(409,{status:'diagnostic_capacity'});
            }
            if(staleView)manualUiViews.delete(staleView);
            manualUiViews.set(value.view,{...value,receivedAt});
            return reply(200,{status:'manual_ui_diagnostic_received'});
          }
          if (incoming.diagnostics) {
            const value=sanitizeCollectorDiagnostics(incoming.diagnostics);
            if (!collectorDiagnostics || value.at>collectorDiagnostics.at
              || (value.at===collectorDiagnostics.at&&value.attemptedAction!=='NONE'))collectorDiagnostics=value;
            return reply(200,{status:'diagnostics_received'});
          }
          if (typeof incoming?.active === 'boolean') {
            if (incoming.commandId !== undefined) {
              if (!Number.isSafeInteger(incoming.commandId) || incoming.commandId < 1) throw Error('invalid command');
              if (incoming.commandId <= lastCommandId) return reply(200, {status:'superseded'});
              lastCommandId = incoming.commandId;
            } else if (lastCommandId) {
              return reply(409, {error:'command ID required'});
            }
            collectorStopped = !incoming.active;
            if (collectorStopped) {cycles.stop();provider.stop();}
            else {comparisonRun++;comparisonStartedAt=now();}
            collectorPhase = collectorStopped ? 'stopped' : 'waiting';
          } else if (['burst', 'observing', 'waiting', 'recovering', 'recovery_failed','boundary_wait','catching_up','verifying','clock_uncertain'].includes(incoming?.status)) {
            if (!collectorStopped) collectorPhase = incoming.status;
          } else {
            throw Error('invalid collector state');
          }
          collectorPhaseAt = new Date(now()).toISOString();
          return reply(200, {status:collectorStopped ? 'stopped' : collectorPhase});
        }
        if (incoming.type === 'forecast') throw Error('forecast must be provider issued');
        const observationAge=(incoming.type==='observation'&&incoming.observation?.acquisition||incoming.type==='spot')
          ? readerAge():4999;
        const record = sanitize(incoming,observationAge);
        if (record.observation?.acquisition && !observerTransport.acceptsRecord(record.observation.acquisition)) {
          return reply(409,{error:'superseded capture'});
        }
        if (req.url === '/decisions') {
          return reply(503, {error:'use explicit provider controls'});
        }
        record.evidenceReceivedAt = new Date(now()).toISOString();
        const observedAt = record.observation?.observedAt || record.spot?.observedAt;
        if (observedAt && Date.parse(observedAt) > now() + 2000) {
          throw Error('future observation');
        }
        const spot = record.spot || record.observation?.spotContext;
        if (spot && Date.parse(spot.observedAt) > now() + 2000) throw Error('future spot');
        if (record.type === 'user_reported_outcome' && !signals.has(record.reference)) {
          throw Error('signal required');
        }
        const direct=record.observation;
        const acquisition=direct?.acquisition;
        const olderCycle=acquisition&&acquisition.generation===latest?.acquisition?.generation
          &&acquisition.cycleId<latest.acquisition.cycleId;
        if (record.type === 'observation'&&!olderCycle
          && (!latest || Date.parse(record.observation.observedAt) >= Date.parse(latest.observedAt))) {
          record.observation=mergeObservations(latest,record.observation,observationAge);
          latest = record.observation;
          // Keep the summary out of public observations, archives and exports.
          latestPayouts=acquisition&&observerTransport.accepts(acquisition)
            ?sanitizeMatchedPayouts(incoming.matchedPayouts,now()):null;
        }
        if (spot&&!olderCycle && (!latestSpot || Date.parse(spot.observedAt) > Date.parse(latestSpot.observedAt))) {
          latestSpot = spot;
        }
        provider.reconcileContext();
        const line = JSON.stringify(record);
        const hash = crypto.createHash('sha256').update(JSON.stringify({...record,evidenceReceivedAt:undefined})).digest('hex');
        if (seen.has(hash)) return reply(200, {status:'duplicate'});
        history.ingest(record);
        if (!append(record)) {
          return reply(507, {error:'log unavailable'});
        }
        if(!collectorStopped&&!olderCycle&&(record.type==='observation'||record.type==='spot')){
          // Use only this accepted pair. Merged observations may retain an old side.
          // A queued pair can arrive after a Stop and Start on the same socket.
          if(acquisition&&record.observation===latest&&req.url==='/records'
            &&[acquisition.eventReadAt,acquisition.spotReadAt,acquisition.capturedAt].every(at=>Date.parse(at)>comparisonStartedAt)){
            const event=latest.conflicts.length?latest:direct,at=Date.parse(record.evidenceReceivedAt);
            const index=comparison.observe(event,incoming.eventIndex,at,comparisonRun);
            cycles.observe(event,index,at);
          }
        }
        rememberResearchMark(record);
        if (record.type === 'signal' && record.reference) remember(signals, record.reference);
        remember(seen, hash);
        if(record.type==='observation'||record.type==='spot')advanceShadow();
        if(record.type==='observation'&&record.observation?.acquisition&&!collectorStopped)void provider.tick().catch(()=>{});
        return reply(201, {status:'recorded'});
      } catch {
        return reply(400, {error:'invalid record'});
      }
    });
  });
  observerTransport=attachObserver(server,{origin,now,onChartEvent:acceptChartEvent,providerRunning:()=>provider.isRunning(),
    getSafety:()=>{provider.reconcileContext();return safety.status();}});
  server.on('listening',()=>{timing.mark('listen','end','returned');healthTimer=setInterval(()=>{
    if(!collectorStopped)cycles.advance(now());
    runningCosts.heartbeat(now());provider.reconcileContext();advanceShadow();
    void shadow.resolvePending().catch(()=>{shadowError=true;});
    void repair.drain().catch(()=>{});
    void logWatch.tick({stopped:collectorStopped,phase:collectorPhase,logStatus,connection:observerTransport.status(),
      safety:safety.status(),snapshot:publicSnapshot(now())}).catch(()=>{});
  },healthIntervalMs);healthTimer.unref?.();});
  // An upgraded Observer socket can delay the close event beyond local storage cleanup.
  const closeServer=server.close.bind(server);
  server.close=(...args)=>{
    logWatch.close();
    cycles.close();
    return closeServer(...args);
  };
  server.on('close',()=>{clearInterval(healthTimer);cycles.close();repair.close();shadow.close();settlementReader.close();});
  timing.mark('create_server','end','returned');return server;
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--repo-root')) throw Error('invalid option');
    const options=cliStartupTiming.measure('cli_stores',()=>({
      extensionId:process.env.EXTENSION_ID,
      usageFetchImpl:globalThis.fetch,
      credentialStore:require('./credential-store.cjs').createCredentialStore(),
      stateStore:require('./provider-state-store.cjs').createStateStore(),
      incidentStore:createIncidentStore(),repairControlStore:createRepairControl(),repoRoot:args[1]||path.dirname(__dirname),
      logFile:resolveLogFile(args[1]),startupTiming:cliStartupTiming,
    }));
    const server=createServer(options);cliStartupTiming.mark('listen','begin','pending');
    server.listen(PORT, '127.0.0.1', () => console.log('Collector companion on 127.0.0.1:8765; provider disabled'));
  } catch {
    console.error('Invalid companion configuration');
    process.exitCode = 1;
  }
}

module.exports = {sanitize, parseDecision, createServer, snapshot, resolveLogFile, recordedExport,BOOTSTRAP_SOURCE_FILES,BOOTSTRAP_SOURCE_HASH,createStartupTiming};
