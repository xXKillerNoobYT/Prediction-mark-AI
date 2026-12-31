const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Market = require('../extension/market.js');
const PublicRecords = require('../extension/public-records.js');
const ExportData = require('../extension/export-data.js');
const Estimates = require('../extension/estimate.js');

function deferred() {
  let resolve;
  return {promise:new Promise(done => { resolve = done; }), resolve:value => resolve(value)};
}
function freshSource(at) {
  return {lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
}
function pairedObservation(value,at=value.observedAt) {
  return {...value,sourceHealth:freshSource(at),acquisition:{status:'paired',generation:'fixture',cycleId:1,
    capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0}};
}
function spotObservation(at,price='$63,800.00') {
  return {price,observedAt:at,...freshSource(at)};
}
function observerHealthSample(observation, now, cycleId) {
  const at=new Date(now).toISOString();
  const captured=pairedObservation({...observation,observedAt:at,pairs:observation.pairs.map(pair=>({...pair,observedAt:at}))});
  captured.acquisition.cycleId=cycleId;
  return {observation:captured,spot:spotObservation(at),acquisitionDiagnostics:{at,cycleId,generation:'fixture',status:'paired'}};
}
function observerHealthConnection(now) {
  return {status:'connected',at:new Date(now-100).toISOString(),generation:'fixture',intervalSeconds:1};
}
function observation() {
  return pairedObservation({sourceUrl:'https://robinhood.com/events/popup-fixture', observedAt:'2026-11-14T23:34:00Z',
    title:'BTC 15 min · 6:30–6:45 PM EST', window:{start:'2026-11-14T23:30:00Z', end:'2026-11-14T23:45:00Z'},
    pairs:[{side:'NO', threshold:'63,713.28', condition:'or above', bid:65, ask:66}]});
}
for(const page of ['settings.html','sidepanel.html','popup.html']){
  test('Observer interval Settings copy matches the input range in '+page,()=>{
    const html=fs.readFileSync(require.resolve('../extension/'+page),'utf8');
    const field=html.split('<label for="interval">')[1]?.split('</div>',1)[0]||'';
    const input=field.match(/<input id="interval"[^>]*\bmin="(\d+)"[^>]*\bmax="(\d+)"[^>]*>/);
    assert.deepEqual(input?.slice(1),['1','15']);
    const help=field.split('<small>')[1]?.split('</small>',1)[0];
    assert.equal(help,input[1]+'–'+input[2]+' seconds. Observations only.');
  });
}
test('Observer interval settings explain freshness and reject invalid edits without replacing the saved interval',async()=>{
  for(const page of ['settings.html','sidepanel.html','popup.html']){
    const f=await harness({pageUrl:'chrome-extension://fixture/'+page,state:{intervalSeconds:1}});
    const hint=()=>f.elements.get('observationIntervalHint').textContent;
    assert.match(hint(),/\b5 seconds\b/);
    for(const [input,limit] of [['1',5],['2',10],['3',15],['15',15]]){
      f.edit('interval',input);
      assert.match(hint(),new RegExp(`\\b${limit} seconds\\b`));
      assert.match(hint(),/wait.*next valid observation/i);
      await f.click('saveInterval');assert.equal(f.state.intervalSeconds,Number(input));
    }
    for(const invalid of ['0','16','60','1.5','Infinity','NaN','']){
      f.edit('interval',invalid);await f.click('saveInterval');
      assert.equal(f.state.intervalSeconds,15);
      assert.match(f.elements.get('intervalStatus').textContent,/1 to 15/);
    }
  }
  for(const saved of [16,60,null,'3']){
    const f=await harness({settings:true,state:{intervalSeconds:saved}});
    assert.equal(f.state.intervalSeconds,saved);
    assert.match(f.elements.get('observationIntervalHint').textContent,/saved interval is invalid.*1 to 15/i);
  }
});
async function harness(options = {}) {
  const page=options.pageUrl?new URL(options.pageUrl).pathname.slice(1):options.settings?'settings.html':options.panel?'sidepanel.html':'popup.html';
  assert.ok(['settings.html','sidepanel.html','popup.html'].includes(page));
  const html = fs.readFileSync(require.resolve('../extension/' + page), 'utf8');
  const elements = new Map();
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
    elements.set(id, {value:id === 'interval' ? '5' : '', checked:false, disabled:false, textContent:'', handlers:{},style:{},attributes:{},
      addEventListener(event, handler) { this.handlers[event] = handler; },
      setAttribute(name,value) { this.attributes[name]=value; },
      removeAttribute(name){delete this.attributes[name];},
      click() { return this.handlers.click?.({type:'click',isTrusted:true,currentTarget:this}); }});
  }
  const budgetTable=elements.get('researchBudgetRows');if(budgetTable){budgetTable.children=[];
    budgetTable.appendChild=function(value){this.children.push(value);};budgetTable.replaceChildren=function(){this.children=[];};}
  const state = {eventTabId:1,collectorCommandId:1,collectorReadyCommandId:1,...options.state};
  if(state.observation&&!Object.hasOwn(options.state||{},'observationBinding')&&state.collectorReadyCommandId===state.collectorCommandId){
    const current=PublicRecords.sanitizeObservation(state.observation);
    state.observationBinding={collectorCommandId:state.collectorCommandId,eventTabId:state.eventTabId,sourceUrl:current.sourceUrl,roundKey:current.roundKey};
  }
  let now = options.now || Date.now();
  let mockProvider = {configured:false,running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,state:'not_connected',settings:{intervalSeconds:5},...options.providerStatus};
  const providerRequests = [], panelMessages = [], intervals = [], optionsOpened = [], snapshotReads=[],shadowReads=[],researchReads=[],researchWrites=[],entryWrites=[],windowCreates=[],providerReads=[];
  let budgetCalculations=0;
  const timeouts=new Map();let timeoutId=0;
  let modelTicks = 0;
  let automaticStatus={state:'disarmed',reason:null,canArm:false,limits:null,progress:null,...options.automaticStatus};
  let workflowStatus={state:options.privateSnapshot?'running':'stopped',mode:'manual',cycleLimit:0,remainingCycles:null,reason:null,stopPending:false,recoveryPending:false,...options.workflowStatus};
  if(options.orderList){const list=elements.get('openOrderList');list.children=[];list.replaceChildren=function(){this.children=[];};list.appendChild=function(value){this.children.push(value);};}
  let privatePhase='OFF',workflowCommand=0;
  let privateOrder=options.privateOrder||{kind:'IDLE'};
  let entryEpoch=0,entryPending=false,entryQueue=Promise.resolve();
  const entryView=(epoch,entry,confirmed=true)=>({authority:{instance:'fixture-entry',epoch,roundKey:state.observation?.roundKey},
    blocked:entryPending||epoch!==entryEpoch||entry?.origin==='user'&&entry.hold===true,confirmed,entry});
  const changes = [];
  const listeners = [];
  const receiptStore=options.sharedStart;
  const locks=receiptStore?(receiptStore.locks??=new Map()):new Map();
  const testLocks={request(name,action){
    const task=(locks.get(name)||Promise.resolve()).catch(()=>{}).then(action);
    locks.set(name,task);
    return task;
  }};
  const delayedPreferenceChanges=[];
  const tabs = new Map();
  const created = [];
  const commands = [],diagnosticRequests=[],clockReads=[];
  const downloads = [];
  const blobs = new Map();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const chrome = {
    runtime:{id:'fixture',getURL:page=>'chrome-extension://fixture/'+page,
      async openOptionsPage(){optionsOpened.push(true);},
      async sendMessage(message){
        panelMessages.push(message);
        if(options.workflowWorker&&message.type.startsWith('WORKFLOW_'))return options.workflowWorker(message);
        if(message.type==='OBSERVER_START'){
          if(options.observerReply)return options.observerReply;
          const previous=state.collectorCommandId;
          if(options.createGate)await options.createGate.promise;
          if(state.collectorCommandId!==previous)return {status:'observations_not_ready',reason:'collector_changed'};
          const id=Math.max(now,previous||0)+1;
          await chrome.storage.local.set({collectorCommandId:id,collectorReadyCommandId:null,observationBinding:null});
          if(options.startGate)await options.startGate.promise;
          if(state.collectorCommandId!==id)return {status:'observations_not_ready',reason:'collector_changed'};
          await chrome.storage.local.set({enabled:true,collectorStatus:'waiting'});
          return options.afterCollectorStart||{status:'started'};
        }
        if(message.type==='OWN_POOL_STATUS')return options.readBudget?options.readBudget():options.executionBook||{status:'unsupported-fixture'};
        if(message.type==='OWN_POOL_UPDATE')return options.updateBudget?.(message);
        if(message.type==='OWN_HISTORY_READ')return options.historyResult;
        if(message.type==='PREDICT_ACTIVITY_READ'&&options.activityReadResult)return options.activityReadResult;
        if(message.type==='OWN_POOL_ENROLL')return options.enrolledBook||options.executionBook||{scope:'app-owned-entry',state:'blocked',reason:'own_ledger_unavailable'};
        if(options.workflowSession&&['WORKFLOW_START','WORKFLOW_STOP','WORKFLOW_STATUS'].includes(message.type)){
          const value=await (message.type==='WORKFLOW_START'?options.workflowSession.start(message):message.type==='WORKFLOW_STOP'
            ?message.origin==='collector_dependency'?options.workflowSession.stopForCollectorDependency(()=>state.enabled!==true&&message.collectorCommandId===(state.collectorCommandId??null),()=>{}):options.workflowSession.stop()
            :options.workflowSession.refresh());
          if(message.type==='WORKFLOW_STATUS'&&options.workflowStatusGate)await options.workflowStatusGate.promise;
          return value;
        }
        if(message.type==='RESEARCH_ENTRY_STATUS'){
          const epoch=entryEpoch,entry=structuredClone(options.entryStatus||{state:'none',hold:false});
          if(options.entryGate)await options.entryGate.promise;return entryView(epoch,entry,!entryPending);
        }
        if(message.type==='RESEARCH_ENTRY_SET'){
          const epoch=++entryEpoch;entryPending=true;
          const task=entryQueue.catch(()=>{}).then(async()=>{
            const body={roundKey:message.roundKey,state:message.state,hold:message.hold};entryWrites.push(body);
            if(options.entryPostGate)await options.entryPostGate.promise;
            if(options.entryPostFailure)throw Error('synthetic acknowledgement lost');
            if(options.entryStatus?.state==='filled'&&body.state!=='filled')throw Error('synthetic409');
            options.entryStatus={...body,origin:'user',researchRunning:true,asOf:new Date(now).toISOString()};
            if(epoch===entryEpoch)entryPending=false;return entryView(epoch,structuredClone(options.entryStatus),epoch===entryEpoch);
          });entryQueue=task;return task;
        }
        if(message.type==='WORKFLOW_STATUS'){
          if(options.failedWorkflowStatus)throw Error('fixture workflow unavailable');
          return {...workflowStatus,automatic:automaticStatus};
        }
        if(message.type==='WORKFLOW_START'){
          const command=++workflowCommand;
          if(options.failedWorkflowStart)throw Error('fixture start unavailable');
          if(options.workflowStartPreflight)return options.workflowStartPreflight;
          const value={state:'running',mode:message.mode,cycleLimit:message.cycleLimit,remainingCycles:message.cycleLimit||null,reason:null,startBlocker:null,stopPending:false,recoveryPending:false,limits:message.limits,...options.workflowStartResult};
          if(options.workflowStartGate)await options.workflowStartGate.promise;
          if(command!==workflowCommand)return {...workflowStatus,automatic:automaticStatus};
          workflowStatus=value;
          if(value.state==='running')mockProvider={...mockProvider,running:true,state:'running'};
          return {...value,automatic:automaticStatus};
        }
        if(message.type==='WORKFLOW_STOP'){
          ++workflowCommand;
          if(options.failedWorkflowStop)throw Error('fixture stop unavailable');
          if(options.workflowStopReply)return options.workflowStopReply(message);
          const dependency=message.origin==='collector_dependency';
          workflowStatus={...workflowStatus,state:dependency?'paused':'stopped',reason:dependency?'source_or_safety_paused':'user_stopped',
            stopPending:false,recoveryPending:false,...options.workflowStopResult};
          if((dependency||workflowStatus.state==='stopped')&&workflowStatus.stopPending===false)mockProvider={...mockProvider,running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,state:'configured_stopped'};
          return {...workflowStatus,automatic:automaticStatus};
        }
        if(message.type==='AUTO_STATUS')return automaticStatus;
        if(message.type==='AUTO_ARM'){
          if(options.automaticArmGate)await options.automaticArmGate.promise;
          automaticStatus={state:'armed',reason:null,canArm:false,limits:options.automaticArmLimits||message.limits,progress:{spentCents:0,reservedCents:0,contracts:0,submittedOrders:0,elapsedRounds:0}};
          return automaticStatus;
        }
        if(message.type==='AUTO_DISARM'){
          if(options.failedAutomaticDisarm)throw Error('fixture disarm unavailable');
          automaticStatus={...automaticStatus,state:'disarmed',reason:'user_disarmed',canArm:true};return automaticStatus;
        }
        if(message.type==='captureFallback'){
          if(options.captureGate)await options.captureGate.promise;
          return {status:'received'};
        }
        if(message.type==='privateTicket'&&options.privateHandler)return options.privateHandler(message);
        if(message.type==='privateTicket'&&options.privateSnapshot){
          const readSnapshot=message.event==='READ'?options.privateSnapshot:null;
          const readReply=message.event==='READ'?options.readReply:null;
          const eventReply=options.privateReplies?.[message.event];
          if(message.event==='READ'&&options.readGate)await options.readGate.promise;
          if(message.event==='PAUSE'){privatePhase='PAUSED';privateOrder={kind:'PAUSED'};}
          if(message.event==='PAUSE'&&options.pauseGate)await options.pauseGate.promise;
          if(message.event==='UPDATE'&&options.updateGate)await options.updateGate.promise;
          if(message.event==='PREPARE_CANCEL'&&options.cancelGate)await options.cancelGate.promise;
          if(message.event==='PREPARE') {
            privateOrder={kind:'REVIEW_READY',review:{id:options.reviewId||'fixture-review',action:message.proposal.action,side:message.proposal.side,
              verified:true,proposalId:message.proposal.id,preparedAt:new Date(now).toISOString(),fingerprint:'fixture-fingerprint',
              quantity:message.proposal.quantity,limitCents:message.proposal.limits.recommendedCents,feesCents:2,
              timeInForce:'Good till date',expiration:'2026-11-14T23:44:00Z',binding:options.privateSnapshot.binding}};
            if(options.prepareGate)await options.prepareGate.promise;
          }
          if(message.event==='COMMIT') {
            if(options.commitGate)await options.commitGate.promise;
            privateOrder=options.commitOutcome||{kind:'SUBMITTED',reason:'order_pending'};
          }
          return readReply||eventReply||{snapshot:readSnapshot||options.privateSnapshot,status:{kind:privatePhase},order:privateOrder,...(options.executionBook?{executionBook:options.executionBook}:{})};
        }
        return {status:'requested'};
      }},
    windows:{async create(value){windowCreates.push(value);return {id:windowCreates.length};}},
    storage:{local:{
      async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k =>
        [k,k==='workflowPreferences'&&options.sharedLimits?options.sharedLimits.preferences:
          k==='panelWorkflowStartReceipt'&&receiptStore?receiptStore.value:state[k]])); },
      async set(values) {
        if(values.workflowPreferences&&options.sharedLimits)await options.sharedLimits.save(values.workflowPreferences);
        if(Object.hasOwn(values,'strengthThreshold')&&workflowStatus.state==='running'){
          if(options.workflowBindingSaveGate)await options.workflowBindingSaveGate.promise;
          if(options.failedWorkflowBindingSave)throw Error('fixture run threshold binding unavailable');
        }
        if(values.workflowPreferences?.cycleLimit===1){
          if(options.delayCyclesStorage)await options.delayCyclesStorage.promise;
          if(options.failCyclesStorage)throw Error('fixture countdown storage unavailable');
        }
        changes.push(values);
        const change = {};
        for (const [key, value] of Object.entries(values)) { change[key] = {oldValue:state[key],newValue:value}; state[key] = value; }
        if(options.delayWorkflowPreferenceNotifications&&change.workflowPreferences){
          delayedPreferenceChanges.push({workflowPreferences:change.workflowPreferences});
          delete change.workflowPreferences;
        }
        if(change.panelWorkflowStartReceipt&&receiptStore){
          receiptStore.value=values.panelWorkflowStartReceipt;
          if(!receiptStore.suppressNotifications)
            for(const listener of receiptStore.listeners)listener({panelWorkflowStartReceipt:change.panelWorkflowStartReceipt},'local');
          delete change.panelWorkflowStartReceipt;
        }
        if(Object.keys(change).length)for(const listener of listeners)listener(change,'local');
      },
      async remove(keys) { for (const key of keys) delete state[key]; },
    },session:{get:async()=>({predictHistoryStatus:options.historyStatus})},
    onChanged:{addListener(listener) { listeners.push(listener);receiptStore?.listeners.push(listener); }}},
    tabs:{
      async get(id) { if (!tabs.has(id)) throw Error('missing'); return tabs.get(id); },
      async create(value) {
        created.push(value);
        if (options.createGate) await options.createGate.promise;
        const tab = {id:created.length, ...value, status:'complete'};
        tabs.set(tab.id, tab);
        return tab;
      },
    },
  };
  const fetch = async (url, config = {}) => {
    if(url.endsWith('/research/study')){
      researchWrites.push({url,...config,body:JSON.parse(config.body)});
      if(options.failedResearchFreeze)throw Error('fixture freeze unavailable');
      return new Response(JSON.stringify(options.researchFreezeResult||{status:'frozen',research:options.researchStatus}));
    }
    if(url.endsWith('/research')){
      researchReads.push(config);if(options.offlineResearch)throw Error('fixture research unavailable');
      return new Response(JSON.stringify(options.researchStatus||{}));
    }
    if(url.endsWith('/shadow')){
      shadowReads.push(config);
      if(options.offlineShadow)throw Error('offline shadow');
      return new Response(JSON.stringify(options.shadowStatus||{}));
    }
    if (url.endsWith('/snapshot')) {
      snapshotReads.push(now);
      if (options.offlineSnapshot) throw Error('offline');
      return new Response(JSON.stringify({
      roundKey:state.observation?.roundKey,logDestination:'/original/Prediction-mark-AI/runtime/records.jsonl', logStatus:'recording',
      observerConnection:options.observerConnection,
      capabilities:options.legacyCompanion?{}:{observerStopStopsJev:true},
      }));
    }
    if (url.endsWith('/collector')) {
      const command = JSON.parse(config.body);
      if(Object.hasOwn(command,'manualUiDiagnostic')){diagnosticRequests.push(command);if(options.diagnosticGate)await options.diagnosticGate.promise;
        if(options.failedDiagnostic)throw Error('diagnostic offline');return new Response('{}');}
      commands.push(command);
      if(options.failedCollector)throw Error('fixture collector offline');
      if(!command.active&&options.collectorStopGate)await options.collectorStopGate.promise;
      return new Response(JSON.stringify({status:'received'}));
    }
    if (url.endsWith('/provider/status')) {
      providerReads.push(now);
      if(options.offlineProvider)throw Error('fixture offline');
      const value=options.readProvider?await options.readProvider():null;
      if(options.providerStatusGate)await options.providerStatusGate.promise;
      return new Response(JSON.stringify(value||mockProvider));
    }
    if (url.endsWith('/entry')) {
      if(config.method==='POST'){
        const body=JSON.parse(config.body);entryWrites.push(body);
        if(options.entryPostGate)await options.entryPostGate.promise;
        if(options.entryPostFailure)throw Error('synthetic entry acknowledgement lost');
        if(options.entryStatus?.state==='filled'&&body.state!=='filled')return new Response('{}',{status:409});
        options.entryStatus={...body,origin:'user',researchRunning:true,asOf:new Date(now).toISOString()};
        return new Response(JSON.stringify(options.entryStatus));
      }
      const response=JSON.stringify(options.entryStatus || {state:'none',hold:false});
      if(options.entryGate)await options.entryGate.promise;
      return new Response(response);
    }
    if(url.endsWith('/safety/issue')){providerRequests.push({url,body:JSON.parse(config.body)});return new Response('{}');}
    if (url.includes('/provider/')) {
      const body=JSON.parse(config.body);providerRequests.push({url,body});
      if(options.failedControls&&url.endsWith('/control'))throw Error('fixture control offline');
      if(url.endsWith('/key')) {
        if(body.remember&&options.failedRemember)throw Error('fixture protected save failed');
        mockProvider={...mockProvider,configured:true,running:false,state:'configured_stopped',
          ...(body.remember?{savedKey:{supported:true,saved:true,reason:'saved'}}:{}),...options.keySaveResult};
      }
      if(url.endsWith('/forget'))mockProvider={...mockProvider,savedKey:{supported:true,saved:false,reason:'forgotten'}};
      if(url.endsWith('/control')) {
        if(body.action==='start')assert.equal(state.enabled,true,'Jev can start only after observations start');
        mockProvider={...mockProvider,running:body.action==='start',configured:body.action!=='disconnect',state:body.action==='start'?'running':'configured_stopped',
          ...(body.action!=='start'?{analysisResumePending:false,forecastRefreshPending:false,...options.providerStopResult}:{})};
        const value=JSON.stringify(mockProvider);
        if(body.action==='stop'&&options.providerStopGate)await options.providerStopGate.promise;
        if(body.action==='start' && options.providerStartGate) await options.providerStartGate.promise;
        return new Response(value);
      }
      if(url.endsWith('/tick')) modelTicks++;
      if(url.endsWith('/settings')) mockProvider={...mockProvider,settings:{...mockProvider.settings,...body},
        persistence:options.settingsPersistence??{available:true,reason:'saved'}};
      return new Response(JSON.stringify(mockProvider));
    }
    if (url.endsWith('/export')) {
      if (options.offlineExport) throw Error('offline');
      const o = observation();
      const value = ExportData.bundle([{type:'observation', at:o.observedAt, observation:o}],
        'companion_recorded_log', '2026-11-14T23:35:00Z', {
          logDestination:'/original/Prediction-mark-AI/runtime/records.jsonl',
        });
      return new Response(JSON.stringify(value));
    }
    throw Error('unexpected URL');
  };
  class ClockDate extends Date { constructor(...args){super(...(args.length?args:[now]));} static now(){const value=options.readClock?options.readClock(now,clockReads.length):now;clockReads.push(value);return value;} }
  // Modules imported by the harness run in Node, while the panel runs in a VM with its own clock.
  const proposals = require('../extension/proposals.js');
  const context = {
    navigator:{locks:options.noWorkflowLocks?undefined:options.locks||testLocks},
    crypto:require('node:crypto').webcrypto,
    Market, PublicRecords, ExportData, Estimates, AutoPolicy:require('../extension/auto-policy.js'), OrderSizing:require('../extension/order-sizing.js'), Proposals:options.proposals?{
      ...proposals, entryDecision:(proposal, threshold, at=ClockDate.now()) => proposals.entryDecision(proposal, threshold, at),
    }:undefined,
    ResearchReview:{...require('../extension/research-review.js'),budgetComparison(...args){budgetCalculations++;return require('../extension/research-review.js').budgetComparison(...args);}},chrome, fetch, Blob, AbortSignal, Date:ClockDate,
    document:{
      visibilityState:'visible',
      getElementById(id) { return elements.get(id) || null; },
      createElement(tag) {
        if(['tr','td'].includes(tag))return {tagName:tag.toUpperCase(),textContent:'',children:[],appendChild(value){this.children.push(value);}};
        if(options.orderList&&['div','p','button'].includes(tag))return {tagName:tag.toUpperCase(),textContent:'',children:[],handlers:{},appendChild(value){this.children.push(value);},addEventListener(event,handler){this.handlers[event]=handler;},click(){return this.handlers.click?.();}};
        assert.equal(tag, 'a');
        return {click() { downloads.push({name:this.download, blob:blobs.get(this.href)}); }, remove() {}};
      },
      body:{dataset:{surface:html.match(/<body\b[^>]*data-surface="([^"]+)"/)?.[1]},appendChild() {}},
    },
    URL:{createObjectURL(blob) { const key = 'blob:offline-' + blobs.size; blobs.set(key, blob); return key; },
      revokeObjectURL(key) { blobs.delete(key); }},
    setInterval(callback) { intervals.push(callback);return 1; },
    setTimeout(callback,delay) {const id=++timeoutId;timeouts.set(id,{callback,delay});return id;},clearTimeout(id){timeouts.delete(id);},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/popup.js'), 'utf8'), context);
  await flush();
  return {html, elements, state, changes, created, commands, downloads, flush,providerRequests,panelMessages,optionsOpened,intervals,snapshotReads,shadowReads,researchReads,researchWrites,entryWrites,windowCreates,providerReads,
    diagnosticRequests,clockReads,
    budgetCalculations:()=>budgetCalculations,updateResearch(value){options.researchStatus=value;},
    modelTicks:()=>modelTicks,setNow(value){now=value;},render(){intervals[0]?.();},
    setVisibility(value){context.document.visibilityState=value;},
    updateAutomatic(value){automaticStatus={...automaticStatus,...value};},
    updateWorkflow(value){workflowStatus={...workflowStatus,...value};},
    updateProvider(value){mockProvider={...mockProvider,...value};},
    updatePrivate(value){options.privateSnapshot=value;},
    updateProviderSettings(value){mockProvider={...mockProvider,settings:{...mockProvider.settings,...value}};},
    fireTimeout(delay){for(const [id,timer]of timeouts)if(timer.delay===delay){timeouts.delete(id);timer.callback();return true;}return false;},
    focus(id){context.document.activeElement=elements.get(id);},blur(){context.document.activeElement=null;},
    edit(id,value,checkbox=false){elements.get(id)[checkbox?'checked':'value']=value;elements.get(id).handlers.input?.();},
    setStorage(value){return chrome.storage.local.set(value);},
    deliverPreferenceChanges(){
      for(const change of delayedPreferenceChanges.splice(0))for(const listener of listeners)listener(change,'local');
    },
    cancelOrder(index=0){return elements.get('openOrderList').children[index].children.find(child=>child.tagName==='BUTTON').click();},
    click(id) { return elements.get(id).click(); }};
}

// #28: the header mode buttons only select; Auto needs Start and then Confirm Start Auto.
async function startAuto(f){await f.click('workflowAuto');await f.click('workflowStart');return f.click('workflowStart');}

test('the sidebar Buy controls stay visible and disabled when a forecast goes away',async()=>{
  const fixture=withManualMinimum(qualifyingCandidate('YES'),6),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book});
  await f.click('checkTicket');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  f.updateProvider({lastForecast:null,recommendation:null});f.render();await f.flush();
  for(const side of ['yes','no']){
    const id=side+'SelectBUY',button=f.elements.get(id);
    assert.equal(button.hidden,false);
    assert.equal(button.disabled,true);
    await f.click(id);
  }
  assert.equal(f.panelMessages.some(message=>['PREPARE','COMMIT'].includes(message.event)),false);
});

test('NO waits for verified market data when a read loses its contract, and reports a real current hold',async()=>{
  const fixture=withManualMinimum(qualifyingCandidate('NO'),6),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,diagnostics:true});
  const blocker=async()=>{
    f.render();await f.flush();
    const no=f.diagnosticRequests.at(-1).manualUiDiagnostic.buy.NO;
    assert.equal(no.disabled,f.elements.get('noSelectBUY').disabled);
    return no.blocker;
  };
  f.render();await f.flush();
  assert.equal(await blocker(),null);
  book.state='blocked';book.reason='own_submission_unresolved';
  const current=book.currentRound.roundKey;
  book.currentRound.roundKey='different-market';
  assert.equal(await blocker(),'fresh_entry_evidence_required');
  book.currentRound.roundKey=current;
  book.reason='current_market_unverified';
  assert.equal(await blocker(),'current_market_unverified');
  assert.match(f.elements.get('noFillState').textContent,/verifying the current market/i);
  book.reason='own_submission_unresolved';book.currentRound.ownOrders.submissionPendingQuantity=1;
  assert.equal(await blocker(),'own_submission_unresolved');
  assertPassivePanel(f);
});

test('B1 Manual UI diagnostic reports the actual initial BUY buttons without action or private values',async()=>{
  for(const side of ['YES','NO']){
    const fixture=withManualMinimum(qualifyingCandidate(side),6),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
    book.privateCanary='DO_NOT_REPORT_BOOK';snapshot.privateCanary='DO_NOT_REPORT_NATIVE';
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,diagnostics:true});
    for(let i=0;i<3;i++){f.render();await f.flush();}
    const report=f.diagnosticRequests.at(-1)?.manualUiDiagnostic;
    assert.ok(report,'actual renderer must publish a diagnostic');
    assert.equal(report.capturedAt,fixture.now);assert.equal(report.surface,'panel');
    for(const leg of ['YES','NO']){
      const button=f.elements.get(leg.toLowerCase()+'SelectBUY');
      assert.equal(report.buy[leg].disabled,button.disabled);assert.equal(report.buy[leg].hidden,button.hidden);
      assert.equal(report.buy[leg].disabled,report.buy[leg].blocker!==null);
    }
    assert.equal(report.buy[side].blocker,null);
    const {verification,...structural}=report.context;
    assert.deepEqual(structural,{bookPresent:true,bookTagged:true,bookReady:true,activeRun:true,nativeBindingPresent:true});
    assert.doesNotMatch(JSON.stringify(report),/DO_NOT_REPORT|sourceUrl|roundKey|contractFingerprint|quantity|price|pool|broker/i);
    assertPassivePanel(f);
    book.state='blocked';book.reason='own_submission_unresolved';f.render();await f.flush();
    assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy[side].blocker,'own_submission_unresolved');
    book.reason='current_entry_already_attempted';f.render();await f.flush();
    assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy[side].blocker,'current_entry_already_attempted');
    assert.match(f.elements.get(side.toLowerCase()+'FillState').textContent,/entry was observed in this market/);
    book.reason='PRIVATE_ARBITRARY_REASON';f.render();await f.flush();
    assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy[side].blocker,'unrecognized_blocker');
    book.state='ready';book.reason=null;f.render();await f.flush();
    assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy[side].blocker,null);
    await f.click('workflowStop');f.render();await f.flush();
    assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy[side].blocker,'user_stopped');
    assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('B1 Manual UI diagnostic is coalesced, document scoped and independent of Stop or failed transport',async()=>{
  const fixture=qualifyingCandidate('YES'),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot),gate=deferred();
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,diagnostics:true};
  const f=await harness({...options,diagnosticGate:gate}),second=await harness(options);
  f.render();await f.flush();second.render();await second.flush();
  assert.equal(f.diagnosticRequests.length,1);assert.equal(second.diagnosticRequests.length,1);
  assert.notEqual(f.diagnosticRequests[0].manualUiDiagnostic.view,second.diagnosticRequests[0].manualUiDiagnostic.view);
  for(let i=0;i<3;i++){f.render();await f.flush();}assert.equal(f.diagnosticRequests.length,1);
  await f.click('workflowStop');assert.match(f.elements.get('workflowStatus').textContent,/stopped/i);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true,'Stop completes while diagnostic response is held');
  gate.resolve();await f.flush();f.render();await f.flush();
  assert.equal(f.diagnosticRequests.length,2);assert.ok(f.diagnosticRequests[1].manualUiDiagnostic.sequence>f.diagnosticRequests[0].manualUiDiagnostic.sequence);
  assert.equal(f.diagnosticRequests[1].manualUiDiagnostic.buy.YES.blocker,'user_stopped');
  const count=f.diagnosticRequests.length;f.setVisibility('hidden');f.render();await f.flush();assert.equal(f.diagnosticRequests.length,count);
  const settings=await harness({...options,panel:false,settings:true});settings.render();await settings.flush();assert.equal(settings.diagnosticRequests.length,0);
  const failed=await harness({...options,failedDiagnostic:true});failed.render();await failed.flush();await failed.click('workflowStop');
  assert.match(failed.elements.get('workflowStatus').textContent,/stopped/i);assert.equal(failed.elements.get('yesSelectBUY').disabled,true);
  for(const view of [f,second,settings,failed])assert.equal(view.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
});

test('B1 Manual UI diagnostic preserves control clock samples, polling and button decisions',async()=>{
  const fixture=qualifyingCandidate('YES'),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,
    readClock:(now,index)=>index%13===0?now-1:now};
  const disabled=await harness(options),enabled=await harness({...options,diagnostics:true});
  for(let i=0;i<3;i++)for(const f of [disabled,enabled]){f.render();await f.flush();}
  assert.ok(enabled.diagnosticRequests.length);
  assert.deepEqual(enabled.clockReads,disabled.clockReads,'diagnostic must not sample the control clock');
  assert.deepEqual(structuredClone(enabled.panelMessages),structuredClone(disabled.panelMessages));assert.deepEqual(structuredClone(enabled.providerRequests),structuredClone(disabled.providerRequests));
  assert.deepEqual(enabled.commands,disabled.commands);assert.deepEqual(structuredClone(enabled.changes),structuredClone(disabled.changes));
  for(const side of ['yes','no'])assert.equal(enabled.elements.get(side+'SelectBUY').disabled,disabled.elements.get(side+'SelectBUY').disabled);
  for(const f of [disabled,enabled]){await f.click('workflowStop');f.render();await f.flush();}
  assert.deepEqual(enabled.clockReads,disabled.clockReads);assert.deepEqual(structuredClone(enabled.panelMessages),structuredClone(disabled.panelMessages));
});

test('B2 context verification distinguishes cached binding and age failures without changing BUY gates',async()=>{
  const fresh={nativeFresh:true,bookFresh:true,bookSchema:true,bookRoundComplete:true,nativeMatchesPublic:true,bookMatchesNative:true};
  const cases=[
    ['ordinary YES','YES',()=>{}, {},null],['ordinary NO','NO',()=>{}, {},null],
    ['native 4999ms','YES',(s,b,f)=>{s.observedAt=new Date(f.now-4999).toISOString();},{},null],
    ['native 5000ms','YES',(s,b,f)=>{s.observedAt=new Date(f.now-5000).toISOString();},{nativeFresh:false},'own_ledger_unavailable'],
    ['native future','YES',(s,b,f)=>{s.observedAt=new Date(f.now+1).toISOString();},{nativeFresh:false},'own_ledger_unavailable'],
    ['native malformed','YES',s=>{s.observedAt='unverified';},{nativeFresh:false},'own_ledger_unavailable'],
    ['book 4999ms','YES',(s,b,f)=>{b.validatedAt=f.now-4999;},{},null],
    ['book 5000ms','YES',(s,b,f)=>{b.validatedAt=f.now-5000;},{bookFresh:false},'own_ledger_unavailable'],
    ['book future','YES',(s,b,f)=>{b.validatedAt=f.now+1;},{bookFresh:false},'own_ledger_unavailable'],
    ['book malformed','YES',(s,b)=>{b.validatedAt='unverified';},{bookFresh:false},'own_ledger_unavailable'],
    ['empty native binding','YES',s=>{s.binding={};},{nativeMatchesPublic:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['array native binding','YES',s=>{s.binding=[];},{nativeMatchesPublic:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['both identities absent','YES',(s,b)=>{s.binding={};b.currentRound={};},{bookRoundComplete:false,nativeMatchesPublic:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['blank native source','YES',s=>{s.binding.sourceUrl=' ';},{nativeMatchesPublic:false},'own_ledger_unavailable'],
    ['null round','YES',(s,b)=>{b.currentRound=null;},{bookRoundComplete:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['array round','YES',(s,b)=>{b.currentRound=[];},{bookRoundComplete:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['partial round','YES',(s,b)=>{b.currentRound={roundKey:s.binding.roundKey};},{bookRoundComplete:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['blank round','YES',(s,b)=>{b.currentRound.roundKey=' ';},{bookRoundComplete:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['schema mismatch','YES',(s,b)=>{b.schema='unrecognized';},{bookSchema:false},'own_ledger_unavailable'],
    ['authority mismatch','YES',(s,b)=>{b.authority='unrecognized';},{bookSchema:false},'own_ledger_unavailable'],
    ['native source mismatch','YES',s=>{s.binding.sourceUrl='https://robinhood.com/events/synthetic-other';},{nativeMatchesPublic:false},'own_ledger_unavailable'],
    ['native collector mismatch','YES',s=>{s.binding.collectorCommandId=2;},{nativeMatchesPublic:false},'own_ledger_unavailable'],
    ['native round mismatch','YES',s=>{s.binding.roundKey='synthetic-other';},{nativeMatchesPublic:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['native fingerprint mismatch','YES',s=>{s.binding.contractFingerprint='synthetic-other';},{nativeMatchesPublic:false,bookMatchesNative:false},'own_ledger_unavailable'],
    ['book fingerprint mismatch','YES',(s,b)=>{b.currentRound.contractFingerprint='synthetic-other';},{bookMatchesNative:false},'own_ledger_unavailable'],
  ];
  for(const [name,side,change,flags,blocker]of cases){
    const fixture=withManualMinimum(qualifyingCandidate(side),6),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);change(snapshot,book,fixture);
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,diagnostics:true});
    for(let i=0;i<3;i++){f.render();await f.flush();}
    const report=f.diagnosticRequests.at(-1)?.manualUiDiagnostic;assert.equal(report?.version,2,name);
    assert.deepEqual(report.context.verification,{...fresh,...flags},name);assert.equal(report.buy[side].blocker,blocker,name);
    assert.equal(f.elements.get(side.toLowerCase()+'SelectBUY').disabled,blocker!==null,name);assertPassivePanel(f);
  }
});

test('Manual ratings-only diagnostics compare fresh public and native identity without authorizing a buy',async()=>{
  const fixture=candidateFixture('YES'),o=PublicRecords.sanitizeObservation(fixture.state.observation);
  const deadline=new Date(Date.parse(o.window.start)+3*900000).toISOString();
  const workflowStatus={mode:'manual',state:'running',purpose:'ratings_only',cycleLimit:3,remainingCycles:3,deadline,
    ratingsBinding:{ratingsIncidentId:'prior',observerGeneration:'fixture'},stopPending:false,recoveryPending:false,
    entryRecoveryPending:true,entryDiagnosticReason:'promotion_scope_history',entryHoldReason:'checking_order_proof'};
  const providerStatus={...fixture.providerStatus,purpose:'ratings_only',analysisSession:{phase:'active',limit:3,deadline},
    safety:{state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'prior',observerGeneration:'fixture',
      ratingsOnlyMarket:{roundKey:o.roundKey,start:o.window.start,end:o.window.end,boundary:false}}};
  const old=new Date(fixture.now-5000).toISOString();
  const historyReason=/could not match the earlier order to the market recorded when buying was paused/;
  for(const [name,mutate,expected,blocker='own_submission_unresolved',message=historyReason] of [
    ['matched public observation',()=>{},true],
    ['refusal without details',opts=>{opts.workflowStatus.entryDiagnosticReason='prior_order_proof_refused';},true,
      'own_submission_unresolved',/could not confirm that the earlier order belongs to a different market/],
    ['user Stop overrides retained refusal',opts=>{Object.assign(opts.workflowStatus,{state:'stopped',reason:'user_stopped'});},true,
      'user_stopped',/run stopped/i],
    ['expired forecast with current observation',opts=>{opts.providerStatus.lastForecast.expiresAt=old;},true],
    ['without a forecast',opts=>{opts.providerStatus.lastForecast=null;},true],
    ['other native round',opts=>{opts.privateSnapshot.binding.roundKey='different';},false],
    ['other native source',opts=>{opts.privateSnapshot.binding.sourceUrl='https://robinhood.com/events/other';},false],
    ['other native fingerprint',opts=>{opts.privateSnapshot.binding.contractFingerprint='different';},false],
    ['other tab',opts=>{opts.privateSnapshot.binding.tabId=2;},false],
    ['missing document',opts=>{opts.privateSnapshot.binding.documentId='';},false],
    ['old collector',opts=>{opts.privateSnapshot.binding.collectorCommandId=2;},false],
    ['unbound public observation',opts=>{opts.state.observationBinding={};},false],
    ['expired public source',opts=>{opts.state.observation.sourceHealth.lastSourceUpdateAt=old;},false],
    ['stale captured observation',opts=>{opts.state.observation.observedAt=old;},false],
  ]){
    const snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
    const options=structuredClone({...fixture,panel:true,proposals:true,diagnostics:true,workflowStatus,providerStatus,privateSnapshot:snapshot,executionBook:book});
    mutate(options);const view=await harness(options);view.render();await view.flush();view.render();await view.flush();
    const d=view.diagnosticRequests.at(-1).manualUiDiagnostic;
    assert.equal(d.context.verification.nativeMatchesPublic,expected,name);
    for(const side of ['YES','NO']){
      const prefix=side.toLowerCase();
      assert.equal(view.elements.get(prefix+'SelectBUY').disabled,true,name);
      assert.equal(d.buy[side].blocker,blocker,name);
      for(const field of ['FillState','ActionReason'])assert.match(view.elements.get(prefix+field).textContent,message,name+' '+field);
    }
    if(name==='matched public observation')assert.match(view.elements.get('yesFillState').textContent,/[+]1[.]00% of possible payouts.*current ask 45¢/);
    assertPassivePanel(view);
  }
});

for(const side of ['YES','NO'])test('the '+side+' card waits for a matching native target and recovers on a passive read',async()=>{
  const fixture=withManualMinimum(qualifyingCandidate(side),6),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,diagnostics:true};
  const f=await harness(options),prefix=side.toLowerCase();
  const button=f.elements.get(prefix+'SelectBUY');
  for(const reason of ['ticket_target_pending','ticket_contract_identity','ambiguous_ticket']){
    snapshot.ticket={verified:false,reason};
    await f.click('checkTicket');f.render();await f.flush();
    assert.equal(button.disabled,true,reason);
    const report=f.diagnosticRequests.at(-1).manualUiDiagnostic;
    assert.equal(report.buy[side].blocker,reason);
    if(reason==='ticket_target_pending')assert.match(f.elements.get(prefix+'FillState').textContent,/still displays .*TBD/);
  }
  snapshot.ticket={verified:true,stage:'ENTRY'};
  await f.click('checkTicket');f.render();await f.flush();
  assert.equal(button.disabled,false,'a verified YES ticket can also select NO');
  assertPassivePanel(f);
});

test('B2 context ticket facts are finite and fresh matching READ recovery remains passive',async()=>{
  const fixture=withManualMinimum(qualifyingCandidate('YES'),6),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,diagnostics:true};
  const f=await harness(options);
  const reasons=['ticket_not_open','current_market_not_verified','contracts_or_limit_price_label','ticket_contract_identity','ambiguous_ticket','selected_side_or_action','limit_price_unit','buy_in_contracts','time_in_force'];
  for(const [ticket,expected]of [[{verified:true},{state:'verified',reason:'none'}],...[...reasons,'PRIVATE_CANARY'].map(reason=>[{verified:false,reason},{state:'unverified',reason:reason==='PRIVATE_CANARY'?'unknown':reason}]),
    [undefined,{state:'unknown',reason:'unknown'}],[{verified:'true',reason:'PRIVATE_CANARY'},{state:'unknown',reason:'unknown'}]]){
    snapshot.ticket=ticket;for(let i=0;i<2;i++){f.render();await f.flush();}
    const report=f.diagnosticRequests.at(-1).manualUiDiagnostic;assert.deepEqual(report.ticket,expected);assert.doesNotMatch(JSON.stringify(report),/PRIVATE_CANARY/);
    assert.equal(f.elements.get('yesSelectBUY').disabled,['current_market_not_verified','ticket_contract_identity','ambiguous_ticket'].includes(ticket?.reason),'a conflicting ticket must block the initial buy');
  }
  options.readReply={snapshot:{...snapshot,binding:{}},executionBook:book,status:{kind:'PAUSED'},order:{kind:'PAUSED'}};
  for(let i=0;i<2;i++){f.render();await f.flush();}assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy.YES.blocker,'own_ledger_unavailable');
  options.readReply={snapshot,executionBook:book,status:{kind:'PAUSED'},order:{kind:'PAUSED'}};
  for(let i=0;i<2;i++){f.render();await f.flush();}assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy.YES.blocker,null);assertPassivePanel(f);
});

test('B2 context actual sender shape remains below the unchanged collector body bound at maximum field sizes',async t=>{
  const fixture=qualifyingCandidate('YES'),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,diagnostics:true});
  for(let i=0;i<2;i++){f.render();await f.flush();}
  const wrapper=structuredClone(f.diagnosticRequests.at(-1)),report=wrapper.manualUiDiagnostic;
  assert.deepEqual(Object.keys(wrapper),['manualUiDiagnostic']);assert.equal(report.version,2);
  report.sequence=Number.MAX_SAFE_INTEGER;report.capturedAt=Number.MAX_SAFE_INTEGER;report.surface='legacy-popup';report.privateStatus='unknown';
  for(const side of ['YES','NO'])report.buy[side]={hidden:false,disabled:true,blocker:'forecast_unavailable_or_changed'};
  for(const key of Object.keys(report.context))if(key!=='verification')report.context[key]=false;
  for(const key of Object.keys(report.context.verification))report.context.verification[key]=false;
  report.ticket={state:'unverified',reason:'contracts_or_limit_price_label'};
  report.lastBuy={side:'YES',stage:'prepare',reason:'forecast_unavailable_or_changed'};
  assert.deepEqual(PublicRecords.sanitizeManualUiDiagnostic(report),report);
  const bodyBytes=Buffer.byteLength(JSON.stringify(wrapper));assert.ok(bodyBytes<=1024);t.diagnostic(JSON.stringify({bodyBytes,bodyLimit:1024}));assertPassivePanel(f);
});

for(const side of ['YES','NO'])test(`B2 opened compact URL refreshes a qualifying ${side} candidate like the sidebar`,async()=>{
  const fixture=withManualMinimum(qualifyingCandidate(side),6),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const options={...fixture,proposals:true,privateSnapshot:snapshot,executionBook:book};
  const sidebar=await harness({...options,panel:true});
  await sidebar.click('openCompact');
  const opened=sidebar.windowCreates[0];
  assert.equal(opened.type,'popup');assert.equal(opened.width,430);assert.equal(opened.height,700);
  const compact=await harness({...options,pageUrl:opened.url}),id=side.toLowerCase()+'SelectBUY';
  assert.equal(compact.elements.get(id).disabled,true,'opening alone has no verified private snapshot');
  for(const view of [sidebar,compact]){view.render();await view.flush();view.render();await view.flush();}
  assert.equal(sidebar.elements.get(id).disabled,false,'existing sidebar positive control');
  assert.equal(compact.elements.get(id).disabled,false,'opened document must refresh and enable the qualifying button');
  assert.ok(compact.snapshotReads.length>=2);assert.ok(compact.providerReads.length>=2);
  assert.ok(compact.panelMessages.some(m=>m.event==='READ'));
  for(const view of [sidebar,compact])assertPassivePanel(view);
});

async function compactMirror(side='YES'){
  const fixture=qualifyingCandidate(side),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  fixture.state.workflowPreferences={mode:'manual',cycleLimit:5,countdownCycles:5,limits:{minRating:6}};
  snapshot.position={state:'unknown'};snapshot.orders={state:'unknown'};
  const provider={...fixture.providerStatus,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,
    settings:{intervalSeconds:30,screenshotEnabled:false},safety:{ready:true,state:'healthy'},
    analysisSession:{phase:'active',anchorStart:'2026-11-14T23:30:00.000Z',deadline:'2026-11-15T00:45:00.000Z',limit:5}};
  const controls=[],attempts=[],reads=[],views=[];let pauseReady=true,nativeEpoch=0,review=null;
  const {create,defaults}=require('../extension/workflow-session.js');
  const workflow=create({now:()=>fixture.now,ensureObservations:async()=>{},readProvider:async()=>structuredClone(provider),
    configureProvider:async settings=>{provider.settings=settings;},
    controlProvider:async command=>{controls.push(command);Object.assign(provider,{running:command.action==='start',state:command.action==='start'?'running':'configured_stopped'});return structuredClone(provider);},
    pauseActions:async()=>{nativeEpoch++;review=null;return pauseReady;},
    automatic:{status:()=>({state:'disarmed',recoveryPending:false}),disarm:()=>{}}});
  assert.equal((await workflow.start({mode:'manual',cycleLimit:5,limits:{...defaults}})).state,'running');
  const initialControls=controls.length;
  async function open(pageUrl='chrome-extension://fixture/sidepanel.html'){
    const viewId=views.length;
    const options={...fixture,proposals:true,executionBook:book,workflowSession:workflow,readProvider:async()=>structuredClone(provider),pageUrl};
    options.privateHandler=async message=>{
      attempts.push({view:viewId,event:message.event,workflow:workflow.status().state});
      if(message.event==='READ'){
        const value={snapshot:structuredClone(snapshot),executionBook:structuredClone(book),order:{kind:'IDLE'},status:{kind:'PAUSED'}};
        const read={pending:true};reads.push(read);
        try{if(options.readGate)await options.readGate.promise;return value;}finally{read.pending=false;}
      }
      if(message.event==='PAUSE'){nativeEpoch++;review=null;return {order:{kind:'PAUSED'},status:{kind:'PAUSED'}};}
      if(workflow.status().state!=='running'||workflow.status().stopPending||book.state!=='ready')return {order:{kind:'PAUSED',reason:'shared_authority_rejected'},status:{kind:'PAUSED'}};
      if(message.event==='PREPARE'){
        review={id:'mirror-review',action:'BUY',side:message.proposal.side,quantity:message.proposal.quantity,
          verified:true,proposalId:message.proposal.id,preparedAt:new Date(fixture.now).toISOString(),fingerprint:'mirror-fingerprint',
          limitCents:message.proposal.limits.recommendedCents,feesCents:2,timeInForce:'Good till date',expiration:'2026-11-14T23:44:00Z',binding:snapshot.binding};
        options.reviewEpoch=nativeEpoch;return {order:{kind:'REVIEW_READY',review},snapshot:structuredClone(snapshot),executionBook:structuredClone(book)};
      }
      if(message.event==='COMMIT'&&review&&message.reviewId===review.id&&options.reviewEpoch===nativeEpoch){
        review=null;return {order:{kind:'PENDING',reason:'order_pending'},snapshot:structuredClone(snapshot),executionBook:structuredClone(book)};
      }
      return {order:{kind:'PAUSED',reason:'shared_authority_rejected'},status:{kind:'PAUSED'}};
    };
    const view=await harness(options);view.options=options;views.push(view);return view;
  }
  const sidebar=await open();await sidebar.click('openCompact');const compact=await open(sidebar.windowCreates[0].url);
  const tick=async(...targets)=>{for(const view of targets)view.render();for(const view of targets)await view.flush();for(const view of targets)view.render();for(const view of targets)await view.flush();};
  return {fixture,snapshot,book,provider,workflow,controls,initialControls,attempts,reads,views,sidebar,compact,open,tick,setPauseReady(value){pauseReady=value;}};
}

const displayedPrices=(view,side)=>['Minimum','Recommended','Maximum'].map(field=>view.elements.get(side+field).textContent);

for(const panel of [true,false])test('Manual recovery follows worker status without a Recheck button, Buy or new Start '+panel,async()=>{
  const fixture=qualifyingCandidate('YES'),snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot);
  const current=fixture.state.observation,deadline=new Date(Date.parse(current.window.start)+3*900000).toISOString();
  const ratingsBinding={ratingsIncidentId:'prior',observerGeneration:'fixture'};
  fixture.state.companionStartup={state:'ready_preserved',code:'COMPANION_READY',checkedAt:new Date(fixture.now).toISOString(),
    instanceId:'unpublished'};
  const workflowStatus={mode:'manual',state:'running',purpose:'ratings_only',ratingsBinding,cycleLimit:3,remainingCycles:3,
    deadline,stopPending:false,recoveryPending:false,manualEntryCheckId:'test-once'};
  const providerStatus={...fixture.providerStatus,purpose:'ratings_only',analysisSession:{phase:'active',limit:3,deadline},
    safety:{state:'paused',ready:false,ratingsOnlyReady:true,ratingsOnlyMarket:{roundKey:current.roundKey,...current.window,boundary:false},
      incidentId:'prior',observerGeneration:'fixture'}};
  snapshot.ticket={verified:false,reason:'current_market_not_verified',identityReason:'split_units'};
  snapshot.binding={};
  const f=await harness({...fixture,panel,proposals:true,providerStatus,workflowStatus,executionBook:book,privateSnapshot:snapshot,
    automaticStatus:{state:'disarmed',recoveryPending:false},diagnostics:true});
  for(let i=0;i<3;i++){f.render();await f.flush();}
  if(!panel){await f.click('checkTicket');await f.flush();f.render();await f.flush();}
  assert.equal(f.elements.has('workflowRecheckBuy'),false);
  assert.match(f.elements.get('workflowHelp').textContent,/Contracts.*automatically/);
  const report=f.diagnosticRequests.at(-1).manualUiDiagnostic;
  assert.equal(report.context.nativeBindingPresent,false);
  assert.equal(report.ticket.identityReason,'split_units');
  assert.deepEqual({...report.startup},{state:'ready_preserved',code:'COMPANION_READY',checkedAt:fixture.now});
  assert.ok(Buffer.byteLength(JSON.stringify({manualUiDiagnostic:report}))<=1024);
  assert.match(f.elements.get('yesActionReason').textContent,/Contracts/);
  assert.equal(JSON.stringify(report).includes('test-once'),false);
  assert.throws(()=>PublicRecords.sanitizeManualUiDiagnostic({...report,ticket:{...report.ticket,identityReason:'unexpected private text'}}));
  f.updateWorkflow({manualEntryCheckId:undefined,entryRecoveryPending:true});
  f.render();await f.flush();f.render();await f.flush();
  assert.match(f.elements.get('workflowHelp').textContent,/automatically/);
  f.updateWorkflow({purpose:undefined,entryRecoveryPending:false,state:'paused',recoveryPending:true});
  f.render();await f.flush();f.render();await f.flush();
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_RECHECK_BUY'),false);
  for(const side of ['yes','no'])assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
  assert.equal(f.panelMessages.some(m=>['WORKFLOW_START','WORKFLOW_STOP','AUTO_ARM'].includes(m.type)
    ||['PREPARE','COMMIT','ARM'].includes(m.event)),false);
});

test('Manual EV cards show direct inactive prices on both sides without authorizing Buy',async()=>{
  const fixture=candidateFixture('NO',{bid:61,ask:63}),o=bindCandidateBook(fixture);
  for(const pair of o.pairs)Object.assign(pair.quoteEvidence,{quoteState:'inactive',eventState:'ARSENAL_EVENT_STATE_ACTIVE',
    contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'});
  const current=PublicRecords.sanitizeObservation(o),deadline=new Date(Date.parse(current.window.start)+5*900000).toISOString();
  const ratingsBinding={ratingsIncidentId:'prior',observerGeneration:'fixture'};
  const workflowStatus={mode:'manual',state:'running',purpose:'ratings_only',ratingsBinding,cycleLimit:5,remainingCycles:5,
    deadline,stopPending:false,recoveryPending:false};
  const providerStatus={...fixture.providerStatus,purpose:'ratings_only',analysisSession:{phase:'active',limit:5,deadline},
    safety:{state:'paused',ready:false,ratingsOnlyReady:true,ratingsOnlyMarket:{roundKey:current.roundKey,...current.window,boundary:false},
      incidentId:'prior',observerGeneration:'fixture'}};
  for(const panel of [true,false]){
    const f=await harness({...fixture,panel,proposals:true,providerStatus,workflowStatus,executionBook:tradeHistoryBook(fixture.now,60,40),
      automaticStatus:{state:'disarmed',recoveryPending:false}});
    for(let i=0;i<3;i++){f.render();await f.flush();}
    assert.equal(f.elements.get('noActionStrength').textContent,'5');
    assert.match(f.elements.get('noActionName').textContent,/Advisory EV .*inactive quote/);
    assert.deepEqual(displayedPrices(f,'no'),['37¢','39¢','45¢']);
    assert.deepEqual(displayedPrices(f,'yes'),['3¢','4¢','5¢']);
    assert.equal(f.elements.get('noEntryValue').textContent,'Expected wins per 100 · 50 · Net edge +7.00% of possible payouts');
    assert.equal(f.elements.get('yesEntryValue').textContent,'Expected wins per 100 · 10 · Net edge -57.00% of possible payouts');
    assert.match(f.elements.get('yesFillState').textContent,/below the current ask/);
    for(const side of ['yes','no']){
      assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
      await f.click(side+'SelectBUY');
    }
    assertPassivePanel(f);
    f.setNow(fixture.now+5000);f.render();await f.flush();
    for(const side of ['yes','no']){
      assert.deepEqual(displayedPrices(f,side),['—','—','—']);
      assert.equal(f.elements.get(side+'EntryValue').textContent,'');
      assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
      assert.match(f.elements.get(side+'FillState').textContent,/fresh|stale/i);
    }
  }
});

for(const panel of [true,false])for(const side of ['YES','NO'])
test('Verified inactive split Manual Buy '+side+' in '+(panel?'sidepanel':'popup'),async()=>{
  const policy=require('../extension/auto-policy.js'),prefix=side.toLowerCase(),opposite=side==='YES'?'no':'yes';
  for(const evidence of ['witnessed','active','absent','unverified','stale','invalid ticket']){
    const fixture=candidateFixture(side,side==='YES'?{bid:4,ask:6}:{bid:94,ask:96}),o=fixture.state.observation;
    const at=o.observedAt;
    o.terms=Market.parseAbout('Will BTC be at or above the $63,713.28 target price at the end of the 15-minute window (6:30 PM - 6:45 PM EST)? '
      +"The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "
      +"Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:45 PM EST on Saturday, November 14, 2026.",o.title,o.window);
    const market=bindCandidateBook(fixture);
    for(const pair of market.pairs)Object.assign(pair.quoteEvidence,{symbol:'BTC15M-26NOV141845-45',quoteState:evidence==='active'?'active':'inactive',
      eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',bidVenueTimestamp:at,askVenueTimestamp:at});
    // Witness only YES. The NO purchase has to verify the complementary leg.
    const yes=market.pairs[0],proof=yes.quoteEvidence;
    if(!['active','absent'].includes(evidence))proof.nativeTicketQuote={side:'YES',
      bid:yes.bid,ask:evidence==='unverified'?yes.ask+.1:yes.ask,roundKey:proof.roundKey,instrumentId:proof.instrumentId,
      observedAt:evidence==='stale'?new Date(fixture.now-5000).toISOString():at};
    const current=fixture.state.observation=PublicRecords.sanitizeObservation(market);
    Object.assign(fixture.providerStatus.lastForecast,{inputObservation:{...current,spotContext:fixture.state.spot},
      contractFingerprint:PublicRecords.contractFingerprint(current),inputFingerprint:PublicRecords.marketFingerprint(current,fixture.state.spot)});
    const nativeProof=policy.initialBuyQuoteProof(current,side,fixture.now);
    assert.equal(!!nativeProof,['witnessed','invalid ticket'].includes(evidence),evidence);
    if(nativeProof)assert.equal(nativeProof.rows.length,side==='YES'?1:2);
    const snapshot=privateFixture(fixture);snapshot.binding.side='YES';
    if(evidence==='invalid ticket')snapshot.ticket={verified:false,reason:'ticket_contract_identity'};
    const book=ownedBookFixture(fixture,snapshot);book.activeRun.mode='manual';
    const prepareReply={snapshot,executionBook:book,status:{kind:'PAUSED'},order:{kind:'PAUSED',reason:'fixture_review_not_opened'}};
    const f=await harness({...fixture,panel,proposals:true,privateSnapshot:snapshot,executionBook:book,privateReplies:{PREPARE:prepareReply}});
    await f.click('checkTicket');
    const eligible=evidence==='active'||evidence==='witnessed';
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,!eligible,evidence+' '+f.elements.get(prefix+'FillState').textContent);
    assert.equal(f.elements.get(opposite+'SelectBUY').disabled,true,evidence);
    assert.equal(f.elements.get(prefix+'Recommended').textContent,'6¢',evidence);
    assertPassivePanel(f);
    await f.click(prefix+'SelectBUY');
    f.render();await f.flush();
    const prepares=f.panelMessages.filter(m=>m.event==='PREPARE');
    assert.equal(prepares.length,eligible?1:0,evidence);
    if(eligible){
      assert.equal(prepares[0].proposal.side,side);
      assert.equal(prepares[0].proposal.limits.recommendedCents,6);
      assert.equal(!!prepares[0].proposal.initialBuyQuoteProof,evidence==='witnessed');
    }
    assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'||m.type==='AUTO_ARM'),false);
  }
});

for(const side of ['YES','NO'])test('Manual EV 9 stays passive on recovery and reopening both views '+side,async()=>{
  const fixture=candidateFixture(side,side==='YES'?{bid:14,ask:16}:{bid:84,ask:86});
  const prefix=side.toLowerCase(),snapshot=privateFixture(fixture);
  snapshot.binding.side=side;
  fixture.state.liveSyncEnabled=true;
  for(const panel of [true,false,true,false]){
    const f=await harness({...fixture,panel,proposals:true,privateSnapshot:snapshot,
      executionBook:ownedBookFixture(fixture,snapshot),workflowStatus:{mode:'manual',state:'paused',recoveryPending:true}});
    await f.click('checkTicket');
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,true);
    await f.click(prefix+'SelectBUY');
    f.updateWorkflow({state:'running',recoveryPending:false});
    for(let i=0;i<3;i++){f.render();await f.flush();}
    assert.equal(f.elements.get(prefix+'ActionStrength').textContent,'9');
    assert.equal(f.elements.get(prefix+'Candidate').textContent,'Recommended');
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
    assertPassivePanel(f);
  }
});

test('Manual EV 9 shows current prices and requires a verified ticket on each side',async()=>{
  for(const side of ['YES','NO']){
    const fixture=candidateFixture(side,side==='YES'?{bid:14,ask:16}:{bid:84,ask:86});
    const snapshot=privateFixture(fixture),book=ownedBookFixture(fixture,snapshot),prefix=side.toLowerCase();
    snapshot.binding.side=side;
    const f=await harness({...fixture,proposals:true,panel:true,privateSnapshot:snapshot,executionBook:book});
    for(let i=0;i<3;i++){f.render();await f.flush();}
    assert.equal(f.elements.get(prefix+'ActionStrength').textContent,'9');
    assert.deepEqual(displayedPrices(f,prefix),['14¢','16¢','45¢']);
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
    snapshot.ticket={verified:false,reason:'ticket_contract_identity'};
    for(let i=0;i<3;i++){f.render();await f.flush();}
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,true);
    snapshot.ticket={verified:true,stage:'ENTRY'};
    f.setNow(fixture.now+5000);f.render();await f.flush();
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,true);
    assert.deepEqual(displayedPrices(f,prefix),['—','—','—']);
    assertPassivePanel(f);
  }
});

for(const mode of ['manual','auto'])test(`${mode} ratings show both fresh public entry values with buying locked in the sidebar and compact view`,async()=>{
  const fixture=qualifyingCandidate('YES'),ratingsBinding={ratingsIncidentId:'old-submit',observerGeneration:'fixture'};
  const current=PublicRecords.sanitizeObservation(fixture.state.observation);
  const deadline=new Date(Date.parse(current.window.start)+5*900000).toISOString();
  const workflowStatus={mode,state:'running',purpose:'ratings_only',ratingsBinding,cycleLimit:5,remainingCycles:5,
    deadline,stopPending:false,recoveryPending:false};
  const ratingsOnlyMarket={roundKey:current.roundKey,start:current.window.start,end:current.window.end,boundary:false};
  const providerStatus={...fixture.providerStatus,purpose:'ratings_only',analysisSession:{phase:'active',limit:5,deadline},
    safety:{state:'paused',ready:false,ratingsOnlyReady:true,ratingsOnlyMarket,incidentId:ratingsBinding.ratingsIncidentId,observerGeneration:'fixture'}};
  const options={...fixture,proposals:true,providerStatus,workflowStatus,automaticStatus:{state:'disarmed',recoveryPending:false}};
  const sidebar=await harness({...options,panel:true});await sidebar.click('openCompact');
  const floating=await harness({...options,pageUrl:sidebar.windowCreates[0].url});
  for(const f of [sidebar,floating]){
    f.render();await f.flush();f.render();await f.flush();
    assert.equal(f.elements.get('yesActionStrength').textContent,'6');
    assert.equal(f.elements.get('noActionStrength').textContent,'1');
    assert.equal(f.elements.get('workflowRemaining').textContent,'5 cycles left');
    if(mode==='auto'){
      assert.equal(f.elements.get('workflowStatus').textContent,'Auto running · ratings only');
      assert.match(f.elements.get('workflowHelp').textContent,/Auto orders are disarmed/);
      assert.match(f.elements.get('automaticStatus').textContent,/DISARMED/);
    }
    assert.match(f.elements.get('yesFillState').textContent,/\+12\.00% of possible payouts/);
    assert.match(f.elements.get('noFillState').textContent,/-36\.00% of possible payouts/);
    for(const side of ['yes','no']){
      assert.match(f.elements.get(side+'FillState').textContent,/Buying is locked/);
      assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
      await f.click(side+'SelectBUY');
    }
    assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'||['ARM','UPDATE','PREPARE','COMMIT'].includes(m.event)),false);
    f.updateProvider({safety:{...providerStatus.safety,observerGeneration:'replacement'}});
    f.render();await f.flush();f.render();await f.flush();
    for(const side of ['yes','no'])assert.equal(f.elements.get(side+'ActionStrength').textContent,'—');
    if(mode==='auto'){
      f.updateProvider({safety:providerStatus.safety});
      f.updateAutomatic({state:'disarmed',recoveryPending:true});
      f.render();await f.flush();f.render();await f.flush();
      assert.equal(f.elements.get('workflowStatus').textContent,'Run status unverified');
      for(const side of ['yes','no']){
        assert.equal(f.elements.get(side+'ActionStrength').textContent,'—');
        assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
      }
    }
  }
  const capped=await harness({...options,panel:true,executionBook:tradeHistoryBook(fixture.now,60,40)});
  capped.render();await capped.flush();capped.render();await capped.flush();
  assert.equal(capped.elements.get('evSample').textContent,'60 wins · 40 losses');
  assert.match(capped.elements.get('yesFillState').textContent,/\+12\.00% of possible payouts/);
  assert.match(capped.elements.get('noFillState').textContent,/-36\.00% of possible payouts/);
  assert.equal(capped.elements.get('yesSelectBUY').disabled,true);
});

for(const panel of [true,false])test('Ratings-only Buy diagnostics reflect the current check in '+(panel?'sidebar':'popup'),async()=>{
  const fixture=qualifyingCandidate('YES'),snapshot=privateFixture(fixture),current=PublicRecords.sanitizeObservation(fixture.state.observation);
  const deadline=new Date(Date.parse(current.window.start)+3*900000).toISOString();
  const ratingsBinding={ratingsIncidentId:'fixture-incident',observerGeneration:'fixture'};
  const workflowStatus={mode:'manual',state:'running',purpose:'ratings_only',ratingsBinding,cycleLimit:3,remainingCycles:3,deadline,
    stopPending:false,recoveryPending:false,entryRecoveryPending:false};
  const providerStatus={...fixture.providerStatus,purpose:'ratings_only',analysisSession:{phase:'active',limit:3,deadline},
    safety:{state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'fixture-incident',observerGeneration:'fixture',
      ratingsOnlyMarket:{roundKey:current.roundKey,...current.window,boundary:false}}};
  const options={...fixture,panel,proposals:true,diagnostics:true,providerStatus,workflowStatus,privateSnapshot:snapshot,
    automaticStatus:{state:'disarmed',recoveryPending:false}};
  for(const [reason,ticketState,blocker,text] of [
    [null,'verified','ratings_only',/Buying is locked/],
    ['ticket_unverified','current','current_market_not_verified',/Robinhood market heading could not be verified/],
    [null,'unbound','current_market_not_verified',/Robinhood market heading could not be verified/],
    ['ticket_unverified','foreign','ticket_unverified',/Waiting for a verified Robinhood Buy ticket/],
    ['ticket_unverified','stale','ticket_unverified',/Waiting for a verified Robinhood Buy ticket/],
    ['current_market_unverified','verified','current_market_unverified',/Waiting for a verified current market/],
    ['coverage_unverified','verified','coverage_unverified',/Could not verify current order and position coverage/],
    ['spending_limit_reached','verified','spending_limit_reached',/Spending limit reached/],
    ['own_ledger_unavailable','verified','own_ledger_unavailable',/App order history needs repair/],
    ['own_submission_unresolved','verified','own_submission_unresolved',/App submission unresolved/],
    ['PRIVATE_CANARY','verified','ratings_only',/Buying is locked/],
  ]){
    const modified=structuredClone(options);
    modified.workflowStatus.entryDiagnosticReason=reason;
    if(ticketState!=='verified')modified.privateSnapshot.ticket={verified:false,reason:'current_market_not_verified',identityReason:'market_heading'};
    if(ticketState==='foreign')modified.privateSnapshot.binding.roundKey='other-market';
    if(ticketState==='stale')modified.privateSnapshot.observedAt=new Date(fixture.now-5000).toISOString();
    if(ticketState==='unbound')modified.privateSnapshot.binding={};
    const f=await harness(modified);
    await f.click('checkTicket');f.render();await f.flush();
    for(const side of ['yes','no']){
      assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
      assert.match(f.elements.get(side+'FillState').textContent,text);
      assert.match(f.elements.get(side+'ActionReason').textContent,reason==null&&ticketState==='verified'?/Buying is locked/:text);
      assert.doesNotMatch(f.elements.get(side+'ActionReason').textContent,/earlier order|PRIVATE_CANARY/i);
      assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy[side.toUpperCase()].blocker,blocker);
    }
    if(blocker==='current_market_not_verified'){
      assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.ticket.identityReason,'market_heading');
      assert.match(f.elements.get('ticketDiagnostic').textContent,text);
    }
    assert.match(f.elements.get('workflowHelp').textContent,text);
    assert.match(f.elements.get('signal').textContent,text);
    assert.doesNotMatch(f.elements.get('safetyStatus').textContent,/earlier order|PRIVATE_CANARY/i);
    assertPassivePanel(f);
  }
});

test('Manual 3 starts without an EV and reports the earlier order lock',async()=>{
  const fixture=qualifyingCandidate('YES'),ratingsBinding={ratingsIncidentId:'old-submit',observerGeneration:'fixture'};
  const o=fixture.state.observation;
  o.terms=Market.parseAbout("Will BTC be at or above the $63,713.28 target price at the end of the 15-minute window (6:30 PM - 6:45 PM EST)? "
    +"The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "
    +"Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:45 PM EST on Saturday, November 14, 2026.",o.title,o.window);
  const current=fixture.state.observation=PublicRecords.sanitizeObservation(o),spot=fixture.state.spot;
  const deadline=new Date(Date.parse(current.window.start)+3*900000).toISOString();
  const lastForecast={...fixture.providerStatus.lastForecast,inputObservation:{...current,spotContext:spot},
    contractFingerprint:PublicRecords.contractFingerprint(current),inputFingerprint:PublicRecords.marketFingerprint(current,spot)};
  fixture.state.workflowPreferences={mode:'manual',cycleLimit:3,countdownCycles:3};
  Object.assign(fixture.providerStatus,{running:false,lastForecast:null,recommendation:null,safety:{state:'paused',ready:false,
    ratingsOnlyMarket:{roundKey:current.roundKey,...current.window,boundary:false},
    ratingsOnlyReady:true,reasons:['execution_uncertain'],incidentId:'old-submit',observerGeneration:'fixture'}});
  const view=await harness({...fixture,panel:true,proposals:true,workflowStatus:{mode:'manual',state:'stopped',reason:'user_stopped'},
    workflowStartResult:{purpose:'ratings_only',ratingsBinding,deadline},automaticStatus:{state:'disarmed',recoveryPending:false}});
  await view.click('workflowStart');
  assert.deepEqual(view.panelMessages.filter(m=>m.type==='WORKFLOW_START').map(m=>[m.mode,m.cycleLimit,m.requireStopped]),[['manual',3,true]]);
  assert.match(view.elements.get('workflowControlResult').textContent,/Manual started for ratings only\. Buying is locked/);
  assert.equal(view.elements.get('yesActionStrength').textContent,'—');
  view.updateProvider({purpose:'ratings_only',analysisSession:{phase:'active',limit:3,deadline},lastForecast});
  view.render();await view.flush();view.render();await view.flush();
  assert.equal(view.elements.get('workflowRemaining').textContent,'3 cycles left');
  assert.match(view.elements.get('yesFillState').textContent,/\+12\.00% of possible payouts/);
  assert.match(view.elements.get('noFillState').textContent,/-36\.00% of possible payouts/);
  for(const side of ['yes','no'])assert.equal(view.elements.get(side+'SelectBUY').disabled,true);
  assert.equal(view.panelMessages.some(m=>m.type==='AUTO_ARM'||['ARM','UPDATE','PREPARE','COMMIT'].includes(m.event)),false);
});

test('explicit Auto confirmation retains the preset EV trigger and reports a disarmed ratings session',async()=>{
  const fixture=candidateFixture('YES'),ratingsBinding={ratingsIncidentId:'old-submit',observerGeneration:'fixture'};
  fixture.state.workflowPreferences={mode:'auto',cycleLimit:5,countdownCycles:5,autoMinRating:8};
  const view=await harness({...fixture,panel:true,workflowStatus:{mode:'auto',state:'stopped'},
    workflowStartResult:{purpose:'ratings_only',ratingsBinding},automaticStatus:{state:'disarmed',recoveryPending:false}});
  const starts=()=>view.panelMessages.filter(m=>m.type==='WORKFLOW_START');
  await view.click('workflowStart');
  assert.equal(starts().length,0);
  assert.equal(view.elements.get('workflowStart').textContent,'Confirm Start Auto');
  assert.match(view.elements.get('workflowControlResult').textContent,/8\/10/);
  assert.match(view.elements.get('workflowControlResult').textContent,/only after checks pass in this same run\. Stop or replacing the run ends that permission/);
  await view.click('workflowStart');
  assert.deepEqual(starts().map(({mode,cycleLimit,limits})=>[mode,cycleLimit,limits.minRating]),[['auto',5,8]]);
  assert.match(view.elements.get('workflowControlResult').textContent,/Auto started for ratings only. Auto orders are disarmed/);
  assert.equal(view.elements.get('workflowStart').disabled,true);
  assert.equal(view.panelMessages.some(m=>m.type==='AUTO_ARM'||['ARM','UPDATE','PREPARE','COMMIT'].includes(m.event)),false);
});

for(const panel of [true,false])for(const side of ['YES','NO'])
test('Manual Buy waits for a verified Review control '+side+' '+panel,async()=>{
  const fixture=withManualMinimum(qualifyingCandidate(side),6),snapshot=privateFixture(fixture),prefix=side.toLowerCase();
  snapshot.binding.side=side;
  const book=ownedBookFixture(fixture,snapshot),blocked={...snapshot,ticket:{...snapshot.ticket,reviewOnlyUnverified:true}};
  const prepareReply={snapshot,executionBook:book,status:{kind:'PAUSED'},order:{kind:'PAUSED',reason:'fixture_review_not_opened'}};
  const f=await harness({...fixture,panel,proposals:true,diagnostics:true,privateSnapshot:blocked,executionBook:book,privateReplies:{PREPARE:prepareReply}});
  const text=id=>f.elements.get(id).textContent,button=f.elements.get(prefix+'SelectBUY');
  const wording=/Robinhood Review could send the order before fees are checked/;
  await f.click('checkTicket');
  assert.equal(button.disabled,true);
  assert.match(text(prefix+'FillState'),wording);assert.match(text(prefix+'ActionReason'),wording);
  assert.match(text('ticketDiagnostic'),wording);
  assert.equal(text(prefix+'Recommended'),'34¢');assert.equal(text(prefix+'ActionStrength'),'6');
  f.render();await f.flush();f.render();await f.flush();
  assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.buy[side].blocker,'review_control_unavailable');
  const actionCount=()=>f.panelMessages.filter(m=>['PAUSE','PREPARE','COMMIT','UPDATE'].includes(m.event)).length;
  const before=actionCount();await f.click(prefix+'SelectBUY');assert.equal(actionCount(),before);
  f.updatePrivate(snapshot);await f.click('checkTicket');
  assert.equal(button.disabled,false);assert.doesNotMatch(text(prefix+'FillState'),wording);
  f.updatePrivate(blocked);await f.click(prefix+'SelectBUY');
  assert.match(text(prefix+'FillState'),wording);
  assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,0,'fresh read vetoes a click made before the flag was visible');
  f.updatePrivate(snapshot);await f.click('checkTicket');
  assert.equal(button.disabled,false);
  await f.click(prefix+'SelectBUY');
  assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);
  assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'||m.type==='AUTO_ARM'),false);
});

test('Auto cards report the worker score, trigger and blocker for the exact live market',async()=>{
  const fixture=qualifyingCandidate('YES'),observation=PublicRecords.sanitizeObservation(bindCandidateBook(fixture));
  fixture.state.workflowPreferences={mode:'auto',cycleLimit:5,countdownCycles:5,autoMinRating:7};
  const limits={maxSpendCents:500,maxContracts:5,maxOrders:5,minRating:7,runningCostCentsPerOrder:0,roundLimit:5};
  const entryEvaluation={state:'evaluated',roundKey:observation.roundKey,contractFingerprint:PublicRecords.contractFingerprint(observation),
    instrumentId:observation.exchangeContractId,evaluatedAt:fixture.now,expiresAt:fixture.now+2000,minRating:7,selectedSide:'NO',
    sides:{YES:{score:6,blocker:'strength_below_entry_threshold'},NO:{score:9,blocker:null}}};
  const options={...fixture,proposals:true,workflowStatus:{mode:'auto',state:'running',limits},
    automaticStatus:{state:'armed',limits,entryEvaluation}};
  const sidebar=await harness({...options,panel:true});await sidebar.click('openCompact');
  const compact=await harness({...options,pageUrl:sidebar.windowCreates[0].url});
  for(const view of [sidebar,compact]){
    view.render();await view.flush();
    const yes=()=>view.elements.get('yesFillState').textContent;
    assert.equal(yes(),'Auto worker EV 6/10 · trigger 7/10 · strength below entry threshold.');
    assert.equal(view.elements.get('noFillState').textContent,'Auto worker EV 9/10 · trigger 7/10 · Selected for review.');
    assert.equal(view.elements.get('yesActionName').textContent,'Advisory entry EV');
    assert.equal(view.elements.get('yesActionStrength').textContent,'6');
    for(const side of ['yes','no'])assert.equal(view.elements.get(side+'SelectBUY').disabled,true);
    for(const mismatch of [{roundKey:'foreign'}, {contractFingerprint:'foreign'}, {instrumentId:null}, {minRating:8},
      {evaluatedAt:fixture.now+1},{expiresAt:fixture.now}]){
      view.updateAutomatic({entryEvaluation:{...entryEvaluation,...mismatch}});
      await view.click('refreshAutomatic');view.render();await view.flush();
      assert.equal(yes(),'Auto trigger 7/10 · Waiting for worker evaluation.');
    }
    const no=()=>view.elements.get('noFillState').textContent;
    view.updateAutomatic({entryEvaluation:{...entryEvaluation,selectedSide:null,
      sides:{YES:{score:6,blocker:'loss_budget_unverified'},NO:{score:9,blocker:'loss_limit_reached'}}}});
    await view.click('refreshAutomatic');view.render();await view.flush();
    assert.equal(yes(),'Auto worker EV 6/10 · trigger 7/10 · loss budget unverified.');
    assert.equal(no(),'Auto worker EV 9/10 · trigger 7/10 · loss limit reached.');
    for(const side of ['yes','no'])assert.equal(view.elements.get(side+'SelectBUY').disabled,true);
    view.updateAutomatic({entryEvaluation:{...entryEvaluation,selectedSide:null,
      sides:{YES:{score:6,blocker:'review_control_unavailable'},NO:{score:9,blocker:'review_control_unavailable'}}}});
    await view.click('refreshAutomatic');view.render();await view.flush();
    for(const side of ['yes','no']){
      assert.match(view.elements.get(side+'FillState').textContent,/Robinhood Review could send the order before fees are checked/);
      assert.equal(view.elements.get(side+'SelectBUY').disabled,true);
    }
    view.updateAutomatic({entryEvaluation:{...entryEvaluation,sides:{...entryEvaluation.sides,YES:{score:6,blocker:'private_canary'}}}});
    await view.click('refreshAutomatic');view.render();await view.flush();
    assert.equal(yes(),'Auto worker EV 6/10 · trigger 7/10 · blocker unverified.');
    view.updateAutomatic({entryEvaluation});
    view.updateWorkflow({entryRecoveryPending:true,entryHoldReason:'execution_uncertain'});
    await view.click('refreshAutomatic');view.render();await view.flush();
    assert.equal(yes(),'Auto trigger 7/10 · Entry on hold · execution uncertain.');
    assert.equal(view.elements.get('workflowStatus').textContent,'Auto waiting · orders on hold');
    view.updateWorkflow({entryRecoveryPending:false,entryHoldReason:null});
    view.edit('autoSessionRating','8');
    await view.click('saveWorkflowLimits');
    assert.equal(view.state.workflowPreferences.autoMinRating,8);
    assert.equal(view.elements.get('autoSessionRating').value,8);
    assert.equal(yes(),'Auto trigger 8/10 · Entry on hold · execution uncertain.');
    await view.click('refreshAutomatic');view.render();await view.flush();
    assert.equal(yes(),'Auto trigger 8/10 · Waiting for worker evaluation.');
    view.updateAutomatic({entryEvaluation:{...entryEvaluation,minRating:8},limits:{...limits,minRating:8}});
    await view.click('refreshAutomatic');view.render();await view.flush();
    assert.equal(yes(),'Auto worker EV 6/10 · trigger 8/10 · strength below entry threshold.');
    await view.click('workflowStop');
    assert.doesNotMatch(yes(),/Auto worker EV|Auto trigger/);
    assert.equal(view.panelMessages.some(m=>m.type==='AUTO_ARM'||['ARM','PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('second-quarter Manual ratings refresh while the previous research entry read is pending',async()=>{
  const fixture=qualifyingCandidate('YES'),first=PublicRecords.sanitizeObservation(fixture.state.observation);
  const deadline=new Date(Date.parse(first.window.start)+5*900000).toISOString();
  const ratingsBinding={ratingsIncidentId:'old-submit',observerGeneration:'fixture'};
  const safety=o=>({state:'paused',ready:false,ratingsOnlyReady:true,incidentId:ratingsBinding.ratingsIncidentId,
    observerGeneration:'fixture',ratingsOnlyMarket:{roundKey:o.roundKey,start:o.window.start,end:o.window.end,boundary:false}});
  const workflowStatus={mode:'manual',state:'running',purpose:'ratings_only',ratingsBinding,cycleLimit:5,remainingCycles:5,
    deadline,stopPending:false,recoveryPending:false};
  const providerStatus={...fixture.providerStatus,purpose:'ratings_only',analysisSession:{phase:'active',limit:5,deadline},safety:safety(first)};
  const base={...fixture,proposals:true,workflowStatus,providerStatus};
  const sidebarOptions={...base,panel:true},sidebar=await harness(sidebarOptions);
  await sidebar.click('openCompact');
  const compactOptions={...base,pageUrl:sidebar.windowCreates[0].url},compact=await harness(compactOptions);
  const title='BTC 15 min · 6:45–7:00 PM EST',at='2026-11-14T23:45:01.000Z';
  const about=first.terms.condition.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM')
    .replace(/^If /,'Will the price of Bitcoin be at or above the $63,713.28 target price? If ');
  const terms=Market.parseAbout(about,title,null),spot=spotObservation(at);
  const next=PublicRecords.sanitizeObservation(pairedObservation({...first,title,terms,window:terms.window,observedAt:at,
    pairs:first.pairs.map(pair=>({...pair,observedAt:at}))}));
  const forecast={...fixture.providerStatus.lastForecast,roundKey:next.roundKey,contractFingerprint:PublicRecords.contractFingerprint(next),
    inputObservation:{...next,spotContext:spot},inputFingerprint:PublicRecords.marketFingerprint(next,spot),
    modelAction:'WAIT',inputAsOf:at,expiresAt:'2026-11-14T23:45:31.000Z'};
  const values=view=>['yes','no'].map(side=>view.elements.get(side+'ActionStrength').textContent);
  for(const [view,options] of [[sidebar,sidebarOptions],[compact,compactOptions]]){
    view.render();await view.flush();
    assert.deepEqual(values(view),['6','1']);
    view.setNow(Date.parse(first.window.end)-500);
    options.entryStatus={roundKey:first.roundKey,state:'filled',hold:true,origin:'user',researchRunning:true,asOf:first.observedAt};
    const oldRead=deferred();options.entryGate=oldRead;view.render();await view.flush();
    options.entryGate=null;
    view.setNow(Date.parse(at));view.updateWorkflow({remainingCycles:4});
    const binding={collectorCommandId:1,eventTabId:1,sourceUrl:next.sourceUrl,roundKey:next.roundKey};
    await view.setStorage({observation:next,spot,observationBinding:binding});
    assert.deepEqual(values(view),['—','—'],'the old forecast is invalid in the new market');
    options.entryStatus={roundKey:next.roundKey,state:'none',hold:false,origin:'user',researchRunning:true,asOf:at};
    view.updateProvider({safety:safety(next),lastForecast:forecast});view.render();await view.flush();
    assert.deepEqual(values(view),['6','1'],'a fresh matching forecast is visible before the old read finishes');
    oldRead.resolve();await view.flush();
    assert.match(view.elements.get('entryGate').textContent,/none · hold false/,'the earlier reply cannot replace the new market acknowledgement');
    for(const side of ['yes','no'])assert.equal(view.elements.get(side+'SelectBUY').disabled,true);
    await view.setStorage({observationBinding:{...binding,roundKey:first.roundKey}});
    assert.deepEqual(values(view),['—','—'],'an unrelated collector binding still withholds both scores');
    assertPassivePanel(view);
  }
});

test('Manual ratings withdraw both scores when any known same-quarter exchange contract differs',async()=>{
  const fixture=candidateFixture('YES'),o=fixture.state.observation,current=PublicRecords.sanitizeObservation(o);
  const idA='22222222-2222-4222-8222-222222222222',idB='33333333-3333-4333-8333-333333333333';
  const view=await harness({...fixture,panel:true,proposals:true,workflowStatus:{mode:'manual',state:'running',purpose:'ratings_only',
    ratingsBinding:{ratingsIncidentId:'old-submit',observerGeneration:'fixture'},cycleLimit:0,deadline:null,stopPending:false,recoveryPending:false}});
  const evidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',symbol:'KXBTC15M-SYNTHETIC',
    sourceUrl:o.sourceUrl,roundKey:current.roundKey,sourceUpdatedAt:o.observedAt,receivedAt:o.observedAt,validatedAt:o.observedAt,
    metadataReceivedAt:o.observedAt,identityVerifiedAt:o.observedAt};
  for(const [quote,forecast,bound,retained,expected] of [[idA,idA,idA,idA,true],[idA,idB,null,null,false],[idB,null,idA,null,false],
    [null,idB,idA,null,false],[null,idB,null,idA,false],[idB,null,null,idA,false],[null,idA,idA,idA,true],[null,null,idA,idA,true]]){
    await view.setStorage({observation:{...o,pairs:o.pairs.map(pair=>quote?
      {...pair,provenance:'companion-public-book',observedAt:o.observedAt,quoteEvidence:{...evidence,instrumentId:quote}}:pair)}});
    view.updateProvider({...fixture.providerStatus,purpose:'ratings_only',ratingsOnlyInstrumentId:retained,analysisSession:{phase:'active',limit:0,deadline:null},
      lastForecast:{...fixture.providerStatus.lastForecast,inputObservation:{...fixture.providerStatus.lastForecast.inputObservation,exchangeContractId:forecast}},
      safety:{state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'old-submit',observerGeneration:'fixture',ratingsOnlyMarket:{
        roundKey:current.roundKey,start:current.window.start,end:current.window.end,boundary:false,exchangeContractId:bound}}});
    view.render();await view.flush();view.render();await view.flush();
    for(const side of ['yes','no']){
      assert.equal(view.elements.get(side+'ActionStrength').textContent!=='—',expected,JSON.stringify({quote,forecast,bound,side}));
      assert.equal(view.elements.get(side+'SelectBUY').disabled,true);
    }
  }
});

test('B2 both views receive backend-only forecasts and a valid current forecast survives the next request',async()=>{
  const s=await compactMirror(),{sidebar,compact}=s;await s.tick(sidebar,compact);
  for(const view of [sidebar,compact]){assert.equal(view.elements.get('yesSelectBUY').disabled,false);assert.match(view.elements.get('forecastDetails').textContent,/advisory strength 8\/10/);}
  Object.assign(s.provider.lastForecast,{strength:3,probabilityYes:.8});
  await s.tick(sidebar,compact);
  for(const view of [sidebar,compact]){
    assert.match(view.elements.get('forecastDetails').textContent,/advisory strength 3\/10/);
    assert.match(view.elements.get('yesSignalMath').textContent,/\+12\.00% of possible payouts/);
    assert.equal(view.elements.get('yesSelectBUY').disabled,false);
  }
  s.provider.requestInFlight=true;await s.tick(sidebar,compact);
  for(const view of [sidebar,compact])assert.equal(view.elements.get('yesSelectBUY').disabled,false);
  assert.equal(s.controls.length,s.initialControls);assert.equal(s.attempts.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  for(const view of [sidebar,compact]){assertPassivePanel(view);assert.equal(view.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM','panelTick','captureFallback'].includes(m.type)),false);}
  const before=s.attempts.length;await compact.click('yesSelectBUY');
  assert.deepEqual(s.attempts.slice(before).map(m=>m.event),['PAUSE','READ','PREPARE','COMMIT']);
  assert.match(compact.elements.get('manualOrderStatus').textContent,/PENDING.*order pending/);
  assert.equal(s.workflow.status().automatic.state,'disarmed');
});

test('B2 canonical views retain expired, changed-market, stale-source and unknown-account blockers',async()=>{
  for(const blocked of ['expired','market','source','private','own']){
    const s=await compactMirror();await s.tick(s.sidebar,s.compact);
    assert.equal(s.compact.elements.get('yesSelectBUY').disabled,false,blocked+' positive');
    if(blocked==='expired')s.provider.lastForecast.expiresAt=new Date(s.fixture.now-1).toISOString();
    if(blocked==='market')s.provider.lastForecast.roundKey='different-quarter';
    if(blocked==='source')for(const view of s.views)await view.setStorage({spot:{...s.fixture.state.spot,sourceStatus:'stale'}});
    if(blocked==='private'){Object.assign(s.book,{state:'unsupported-fixture'});}
    if(blocked==='own'){Object.assign(s.book,{state:'blocked',reason:'own_submission_unresolved'});s.book.currentRound.ownOrders={state:'unknown'};}
    await s.tick(s.sidebar,s.compact);
    for(const view of s.views){
      assert.equal(view.elements.get('yesSelectBUY').disabled,true,blocked);
      assert.match(view.elements.get('yesFillState').textContent,/blocked/i);
      await view.click('yesSelectBUY');await view.click('submitManualOrder');
    }
    assert.equal(s.attempts.some(m=>['PREPARE','COMMIT'].includes(m.event)),false,blocked);
  }
});

test('B2 visible views coalesce private reads while hidden and Settings views remain passive',async()=>{
  const s=await compactMirror();await s.tick(s.sidebar,s.compact);
  const gate=deferred();s.sidebar.options.readGate=gate;s.compact.options.readGate=gate;
  const before=s.reads.length;await s.tick(s.sidebar,s.compact);
  assert.equal(s.reads.filter(r=>r.pending).length,2);
  const publicBefore=s.sidebar.snapshotReads.length+s.compact.snapshotReads.length;
  await s.tick(s.sidebar,s.compact);assert.equal(s.reads.length-before,2);
  assert.ok(s.sidebar.snapshotReads.length+s.compact.snapshotReads.length>publicBefore);
  s.compact.setVisibility('hidden');const hidden=[s.compact.snapshotReads.length,s.compact.providerReads.length,s.compact.panelMessages.length];
  await s.tick(s.sidebar,s.compact);assert.deepEqual([s.compact.snapshotReads.length,s.compact.providerReads.length,s.compact.panelMessages.length],hidden);
  gate.resolve();await s.sidebar.flush();await s.compact.flush();
  s.sidebar.options.readGate=null;s.compact.options.readGate=null;
  const settings=await s.open('chrome-extension://fixture/settings.html'),settingsBefore=settings.providerReads.length;
  await s.tick(settings);assert.ok(settings.providerReads.length>settingsBefore);
  assert.equal(settings.panelMessages.some(m=>m.type==='privateTicket'||m.type==='captureFallback'),false);
  assert.equal(s.workflow.status().state,'running');assert.equal(s.controls.length,s.initialControls);
  assert.equal(s.attempts.some(m=>['PREPARE','COMMIT','UPDATE'].includes(m.event)),false);
});

for(const stopView of ['sidebar','compact'])test(`B2 Stop in ${stopView} survives late private replies once the other view knows Stop`,async()=>{
  const s=await compactMirror(),actor=s[stopView],other=s[stopView==='sidebar'?'compact':'sidebar'];await s.tick(actor,other);
  const gate=deferred();other.options.readGate=gate;await s.tick(other);
  const oldStatus=deferred(),oldProvider=deferred();actor.options.workflowStatusGate=oldStatus;actor.options.providerStatusGate=oldProvider;
  actor.render();await actor.flush();
  assert.equal(other.elements.get('yesSelectBUY').disabled,false);
  await actor.click('workflowStop');assert.equal(s.workflow.status().reason,'user_stopped');
  await s.tick(other);assert.match(other.elements.get('workflowStatus').textContent,/^stopped$/);
  assert.equal(other.elements.get('yesSelectBUY').disabled,true);
  const before=s.attempts.length;gate.resolve();oldStatus.resolve();oldProvider.resolve();await other.flush();await actor.flush();
  actor.options.workflowStatusGate=null;actor.options.providerStatusGate=null;await s.tick(actor,other);
  for(const view of [actor,other]){assert.equal(view.elements.get('yesSelectBUY').disabled,true);await view.click('yesSelectBUY');await view.click('submitManualOrder');}
  assert.equal(s.attempts.slice(before).some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  assert.equal(s.controls.filter(c=>c.action==='start').length,1);
  other.options.readGate=null;
  await actor.click('workflowStart');assert.equal(s.workflow.status().state,'running');await s.tick(actor,other);
  assert.equal(actor.elements.get('yesSelectBUY').disabled,false,'explicit accepted Start restores its own authority');
  assert.equal(s.workflow.status().automatic.state,'disarmed');
});

test('B2 unconfirmed Stop and unresolved own submissions remain closed in a newly opened view',async()=>{
  const s=await compactMirror();await s.tick(s.sidebar,s.compact);s.setPauseReady(false);
  await s.sidebar.click('workflowStop');assert.equal(s.workflow.status().stopPending,true);
  assert.deepEqual(['running','requestInFlight','analysisResumePending','forecastRefreshPending'].map(k=>s.provider[k]),[false,false,false,false]);
  const third=await s.open(s.sidebar.windowCreates[0].url);await s.tick(...s.views);
  for(const view of s.views){assert.match(view.elements.get('workflowStatus').textContent,/stop unconfirmed/);assert.equal(view.elements.get('yesSelectBUY').disabled,true);await view.click('yesSelectBUY');}
  assert.equal(s.attempts.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  s.setPauseReady(true);await third.click('workflowStop');assert.equal(s.workflow.status().reason,'user_stopped');
  Object.assign(s.book,{state:'blocked',reason:'own_submission_unresolved'});s.book.currentRound.ownOrders={state:'unknown'};
  await third.click('workflowStart');await s.tick(...s.views);
  for(const view of s.views)assert.equal(view.elements.get('yesSelectBUY').disabled,true);
  assert.equal(s.book.reason,'own_submission_unresolved');assert.equal(s.attempts.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
});

test('collector dependency Stop is attributed separately from a click on the run Stop control',async()=>{
  const s=await compactMirror(),view=s.sidebar;
  await s.tick(view);assert.equal(s.workflow.status().state,'running');
  await view.setStorage({enabled:false});await s.tick(view);
  assert.equal(s.provider.running,false);
  assert.equal(s.workflow.status().state,'paused');
  assert.equal(s.workflow.status().reason,'source_or_safety_paused');
  assert.equal(s.workflow.status().stopPending,false);
  assert.match(view.elements.get('workflowStatus').textContent,/paused · source or safety paused/);
  assert.equal(view.elements.get('yesSelectBUY').disabled,true);
  const button=view.elements.get('workflowStop');
  await button.handlers.click({type:'click',isTrusted:true,currentTarget:button});
  assert.equal(s.workflow.status().state,'stopped');
  assert.equal(s.workflow.status().reason,'user_stopped');
});

test('collector dependency Stop displays a concurrent confirmed user Stop and rejects a mismatched reply',async()=>{
  for(const [state,reason,result] of [['stopped','user_stopped',/Run stopped/],
    ['completed','countdown_complete',/Run stopped/],['stopped','countdown_complete',/Stop is unconfirmed/]]){
    const f=await harness({panel:true,state:{enabled:true},providerStatus:{configured:true,running:true},
      workflowStatus:{state:'running',mode:'manual'},workflowStopResult:{state,reason}});
    await f.setStorage({enabled:false});await f.flush();
    assert.match(f.elements.get('workflowControlResult').textContent,result);
  }
});

test('B2 a click during cross-window propagation is recorded and rejected by shared stopped authority',async t=>{
  const s=await compactMirror();await s.tick(s.sidebar,s.compact);
  const statusGate=deferred(),providerGate=deferred();s.compact.options.workflowStatusGate=statusGate;s.compact.options.providerStatusGate=providerGate;
  s.compact.render();await s.compact.flush();await s.sidebar.click('workflowStop');
  assert.equal(s.workflow.status().reason,'user_stopped');
  assert.equal(s.compact.elements.get('yesSelectBUY').disabled,false,'the other view has not yet received Stop');
  const before=s.attempts.length;await s.compact.click('yesSelectBUY');
  const attempted=s.attempts.slice(before);
  t.diagnostic(JSON.stringify({case:'ordinary propagation lag before Stop is known',attempted}));
  assert.deepEqual(attempted.map(m=>m.event),['PAUSE','READ','PREPARE']);
  assert.equal(attempted.at(-1).workflow,'stopped');
  assert.match(s.compact.elements.get('manualOrderStatus').textContent,/PAUSED.*shared authority rejected/);
  assert.equal(attempted.some(m=>m.event==='COMMIT'),false);
  statusGate.resolve();providerGate.resolve();await s.compact.flush();s.compact.options.workflowStatusGate=null;s.compact.options.providerStatusGate=null;
  await s.tick(s.compact);assert.equal(s.compact.elements.get('yesSelectBUY').disabled,true);
  assert.match(s.compact.elements.get('workflowStatus').textContent,/^stopped$/);
});

test('B2 a local Jev Stop latch and prepared-review authority do not copy from another view',async()=>{
  const s=await compactMirror();await s.tick(s.sidebar,s.compact);
  await s.sidebar.click('toggleJev');assert.equal(s.workflow.status().reason,'user_stopped');await s.tick(s.sidebar,s.compact);
  await s.compact.click('workflowStart');assert.equal(s.workflow.status().state,'running');await s.tick(s.sidebar,s.compact);
  assert.equal(s.compact.elements.get('yesSelectBUY').disabled,false);
  assert.equal(s.sidebar.elements.get('yesSelectBUY').disabled,true,'another view cannot clear the local explicit Stop latch');
  assert.equal(s.sidebar.elements.get('submitManualOrder').disabled,true);assert.equal(s.compact.elements.get('submitManualOrder').disabled,true);
  const before=s.attempts.length;await s.sidebar.click('yesSelectBUY');await s.sidebar.click('submitManualOrder');
  assert.equal(s.attempts.slice(before).some(m=>m.event==='PREPARE'||m.event==='COMMIT'),false);
  assert.equal(s.workflow.status().automatic.state,'disarmed');
});

test('workflow diagnostics show distinct actor failure on failed Start and later status refresh without authorizing actions',async()=>{
  const diagnostic={operation:'start',sequence:4,stage:'native_pause',code:'owned_event_tab_changed',elapsedMs:12,
    providerStop:'off',nativePause:'owned_event_tab_changed',pauseElapsedMs:5,clock:'valid'};
  const fixture=candidateFixture('YES'),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
    workflowStatus:{state:'stopped',mode:'manual'},workflowStartResult:{state:'paused',reason:'stop_unconfirmed',stopPending:true,diagnostic}});
  await f.click('workflowStart');
  const text='Last Start check #4: native pause [owned_event_tab_changed] (12 ms). Stop replies: provider off, native owned event tab changed.';
  assert.equal(f.elements.get('workflowHelp').textContent,text);assert.ok(f.elements.get('workflowControlResult').textContent.endsWith(text));
  f.render();await f.flush();f.render();assert.equal(f.elements.get('workflowHelp').textContent,text);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');await f.click('submitManualOrder');
  assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);assert.equal(f.elements.get('workflowStop').disabled,false);
  f.updateWorkflow({diagnostic:{...diagnostic,code:'PRIVATE_CANARY'}});f.render();await f.flush();f.render();
  assert.doesNotMatch(f.elements.get('workflowHelp').textContent,/PRIVATE_CANARY|Last Start check/);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
});

test('Stop routing details identify the first failed step and give the next action only while Stop is pending',async()=>{
  const diagnostic={operation:'start',sequence:4,stage:'native_pause',code:'ticket_timeout_stop_unconfirmed',elapsedMs:null,
    providerStop:'off',nativePause:'ticket_timeout_stop_unconfirmed',pauseElapsedMs:null,clock:'valid'};
  const fixture=candidateFixture('YES'),pauseRoute={stage:'state_lookup',failure:'rejected',cancel:'no_target',privateUrl:'PRIVATE_CANARY'};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
    workflowStatus:{state:'stopped',mode:'manual'},workflowStartResult:{state:'paused',reason:'stop_unconfirmed',stopPending:true,diagnostic:{...diagnostic,pauseRoute}}});
  await f.click('workflowStart');
  const label=()=>f.elements.get('workflowHelp').textContent;
  let now=fixture.now;
  const refresh=async change=>{
    f.updateWorkflow(change);f.setNow(now+=3000);f.render();await f.flush();f.render();await f.flush();
  };
  assert.match(label(),/Pause failed while reading the saved event tab.*Reopen the observer, then click Stop/);
  assert.ok(f.elements.get('workflowControlResult').textContent.endsWith(label()));
  for(const stage of ['tab_lookup','delivery']){
    await refresh({diagnostic:{...diagnostic,pauseRoute:{stage,failure:'deadline',cancel:'replied'}}});
    assert.match(label(),stage==='tab_lookup'?/timed out while locating the saved event tab in Edge/:/timed out while sending Pause to the event tab/);
    assert.match(label(),/wait for fresh observations, then click Stop/);
  }
  await refresh({state:'stopped',reason:'user_stopped',stopPending:false,diagnostic:{...diagnostic,pauseRoute}});
  assert.doesNotMatch(label(),/click Stop|PRIVATE_CANARY/);
  await refresh({diagnostic:{...diagnostic,pauseRoute:{...pauseRoute,stage:'PRIVATE_CANARY'}}});
  assert.doesNotMatch(label(),/Pause failed while|PRIVATE_CANARY/);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
});

test('Jev failure UI shows safe codes, failure time, retry deadline and count instead of Running',async()=>{
  for(const [code,recovery]of [['provider_authentication_required','manual'],['provider_payment_required','manual'],['archive_append_failed','manual'],
    ['provider_rate_limited','retry'],['provider_network_unavailable','cooldown'],['provider_response_invalid','retry']]){
    const fixture=candidateFixture('YES'),at=new Date(fixture.now).toISOString(),retryAt=recovery==='manual'?null:new Date(fixture.now+60000).toISOString();
    const f=await harness({...fixture,panel:true,providerStatus:{...fixture.providerStatus,lastForecast:null,recommendation:null,
      lastError:{code,recovery,firstAt:at,at,consecutiveFailures:3,retryAt}}});
    assert.match(f.elements.get('jevStatus').textContent,new RegExp(`${recovery==='manual'?'Needs attention':'Waiting'}.*${code}`));
    assert.doesNotMatch(f.elements.get('jevStatus').textContent,/Running/);assert.match(f.elements.get('jevControlStatus').textContent,/3 consecutive/);
    assert.ok(f.elements.get('jevControlStatus').textContent.includes(at));assert.ok(f.elements.get('recommendationTitle').textContent.includes(code));
    if(retryAt)assert.ok(f.elements.get('jevControlStatus').textContent.includes(retryAt));
    else assert.equal(f.elements.get('toggleJev').textContent,'Retry Jev recommendations');
    assertPassivePanel(f);
  }
});
test('manual provider retry is an explicit Start in the existing workflow and cannot arm Auto',async()=>{
  const fixture=candidateFixture('YES'),at=new Date(fixture.now).toISOString();
  const f=await harness({...fixture,panel:true,workflowStatus:{state:'running',mode:'manual',cycleLimit:5,remainingCycles:4,deadline:new Date(fixture.now+300000).toISOString()},
    providerStatus:{...fixture.providerStatus,lastForecast:null,lastError:{code:'archive_append_failed',firstAt:at,at,consecutiveFailures:1,recovery:'manual',retryAt:null}}});
  await f.click('toggleJev');assert.deepEqual(f.providerRequests.filter(r=>r.url.endsWith('/control')).map(r=>r.body.action),['start']);
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='AUTO_ARM'||m.event==='COMMIT'),false);
});
test('unverified failure content is not rendered and a retry request shows Retrying',async()=>{
  const fixture=candidateFixture('YES'),at=new Date(fixture.now).toISOString();
  for(const lastError of [{code:'secret-canary-provider-message',recovery:'manual',at,firstAt:at,consecutiveFailures:1,retryAt:null},
    {code:'provider_rate_limited',recovery:'retry',at:'private-invalid-time',firstAt:at,consecutiveFailures:1,retryAt:at}]){
    const f=await harness({...fixture,panel:true,providerStatus:{...fixture.providerStatus,lastError}});
    assert.match(f.elements.get('jevStatus').textContent,/Provider failure unverified/);
    assert.doesNotMatch(f.elements.get('jevControlStatus').textContent,/secret-canary|private-invalid/);assertPassivePanel(f);
  }
  const f=await harness({...fixture,panel:true,providerStatus:{...fixture.providerStatus,requestInFlight:true,
    lastError:{code:'provider_rate_limited',recovery:'retry',at,firstAt:at,consecutiveFailures:2,retryAt:new Date(fixture.now+30000).toISOString()}}});
  assert.match(f.elements.get('jevStatus').textContent,/Retrying.*provider_rate_limited/);assertPassivePanel(f);
});

test('the sidebar, popup and Settings distinguish Observer off from an enabled switch without connection evidence',async()=>{
  for(const options of [{panel:true},{},{settings:true}]){
    const f=await harness(options),status=f.elements.get('observationStatus');
    assert.match(f.html,/id="observationStatus">Stopped</);
    assert.equal(status.textContent,'Stopped');
    assert.equal(f.panelMessages.some(m=>m.type==='OBSERVER_START'),false);
    await f.setStorage({enabled:true});
    assert.equal(status.textContent,'No fresh connection');
    assert.equal(f.elements.get('observationDataStatus').textContent,'Waiting for Observer connection');
    await f.setStorage({enabled:false});
    assert.equal(status.textContent,'Stopped');
    assert.equal(f.elements.get('observationDataStatus').textContent,'');
  }
});

test('standalone observer activation asks the worker once without a Jev or run start',async()=>{
  const f=await harness();
  const starts=()=>f.panelMessages.filter(m=>m.type==='OBSERVER_START');
  await Promise.all([f.click('toggleObservations'),f.click('toggleObservations')]);
  assert.deepEqual(structuredClone(starts()),[{type:'OBSERVER_START'}]);
  assert.equal(f.elements.get('observationStatus').textContent,'No fresh connection');
  assert.equal(f.elements.get('toggleObservations').textContent,'Stop Observer');
  await f.click('toggleObservations');
  assert.equal(f.elements.get('observationStatus').textContent,'Stopped');
  await f.click('toggleObservations');
  assert.equal(starts().length,2);
  assert.equal(f.created.length,0);
  assert.equal(f.commands.some(c=>c.active),false);
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='AUTO_ARM'),false);
  assert.equal(f.providerRequests.some(value=>value.body.action==='start'),false);
  assert.equal(f.state.enabled,true);
  assert.equal(f.state.observationBinding,null);
});

test('observer activation checks worker reply and enabled readback without leaking arbitrary errors',async()=>{
  for(const [observerReply,warning] of [
    [{status:'started'},/collector_not_confirmed/],
    [{status:'observations_not_ready',reason:'observer_initialization_failed'},/observer_initialization_failed/],
    [{status:'observations_not_ready',reason:'opaque value'},/observations_unavailable/],
    [{status:'companion_not_ready',dependency:{state:'blocked',code:'STARTUP_TIMEOUT'}},/STARTUP_TIMEOUT/]
  ]){
    const f=await harness({panel:true,state:{enabled:false},observerReply});
    await f.click('toggleObservations');
    assert.equal(f.elements.get('observationStatus').textContent,'Stopped');
    assert.equal(f.elements.get('toggleObservations').textContent,'Start Observer');
    assert.match(f.elements.get('observationDataStatus').textContent,warning);
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
    assert.equal(f.created.length,0);
  }
});

test('waiting for a fresh matching pair is diagnostic and clears without another observer start',async()=>{
  const {now,state:{observation:o}}=candidateFixture('YES');
  o.pairs[1]={...o.pairs[1],bid:39,ask:40};
  const f=await harness({panel:true,state:{enabled:false},now,
    afterCollectorStart:{status:'observations_not_ready',reason:'observer_pair_unavailable'}});
  await f.click('toggleObservations');
  assert.equal(f.elements.get('observationStatus').textContent,'No fresh connection');
  assert.match(f.elements.get('observationDataStatus').textContent,/Waiting for matching BTC/);
  await f.setStorage({...observerHealthSample(o,now,1),observerConnection:observerHealthConnection(now),
    collectorReadyCommandId:f.state.collectorCommandId,
    observationBinding:{collectorCommandId:f.state.collectorCommandId,eventTabId:f.state.eventTabId,sourceUrl:o.sourceUrl,roundKey:o.roundKey}});
  assert.doesNotMatch(f.elements.get('observationDataStatus').textContent,/Fresh paired prices/);
  f.setNow(now+1000);
  await f.setStorage(observerHealthSample(o,now+1000,2));
  assert.equal(f.elements.get('observationStatus').textContent,'Connected');
  assert.match(f.elements.get('observationDataStatus').textContent,/Fresh paired prices/);
  assert.equal(f.panelMessages.filter(m=>m.type==='OBSERVER_START').length,1);
});

test('Observer keeps its latest background check visible during a missing market quote without renewing prices',async()=>{
  const {now,state:{spot}}=estimateFixture();
  const at=new Date(now).toISOString();
  const receipt={at,cycleId:3172,diagnostics:{pairStatus:'incomplete',spotResult:'captured',eventResult:'incomplete'}};
  const connection={connected:true,lastReceipt:receipt};
  const f=await harness({panel:true,now,observerConnection:connection,state:{enabled:true,spot}});
  const update=(reason,age=0)=>f.setStorage({collectorDiagnostics:{phase:'title_guard',titleCheck:'book_unverified',
    at:new Date(now-age).toISOString(),publicFeedReason:reason}});
  const line=()=>f.elements.get('observationDataStatus').textContent;
  await update('quote_missing');
  assert.match(line(),/Check 3172 .*BTC received.*missing a bid or ask/i);
  for(const id of ['yesAsk','noAsk'])assert.equal(f.elements.get(id).textContent,'—');
  await update('reader_unavailable');
  assert.match(line(),/waiting for the market feed/i);
  for(const [reason,age] of [['quote_missing',5000],['quote_missing',-1],['unknown',0]]){
    await update(reason,age);
    assert.equal(line(),'Finding current market');
  }
  await update('quote_missing');
  await f.setStorage({enabled:false});
  assert.equal(line(),'');
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.event==='PREPARE'||m.event==='COMMIT'),false);
});

test('market title diagnostics explain missing event quotes without changing controls or repeating stale failures',async()=>{
  const {now,state:{observation:o,spot}}=estimateFixture();
  const f=await harness({panel:true,state:{enabled:true},now});
  const update=(titleCheck,age=0)=>f.setStorage({collectorDiagnostics:{
    at:new Date(now-age).toISOString(),phase:'title_guard',titleCheck,titleRecognized:false}});
  for(const [check,label] of [['heading_missing',/market heading/i],['heading_conflict',/heading.*match/i],
    ['heading_ambiguous',/multiple/i],['about_unverified',/settlement/i],['book_unverified',/market quotes/i]]){
    await update(check);
    assert.match(f.elements.get('quote').textContent,label);
    assert.equal(f.elements.get('yesAsk').textContent,'—');
    assert.equal(f.elements.get('noAsk').textContent,'—');
  }
  for(const [value,age] of [['raw text',0],['constructor',0],['heading_missing',5000],['heading_missing',-1]]){
    await update(value,age);
    assert.equal(f.elements.get('quote').textContent,'Refreshing current market.');
  }
  await update('heading_conflict');
  await f.setStorage({observation:o,spot,collectorReadyCommandId:f.state.collectorCommandId,
    observationBinding:{collectorCommandId:f.state.collectorCommandId,eventTabId:f.state.eventTabId,sourceUrl:o.sourceUrl,roundKey:o.roundKey}});
  assert.doesNotMatch(f.elements.get('quote').textContent,/heading/i);
  assert.equal(f.elements.get('yesAsk').textContent,'90¢');
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.event==='PREPARE'||m.event==='COMMIT'),false);
});

test('Manual and confirmed Auto leave all page setup to the workflow and label a missing pair',async()=>{
  for(const mode of ['manual','auto']){
    const f=await harness({panel:true,state:{enabled:false,workflowPreferences:{mode,cycleLimit:3,countdownCycles:3}},
      workflowStartPreflight:{status:'observations_not_ready',reason:'observer_pair_unavailable'}});
    if(mode==='auto'){
      await f.click('workflowStart');
      assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='OBSERVER_START'),false);
    }
    await f.click('workflowStart');
    assert.deepEqual(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').map(m=>m.mode),[mode]);
    assert.equal(f.panelMessages.some(m=>m.type==='OBSERVER_START'),false);
    assert.equal(f.created.length,0);
    assert.match(f.elements.get('workflowControlResult').textContent,/matching fresh BTC.*observer_pair_unavailable.*did not start/);
  }
});

test('Stop wins while actual activation handler waits for tab creation', async () => {
  const createGate = deferred();
  const f = await harness({createGate});
  const activation = f.click('toggleObservations');
  await f.flush();
  assert.equal(f.panelMessages.filter(m=>m.type==='OBSERVER_START').length,1);
  await f.click('stop');
  createGate.resolve();
  await activation;
  assert.equal(f.state.enabled, false);
  assert.equal(f.panelMessages.filter(m=>m.type==='OBSERVER_START').length,1);
  assert.equal(f.commands.some(command => command.active), false);
});

test('Stop wins while actual activation handler waits for companion response', async () => {
  const startGate = deferred();
  const f = await harness({startGate});
  const activation = f.click('toggleObservations');
  await f.flush();
  const pending=f.state.collectorCommandId;
  assert.ok(pending>1);
  await f.click('stop');
  assert.equal(f.panelMessages.filter(m=>m.type==='OBSERVER_CANCEL_START').length,1);
  assert.equal(f.commands.length,1);
  assert.equal(f.commands[0].active,false);
  assert.ok(f.commands[0].commandId>pending);
  startGate.resolve();
  await activation;
  assert.equal(f.state.enabled, false);
});

test('actual popup export buttons request local files with source metadata', async () => {
  const o=observation();o.terms=estimateFixture().state.observation.terms;
  const f = await harness({now:Date.parse(o.observedAt),state:{observation:o, enabled:true}});
  await f.click('exportJsonl');
  await f.click('exportCsv');
  assert.equal(f.downloads.length, 2);
  assert.match(f.downloads[0].name, /companion_recorded_log.*\.jsonl$/);
  const metadata = JSON.parse((await f.downloads[0].blob.text()).split('\n')[0]);
  assert.equal(metadata.observationCount, 1);
  assert.equal(metadata.coverage, 'companion_recorded_log');
  assert.match(await f.downloads[1].blob.text(), /"selected_side"/);
  assert.match(f.elements.get('exportStatus').textContent, /1 observations/);
  assert.equal(f.elements.get('signal').textContent, 'Stopped — waiting for Jev');
  assert.match(f.elements.get('provider').textContent, /not connected/);
  assert.match(f.elements.get('quote').textContent, /NO · Bid 65¢ · Ask 66¢/);
  assert.match(f.elements.get('spot').textContent,/unavailable/);
});

test('actual popup fallback download labels last twenty snapshots only', async () => {
  const f = await harness({offlineExport:true, state:{history:[observation()]}});
  await f.click('exportJsonl');
  const metadata = JSON.parse((await f.downloads[0].blob.text()).split('\n')[0]);
  assert.equal(metadata.coverage, 'last_20_snapshots');
  assert.equal(metadata.snapshotLimit, 20);
  assert.match(f.elements.get('exportStatus').textContent, /not a full session/);
  const manifest = JSON.parse(fs.readFileSync(require.resolve('../extension/manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage', 'sidePanel', 'activeTab', 'alarms', 'nativeMessaging']);
});

test('saved Recording is a last-write report when current companion fetch fails', async () => {
  const f = await harness({offlineSnapshot:true, state:{logStatus:'Recording', enabled:false}});
  assert.equal(f.elements.get('log').textContent, 'Last write report: Recording');
  assert.match(f.elements.get('companionState').textContent, /Companion unavailable at last check/);
  assert.equal(f.elements.get('collector').textContent, 'Collector stopped');
  assert.match(f.elements.get('logDestination').textContent, /resolved destination unverified/);
});

test('render retains a contract-matched forecast across spot changes and hides it on expiry or failed connectivity',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z');const o=observation();
  const about="Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  o.terms=Market.parseAbout(about,o.title,null);
  const spot=spotObservation(o.observedAt);
  const clean=PublicRecords.sanitizeObservation(o);
  const providerStatus={configured:true,running:true,state:'running',recommendation:{action:'BUY NO',strength:8,limitCents:85},
    lastForecast:{kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'NO',strength:8,
      inputObservation:{...clean,spotContext:spot},roundKey:clean.roundKey,contractFingerprint:PublicRecords.contractFingerprint(clean),inputFingerprint:PublicRecords.marketFingerprint(clean,spot),
      expiresAt:'2026-11-14T23:34:30Z',inputAsOf:o.observedAt,probabilityYes:.1}};
  const options={now:at,state:{observation:o,spot,enabled:true},providerStatus};
  const f=await harness(options);
  assert.match(f.elements.get('signal').textContent,/BUY NO/);
  assert.match(f.elements.get('signal').textContent,/recommended target 65¢/);
  assert.doesNotMatch(f.elements.get('signal').textContent,/85¢/);
  assert.equal(f.elements.get('recommendationCard').style.order,'0');
  assert.equal(f.elements.get('strengthMeter').hidden,true);assert.match(f.elements.get('forecastDetails').textContent,/Jev advisory strength 8\/10/);
  await f.setStorage({spot:{...spot,price:'$63,700.00'}});
  assert.match(f.elements.get('signal').textContent,/BUY NO/);
  await f.setStorage({spot});f.setNow(at+31000);f.render();
  assert.match(f.elements.get('signal').textContent,/WAIT/);
  f.setNow(at);options.offlineSnapshot=true;await f.setStorage({logStatus:'Recording'});await f.flush();
  assert.match(f.elements.get('signal').textContent,/WAIT/);
  assert.equal(f.elements.get('strengthMeter').hidden,true);
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
  assert.equal(f.elements.get('noMaximum').textContent,'—');
  assert.match(f.elements.get('noHistoricalLimits').textContent,/maximum 85¢/);
  assert.match(f.elements.get('estimateState').textContent,/provider unavailable/);
});

test('settings key save clears password without storage or model request; settings never drives heartbeats',async()=>{
  const f=await harness({settings:true});
  f.elements.get('apiKey').value='fake-panel-test-key';await f.click('saveKey');
  assert.equal(f.elements.get('apiKey').value,'');
  assert.doesNotMatch(JSON.stringify(f.state)+JSON.stringify(f.changes),/fake-panel-test-key/);
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
  await f.click('startJev');f.render();await f.flush();
  assert.equal(f.panelMessages.some(v=>v.type==='panelTick'),false);assert.equal(f.modelTicks(),0);assert.equal(f.intervals.length,1);assert.ok(f.panelMessages.some(v=>v.type==='WORKFLOW_STATUS'));
  const panel=await harness({panel:true,now:estimateFixture().now,state:estimateFixture().state,providerStatus:{configured:true,running:true,state:'running'}});
  panel.render();await panel.flush();
  assert.equal(panel.panelMessages.some(m=>m.type==='panelTick'),false);assert.equal(panel.modelTicks(),0);
  assert.ok(panel.snapshotReads.length>=2,'visible panel refreshes status without scheduling acquisition or Jev');
  await f.click('stopJev');f.render();await f.flush();assert.equal(f.modelTicks(),0);
});

test('Settings stays inside the sidebar with a working optional pop-out and standard section tabs',async()=>{
  const manifest=JSON.parse(fs.readFileSync(require.resolve('../extension/manifest.json'),'utf8'));
  assert.deepEqual(manifest.options_ui,{page:'settings.html',open_in_tab:true});
  for(const panel of [true,false]){
    const f=await harness({panel});await f.click('openSettings');assert.equal(f.optionsOpened.length,0);
    assert.equal(f.elements.get('settingsPane').hidden,false);assert.equal(f.elements.get('overview').hidden,true);
    await f.click('openOptionsShortcut');assert.equal(f.optionsOpened.length,1);
    await f.click('activityTab');assert.equal(f.elements.get('overview').hidden,true);
    assert.equal(f.elements.get('activity').hidden,false);
    await f.click('overviewTab');assert.equal(f.elements.get('overview').hidden,false);
    await f.click('observationsTab');assert.equal(f.elements.get('observationsPane').hidden,false);
    assert.equal(f.elements.get('summary').hidden,true);
    await f.click('executionsTab');assert.equal(f.elements.get('executionsPane').hidden,false);
  }
});

test('settings hydrates actual config, preserves focused and unsaved input, and applies both cadence handlers',async()=>{
  const saved={intervalSeconds:17,screenshotEnabled:true,missingScanThreshold:4};
  const f=await harness({settings:true,state:{intervalSeconds:12},providerStatus:{settings:saved}});
  assert.equal(f.elements.get('interval').value,12);
  assert.equal(f.elements.get('providerInterval').value,17);
  assert.equal(f.elements.get('screenshotEnabled').checked,true);
  assert.equal(f.elements.get('missingScanThreshold').value,4);
  f.focus('providerInterval');f.elements.get('providerInterval').value='9';
  await f.click('refreshSettings');assert.equal(f.elements.get('providerInterval').value,'9');
  f.edit('providerInterval','8');f.blur();await f.click('refreshSettings');
  assert.equal(f.elements.get('providerInterval').value,'8');
  f.edit('interval','5');await f.click('saveInterval');assert.equal(f.state.intervalSeconds,5);
  f.edit('screenshotEnabled',false,true);f.edit('missingScanThreshold','3');
  await f.click('saveProviderSettings');await f.click('refreshSettings');
  assert.deepEqual(f.providerRequests.find(v=>v.url.endsWith('/settings')).body,
    {intervalSeconds:8,screenshotEnabled:false,missingScanThreshold:3,decisionCosts:{runningCostPerRoundCents:null,settlementFeeCents:null}});
  const reopened=await harness({settings:true,state:f.state,providerStatus:{settings:{intervalSeconds:8,screenshotEnabled:false,missingScanThreshold:3}}});
  assert.equal(reopened.elements.get('providerInterval').value,8);
  assert.equal(reopened.elements.get('interval').value,5);
  assert.equal(reopened.elements.get('missingScanThreshold').value,3);
  f.edit('interval','0');await f.click('saveInterval');assert.equal(f.state.intervalSeconds,5);
  assert.match(f.elements.get('intervalStatus').textContent,/1 to 15/);
  await f.click('disconnectJev');assert.equal(f.elements.get('apiKey').value,'');
  assert.match(f.elements.get('sessionState').textContent,/No key configured/);
});
test('cost settings preserve unknown defaults, explicit zero and user edits without arming',async()=>{
  const f=await harness({settings:true,providerStatus:{settings:{intervalSeconds:15,screenshotEnabled:false,missingScanThreshold:2,
    decisionCosts:{runningCostPerRoundCents:null,settlementFeeCents:null}}}});
  assert.equal(f.elements.get('roundRunningCost').value,'');assert.equal(f.elements.get('settlementFee').value,'');
  f.edit('roundRunningCost','0');f.edit('settlementFee','1.25');await f.click('refreshSettings');
  assert.equal(f.elements.get('roundRunningCost').value,'0');await f.click('saveProviderSettings');
  const body=f.providerRequests.find(r=>r.url.endsWith('/settings')).body;
  assert.deepEqual(body.decisionCosts,{runningCostPerRoundCents:0,settlementFeeCents:1.25});
  const count=f.providerRequests.length;f.edit('roundRunningCost','-1');await f.click('saveProviderSettings');
  assert.equal(f.providerRequests.length,count);assert.match(f.elements.get('providerSettingsStatus').textContent,/Not saved: cost assumptions must be blank or 0 to 1,000,000/);
  assert.equal(f.panelMessages.some(message=>message.type==='AUTO_ARM'),false);
});

test('missing provider prioritizes observations and options shows actual disconnected state',async()=>{
  const f=await harness({panel:true,offlineSnapshot:true});
  assert.equal(f.elements.get('recommendationCard').style.order,'0');
  assert.equal(f.elements.get('yesMaximum').textContent,'—');
  assert.equal(f.elements.get('jevStatus').textContent,'Unavailable');
  const settings=await harness({settings:true,offlineSnapshot:true});
  assert.match(settings.elements.get('sessionState').textContent,/unverified/);
  assert.doesNotMatch(settings.html,/Luna|Demo connected|8\/10|63,800/);
  assert.equal(settings.intervals.length,1);assert.equal(settings.modelTicks(),0);
});

test('a delayed Settings command shows its successful session readback without starting any heartbeat',async()=>{
  const t=Date.parse('2026-11-14T23:34:00Z');
  const f=await harness({settings:true,now:t});f.setNow(t+30000);await f.click('refreshSettings');
  f.elements.get('apiKey').value='offline-fixture-key';await f.click('saveKey');
  assert.match(f.elements.get('sessionState').textContent,/Key configured/);
  assert.match(f.elements.get('jevStatus').textContent,/Stopped/);
  assert.match(f.elements.get('providerChecked').textContent,/23:34:30/);
  f.setNow(t+60000);await f.click('startJev');
  assert.match(f.elements.get('jevStatus').textContent,/Running/);
  assert.match(f.elements.get('providerChecked').textContent,/23:35:00/);
  f.setNow(t+90000);await f.click('stopJev');
  assert.match(f.elements.get('jevStatus').textContent,/Stopped/);
  assert.match(f.elements.get('providerChecked').textContent,/23:35:30/);
  assert.equal(f.panelMessages.some(v=>v.type==='panelTick'),false);assert.equal(f.intervals.length,1);assert.ok(f.panelMessages.some(v=>v.type==='WORKFLOW_STATUS'));
});

test('changing Jev cadence refreshes panel configuration without panel-driven provider requests',async()=>{
  const t=Date.parse('2026-11-14T23:34:00Z');
  const f=await harness({panel:true,now:t,state:estimateFixture().state,providerStatus:{configured:true,running:true,settings:{intervalSeconds:60}}});
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
  f.setNow(t+6000);f.updateProviderSettings({intervalSeconds:5});
  await f.setStorage({logStatus:'Recording'});await f.flush();
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
  assert.equal(f.elements.get('providerInterval').value,5);
  assert.equal(f.panelMessages.some(m=>m.type==='panelTick'),false);
});

test('a newly verified round refreshes panel status without scheduling Jev or starting a paused provider',async()=>{
  const fixture=estimateFixture(),at=Date.parse('2026-11-14T23:44:58Z');
  const f=await harness({panel:true,now:at,state:fixture.state,providerStatus:{configured:true,running:true,settings:{intervalSeconds:60}}});
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
  const o=fixture.state.observation,terms=Market.parseAbout(o.terms.condition.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM')
    .replace(/^If /,'Will the price of Bitcoin be at or above the $63,713.28 target price? If '),'BTC 15 min · 6:45–7:00 PM EST',null);
  const next=pairedObservation({...o,title:'BTC 15 min · 6:45–7:00 PM EST',terms,window:terms.window,observedAt:'2026-11-14T23:45:01Z',
    pairs:o.pairs.map(pair=>({...pair,observedAt:'2026-11-14T23:45:01Z'}))});
  f.setNow(at+3000);await f.setStorage({observation:{...next,terms:null}});f.render();await f.flush();assert.equal(f.modelTicks(),0);
  const verified=PublicRecords.sanitizeObservation(next);
  await f.setStorage({observation:next,spot:spotObservation(next.observedAt),observationBinding:{collectorCommandId:f.state.collectorCommandId,
    eventTabId:f.state.eventTabId,sourceUrl:verified.sourceUrl,roundKey:verified.roundKey}});f.render();await f.flush();assert.equal(f.modelTicks(),0);
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
  assert.equal(f.elements.get('observationDataStatus').textContent,'Waiting for Observer connection');
  await f.click('toggleJev');f.setNow(at+900000);f.render();await f.flush();assert.equal(f.modelTicks(),0);
  assert.equal(f.state.enabled,true);assert.match(f.elements.get('jevStatus').textContent,/Stopped/);
});

function estimateFixture() {
  const now=Date.parse('2026-11-14T23:34:00Z'),o=observation();
  const about="Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  o.terms=Market.parseAbout(about,o.title,null);o.pairs=[{side:'YES',threshold:'63,713.28',condition:'or above',bid:89,ask:90}];
  const spot=spotObservation(o.observedAt),clean=PublicRecords.sanitizeObservation(o);
  const lastForecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',strength:6,probabilityYes:.64,
    roundKey:clean.roundKey,contractFingerprint:PublicRecords.contractFingerprint(clean),inputFingerprint:PublicRecords.marketFingerprint(clean,spot),inputAsOf:o.observedAt,
    inputObservation:{...clean,spotContext:spot},expiresAt:'2026-11-14T23:34:30Z',recommendation:{action:'WAIT',side:null}};
  return {now,state:{enabled:true,observation:clean,spot},providerStatus:{configured:true,running:true,state:'running',lastForecast,
    recommendation:{action:'WAIT',strength:6,limitCents:null}}};
}

test('original targets remain in historical details while current targets clear on expiry and Stop',async()=>{
  const options=estimateFixture(),f=await harness({...options,panel:true});
  assert.equal(f.elements.get('yesMinimum').textContent,'57¢');assert.equal(f.elements.get('yesRecommended').textContent,'58¢');
  assert.equal(f.elements.get('yesMaximum').textContent,'59¢');assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'6/10'+' is informational only'));
  assert.match(f.elements.get('estimateQuote').textContent,/-28¢/);assert.match(f.elements.get('estimateState').textContent,/ask above maximum/);
  await f.setStorage({spot:{...options.state.spot,price:'$63,900.00'}});
  assert.doesNotMatch(f.elements.get('estimateState').textContent,/contract terms changed|inputs changed/);
  assert.equal(f.elements.get('yesMaximum').textContent,'59¢');assert.equal(f.elements.get('recommendationCard').style.order,'0');
  f.setNow(options.now+31000);f.render();assert.match(f.elements.get('estimateState').textContent,/expired/);
  assert.equal(f.elements.get('yesRecommended').textContent,'—');assert.match(f.elements.get('yesHistoricalLimits').textContent,/preferred 58¢/);assert.match(f.elements.get('proposalStatus').textContent,/historical/);
  await f.click('toggleJev');assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('signal').textContent,/Stopped — waiting for Jev/);
  assert.equal(f.elements.get('noMaximum').textContent,'—');assert.equal(f.elements.get('noRecommended').textContent,'—');
  assert.match(f.elements.get('noHistoricalLimits').textContent,/low 10¢, preferred 10¢, maximum 31¢/);
  assert.equal(f.elements.get('noMinimum').textContent,'—');assert.equal(f.html.includes('id="proposalSide"'),false);
});

test('inline Settings uses one panel loop; stopping observations stops Jev and starting Jev restarts observations',async()=>{
  const f=await harness({panel:true,state:{enabled:true},providerStatus:{configured:true,running:true,state:'running',settings:{intervalSeconds:60}}});
  await f.click('openSettings');assert.equal(f.elements.get('summary').hidden,true);
  f.edit('providerInterval','9');await f.click('saveProviderSettings');
  assert.equal(f.providerRequests.at(-1).body.intervalSeconds,9);
  assert.equal(f.intervals.length,1);assert.equal(f.optionsOpened.length,0);
  await f.click('toggleObservations');assert.equal(f.state.enabled,false);
  assert.equal(f.commands.at(-1).active,false);
  assert.equal(f.providerRequests.find(value=>value.url.endsWith('/control')).body.action,'stop');
  const before=f.modelTicks();f.render();await f.flush();assert.equal(f.modelTicks(),before);
  await f.click('toggleJev');assert.equal(f.state.enabled,true);
  assert.equal(f.panelMessages.filter(value=>value.type==='WORKFLOW_START').at(-1).cycleLimit,5);
  assert.equal(f.panelMessages.filter(value=>value.type==='WORKFLOW_START').at(-1).mode,'manual');
});

test('legacy companion receives Stop for both and no provider ticks run while observations are stopped',async()=>{
  const f=await harness({panel:true,legacyCompanion:true,state:{enabled:true},providerStatus:{configured:true,running:true,state:'running'}});
  await f.click('toggleObservations');assert.equal(f.commands.length,1);assert.equal(f.commands[0].active,false);
  assert.match(f.elements.get('observerControlStatus').textContent,/Jev is stopped too/);
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
  assert.match(f.elements.get('jevStatus').textContent,/Stopped/);
  assert.equal(f.html.match(/id="toggleJev"/g).length,1);
  assert.equal(f.html.includes('id="startJev"'),false);
  const ids=[...f.html.matchAll(/id="([^"]+)"/g)].map(match=>match[1]);assert.equal(ids.length,new Set(ids).size);
});

test('prominent overview toggles implement the four explicit observation/Jev transitions',async()=>{
  const f=await harness({panel:true,state:{enabled:false},providerStatus:{configured:true,running:false}});
  assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');
  assert.equal(f.elements.get('toggleObservations').textContent,'Start Observer');
  assert.equal(f.elements.get('recommendationTitle').textContent,'Stopped — waiting for Jev');
  await f.click('toggleObservations');assert.equal(f.state.enabled,true);
  assert.equal(f.providerRequests.some(value=>value.body.action==='start'),false);
  await f.click('toggleJev');assert.equal(f.elements.get('toggleJev').textContent,'Pause Jev recommendations');
  await f.click('toggleJev');assert.equal(f.state.enabled,true);
  assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');
  await f.click('toggleJev');await f.click('toggleObservations');
  assert.equal(f.state.enabled,false);assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');
  assert.equal(f.elements.get('signal').textContent,'Stopped — waiting for Jev');
});

test('Stop Jev cancels a queued Start while leaving observation activation available for history',async()=>{
  const createGate=deferred();const f=await harness({panel:true,createGate,state:{enabled:false},providerStatus:{configured:true}});
  const starting=f.click('toggleJev');await f.flush();
  assert.equal(f.panelMessages.filter(m=>m.type==='OBSERVER_START').length,1);assert.equal(f.elements.get('toggleJev').textContent,'Pause Jev recommendations');
  await f.click('toggleJev');createGate.resolve();await starting;
  assert.equal(f.state.enabled,true);assert.equal(f.providerRequests.some(value=>value.body.action==='start'),false);
});

test('Stop observations prevents a queued Jev Start and incomplete activation from reviving either',async()=>{
  const createGate=deferred();const f=await harness({panel:true,createGate,state:{enabled:false},providerStatus:{configured:true}});
  const starting=f.click('toggleJev');await f.flush();await f.click('stop');
  createGate.resolve();await starting;
  assert.equal(f.state.enabled,false);assert.equal(f.providerRequests.some(value=>value.body.action==='start'),false);
});

test('collector dependency Stop routes an idle reopened panel through acknowledged workflow shutdown',async()=>{
  const {create}=require('../extension/workflow-session.js');
  const provider={configured:true,running:true,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false};
  const events=[];
  const workflow=create({readProvider:async()=>structuredClone(provider),controlProvider:async command=>{
    events.push(command.action);provider.running=false;return structuredClone(provider);
  },pauseActions:async()=>{events.push('native pause');return true;},
  automatic:{status:()=>({state:'disarmed',recoveryPending:false}),disarm:()=>{}}});
  assert.equal(workflow.status().reason,'not_started');
  const f=await harness({panel:true,proposals:true,state:{enabled:false,collectorCommandId:null},workflowSession:workflow,readProvider:async()=>structuredClone(provider)});
  await f.flush();assert.equal(f.modelTicks(),0);
  assert.equal(f.panelMessages.find(value=>value.type==='WORKFLOW_STOP')?.collectorCommandId,null);
  assert.deepEqual(events,['stop','native pause']);
  assert.equal(workflow.status().reason,'source_or_safety_paused');
  assert.equal(f.providerRequests.some(value=>value.url.endsWith('/control')),false);
  assert.equal(f.panelMessages.some(value=>value.type==='privateTicket'&&value.event==='PAUSE'),false);
  assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');
});

test('collector dependency Stop supersession clears only its local provisional flags without pausing native actions',async()=>{
  const gate=deferred(),f=await harness({panel:true,proposals:true,state:{enabled:true,collectorCommandId:1},
    providerStatus:{configured:true,running:true},workflowStatus:{state:'running',mode:'manual'},
    workflowStopReply:async()=>{await gate.promise;return {status:'dependency_stop_superseded'};}});
  f.render();await f.flush();
  assert.match(f.elements.get('workflowStatus').textContent,/Manual running/);
  await f.setStorage({enabled:false});await f.flush();
  await f.setStorage({enabled:true,collectorCommandId:2});
  gate.resolve();await f.flush();
  assert.equal(f.panelMessages.find(value=>value.type==='WORKFLOW_STOP')?.origin,'collector_dependency');
  assert.equal(f.panelMessages.some(value=>value.type==='cancelCapture'||value.type==='privateTicket'&&value.event==='PAUSE'),false);
  assert.equal(f.providerRequests.some(value=>value.url.endsWith('/control')),false);
  assert.doesNotMatch(f.elements.get('workflowControlResult').textContent,/Stop is unconfirmed|Run stopped/);
  assert.equal(f.elements.get('toggleJev').textContent,'Pause Jev recommendations');
  f.render();await f.flush();
  assert.match(f.elements.get('workflowStatus').textContent,/Manual running/);
});

test('a late Start response cannot undo the overview Stop button',async()=>{
  const providerStartGate=deferred(),f=await harness({panel:true,providerStartGate,state:{enabled:true},providerStatus:{configured:true}});
  const starting=f.click('toggleJev');await f.flush();await f.click('toggleJev');
  providerStartGate.resolve();await starting;
  assert.equal(f.elements.get('signal').textContent,'Stopped — waiting for Jev');
  assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');assert.equal(f.state.enabled,true);
});

test('an unconfirmed Stop never claims success or resumes model requests from a stale running readback',async()=>{
  const f=await harness({panel:true,failedControls:true,state:{enabled:true},providerStatus:{configured:true,running:true}});
  await f.click('toggleJev');await f.setStorage({logStatus:'Recording'});await f.flush();
  assert.equal(f.elements.get('recommendationTitle').textContent,'Stop not confirmed');
  assert.match(f.elements.get('signal').textContent,/new requests are blocked/);
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
});

test('failed collector, direct and workflow Stop transports leave observer text unconfirmed',async()=>{
  const f=await harness({panel:true,failedControls:true,failedCollector:true,failedWorkflowStop:true,
    state:{enabled:true},providerStatus:{configured:true,running:true}});
  await f.click('toggleObservations');await f.flush();await f.flush();
  assert.equal(f.state.enabled,false);assert.equal(f.modelTicks(),0);
  assert.match(f.elements.get('observerControlStatus').textContent,/Jev stop is unconfirmed/);
  assert.doesNotMatch(f.elements.get('observerControlStatus').textContent,/Jev is stopped too/);
});

test('a new Start after canceled activation starts fresh rather than reusing the canceled task',async()=>{
  const createGate=deferred(),f=await harness({panel:true,createGate,state:{enabled:false},providerStatus:{configured:true}});
  const first=f.click('toggleJev');await f.flush();await f.click('stop');
  const newest=f.click('toggleJev');await f.flush();createGate.resolve();await Promise.all([first,newest]);
  assert.equal(f.state.enabled,true);assert.equal(f.panelMessages.filter(value=>value.type==='WORKFLOW_START').length,1);
  assert.equal(f.providerRequests.filter(value=>value.body.action==='start').length,0);
  assert.equal(f.elements.get('toggleJev').textContent,'Pause Jev recommendations');
});

test('a later observation Stop cancels a fresh Start waiting for an earlier canceled activation',async()=>{
  const createGate=deferred(),f=await harness({panel:true,createGate,state:{enabled:false},providerStatus:{configured:true}});
  const first=f.click('toggleJev');await f.flush();await f.click('stop');
  const newest=f.click('toggleJev');await f.flush();await f.click('stop');
  createGate.resolve();await Promise.all([first,newest]);
  assert.equal(f.state.enabled,false);assert.equal(f.providerRequests.some(value=>value.body.action==='start'),false);
});

test('pending Stop transports never turn optimistic intent into a confirmed stopped state',async()=>{
  const providerStopGate=deferred(),collectorStopGate=deferred();
  const f=await harness({panel:true,providerStopGate,collectorStopGate,state:{enabled:true},providerStatus:{configured:true,running:true}});
  const stopping=f.click('toggleObservations');await f.flush();
  assert.equal(f.elements.get('recommendationTitle').textContent,'Stopping Jev…');
  assert.match(f.elements.get('observerControlStatus').textContent,/Jev stop is unconfirmed/);
  assert.doesNotMatch(f.elements.get('observerControlStatus').textContent,/Jev is stopped too/);
  f.render();await f.flush();assert.equal(f.modelTicks(),0);
  providerStopGate.resolve();collectorStopGate.resolve();await stopping;
  assert.equal(f.elements.get('recommendationTitle').textContent,'Stopped — waiting for Jev');
  assert.match(f.elements.get('observerControlStatus').textContent,/Jev is stopped too/);
});

test('stale actual quotes retain their captured values and independent ages',async()=>{
  const fixture=estimateFixture(),now=fixture.now;
  const previous={...fixture.state.observation,observedAt:new Date(now-10000).toISOString(),pairs:[{side:'NO',threshold:'63,713.28',condition:'or above',bid:65,ask:66}]};
  const combined=PublicRecords.mergeObservations(previous,fixture.state.observation);
  const f=await harness({panel:true,now,state:{...fixture.state,observation:combined}});
  assert.equal(f.elements.get('yesAsk').textContent,'90¢');assert.equal(f.elements.get('noAsk').textContent,'66¢');
  assert.match(f.elements.get('noQuoteStatus').textContent,/Quote capture stale · 10s old/);
  assert.match(f.elements.get('yesQuoteStatus').textContent,/fresh · 0s old/);
  assert.equal(f.state.observation.pairs.find(q=>q.side==='NO').ask,66);
  assert.equal(f.state.observation.pairs.find(q=>q.side==='NO').observedAt,new Date(now-10000).toISOString());
  f.setNow(now+31000);f.render();await f.flush();
  assert.match(f.elements.get('noQuoteStatus').textContent,/stale · 41s old/);
  assert.equal(f.elements.get('noAsk').textContent,'66¢');
  assert.match(f.elements.get('quoteContextStatus').textContent,/companion needs an update/);
});

test('current actual quote cells age at five seconds without replacement by the opposite side',async()=>{
  const fixture=estimateFixture(),now=fixture.now;
  const previous={...fixture.state.observation,observedAt:new Date(now-4999).toISOString(),pairs:[{side:'NO',threshold:'63,713.28',condition:'or above',bid:65,ask:66}]};
  const combined=PublicRecords.mergeObservations(previous,fixture.state.observation),f=await harness({...fixture,panel:true,state:{...fixture.state,observation:combined}});
  assert.equal(f.elements.get('noAsk').textContent,'66¢');assert.match(f.elements.get('noQuoteStatus').textContent,/fresh/);
  const originalTarget=f.elements.get('noRecommended').textContent;
  f.setNow(now+1);f.render();await f.flush();assert.equal(f.elements.get('noAsk').textContent,'66¢');
  assert.match(f.elements.get('noQuoteStatus').textContent,/Quote capture stale · 5s old/);
  f.setNow(now+1000);
  await f.setStorage({observation:{...combined,observedAt:new Date(now+1000).toISOString(),pairs:combined.pairs.map(q=>q.side==='YES'?{...q,bid:20,ask:21,observedAt:new Date(now+1000).toISOString()}:q)}});
  assert.equal(f.elements.get('noAsk').textContent,'66¢');assert.equal(f.elements.get('noRecommended').textContent,originalTarget);
  assert.equal(f.state.observation.pairs.find(q=>q.side==='NO').ask,66);
  assert.equal(f.state.observation.pairs.find(q=>q.side==='NO').observedAt,new Date(now-4999).toISOString());
});

test('passive panel refresh never waits on the former collection bridge or dispatches provider ticks',async()=>{
  const f=await harness({panel:true,state:{enabled:true}});
  const initial=f.snapshotReads.length;
  for(let i=0;i<3;i++){f.render();await f.flush();}
  assert.equal(f.snapshotReads.length,initial+3);
  assert.equal(f.panelMessages.some(m=>m.type==='panelTick'),false);
  assert.equal(f.fireTimeout(4500),false);assert.equal(f.modelTicks(),0);
});

test('pending overview observation actions ignore repeated toggles and preserve recovery attempts on restart',async()=>{
  const createGate=deferred(),recovery={reloads:2,lastReloadAt:123,controlAttempted:true};
  const f=await harness({panel:true,createGate,state:{enabled:false,collectorRecovery:recovery}});
  const starting=f.click('toggleObservations');await f.flush();
  assert.equal(f.elements.get('toggleObservations').disabled,true);
  assert.equal(f.elements.get('toggleObservations').textContent,'Start Observer');
  await f.click('toggleObservations');assert.equal(f.commands.some(command=>!command.active),false);
  createGate.resolve();await starting;
  assert.equal(f.state.enabled,true);assert.deepEqual(f.state.collectorRecovery,recovery);
  assert.equal(f.elements.get('toggleObservations').textContent,'Stop Observer');
  assert.equal(f.elements.get('toggleObservations').disabled,false);
  assert.equal(f.html.includes('id="activate"'),false);assert.equal(f.html.includes('id="pauseObserver"'),false);
});

test('resume finds the current market before accepting a cached recommendation or calling Jev',async()=>{
  const fixture=estimateFixture();fixture.state.enabled=false;
  const f=await harness({panel:true,...fixture});
  await f.click('toggleJev');f.render();await f.flush();
  await f.setStorage({observerConnection:observerHealthConnection(fixture.now)});
  assert.equal(f.elements.get('observationDataStatus').textContent,'Finding current market');
  assert.equal(f.elements.get('recommendationTitle').textContent,'Finding current market');
  assert.equal(f.modelTicks(),0);
  const observed=PublicRecords.sanitizeObservation(f.state.observation);
  await f.setStorage({collectorReadyCommandId:f.state.collectorCommandId,observationBinding:{collectorCommandId:f.state.collectorCommandId,
    eventTabId:f.state.eventTabId,sourceUrl:observed.sourceUrl,roundKey:observed.roundKey}});f.render();await f.flush();
  assert.equal(f.modelTicks(),0);
  assert.notEqual(f.elements.get('observationDataStatus').textContent,'Finding current market');
  await f.click('toggleObservations');assert.equal(f.state.enabled,false);
});

function withManualMinimum(fixture,minRating){
  fixture.state.workflowPreferences={mode:'manual',limits:{minRating}};
  return fixture;
}
function qualifyingCandidate(side) {
  return candidateFixture(side,side==='YES'?{bid:32,ask:34}:{bid:66,ask:68});
}
function candidateFixture(side,{bid=40,ask=45}={}) {
  const f=estimateFixture(),o=f.state.observation;
  o.selectedSide=null;o.pairs=[{side:'YES',threshold:'63,713.28',condition:'or above',bid,ask},
    {side:'NO',threshold:'63,713.28',condition:'or above',bid:100-ask,ask:100-bid}];
  const clean=PublicRecords.sanitizeObservation(o),rec={action:'BUY '+side,side,strength:8};
  Object.assign(f.providerStatus.lastForecast,{modelAction:side,strength:8,probabilityYes:side==='YES'?.64:.1,
    inputObservation:{...clean,spotContext:f.state.spot},inputFingerprint:PublicRecords.marketFingerprint(clean,f.state.spot),recommendation:rec});
  f.providerStatus.recommendation=rec;return f;
}
function withVerifiedBook(observation,instrumentId='22222222-2222-4222-8222-222222222222'){
  const {observedAt:at,sourceUrl}=observation;
  const roundKey=Market.roundKey(observation.window,observation.terms.threshold,sourceUrl);
  const quoteEvidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',instrumentId,
    symbol:'KXBTC15M-SYNTHETIC',sourceUrl,roundKey,sourceUpdatedAt:at,receivedAt:at,validatedAt:at,metadataReceivedAt:at,identityVerifiedAt:at};
  return {...observation,exchangeContractId:instrumentId,pairs:observation.pairs.map(pair=>({...pair,observedAt:at,provenance:'companion-public-book',quoteEvidence}))};
}
function bindCandidateBook(fixture){
  const observation=fixture.state.observation=withVerifiedBook(fixture.state.observation);
  fixture.providerStatus.lastForecast.inputObservation={...observation,spotContext:fixture.state.spot};
  return observation;
}
async function advancePublicCandidate(f,fixture,at,{strength=7,bid=30,observation=fixture.state.observation,commandId=f.state.collectorCommandId}={}){
  const spot=spotObservation(at,'$63,810.00'),current=PublicRecords.sanitizeObservation(pairedObservation({...observation,observedAt:at,
    pairs:observation.pairs.map(pair=>({...pair,observedAt:at,...(pair.side==='YES'?{bid,ask:bid+2}:{bid:98-bid,ask:100-bid})}))}));
  const recommendation={action:'BUY YES',side:'YES',strength};
  const lastForecast={...fixture.providerStatus.lastForecast,strength,probabilityYes:.72,inputAsOf:at,expiresAt:new Date(Date.parse(at)+30000).toISOString(),
    roundKey:current.roundKey,contractFingerprint:PublicRecords.contractFingerprint(current),inputObservation:{...current,spotContext:spot},
    inputFingerprint:PublicRecords.marketFingerprint(current,spot),recommendation};
  f.setNow(Date.parse(at));
  await f.setStorage({observation:current,spot,collectorCommandId:commandId,collectorReadyCommandId:commandId,
    observationBinding:{collectorCommandId:commandId,eventTabId:f.state.eventTabId,sourceUrl:current.sourceUrl,roundKey:current.roundKey}});
  f.updateProvider({lastForecast,recommendation});f.render();await f.flush();
  return current;
}
function assertPassivePanel(f){
  assert.equal(f.modelTicks(),0);assert.equal(f.providerRequests.length,0);
  assert.equal(f.panelMessages.some(message=>message.type==='AUTO_ARM'||['PREPARE','COMMIT','UPDATE'].includes(message.event)),false);
}
for(const side of ['YES','NO'])test(`M3 qualifying ${side} click proceeds while a passive READ is pending`,async()=>{
  const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');
  const gate=deferred();options.readGate=gate;f.render();await f.flush();
  const before=f.panelMessages.length;options.readGate=null;
  try{
    await f.setStorage({logStatus:'Synthetic public refresh while private READ is pending'});await f.flush();
    assert.equal(f.elements.get(side.toLowerCase()+'SelectBUY').disabled,false,'a pending passive READ must not disable a fresh eligible initial BUY');
    await f.click(side.toLowerCase()+'SelectBUY');
    const explicit=f.panelMessages.slice(before).filter(m=>m.type==='privateTicket');
    assert.deepEqual(explicit.map(m=>m.event),['PAUSE','READ','PREPARE','COMMIT']);
    assert.equal(explicit[2].proposal.side,side);assert.equal(explicit[2].proposal.quantity,1);
    assert.equal(explicit[3].reviewId,'fixture-review');
    assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED.*order pending/);
  }finally{gate.resolve();await f.flush();}
});

test('M3 passive READ coalesces and public polling continues without preparing or submitting',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');const gate=deferred();options.readGate=gate;
  const initial=f.snapshotReads.length;
  for(let i=0;i<3;i++){
    f.setNow(fixture.now+i*500);f.render();await f.flush();
    assert.equal(f.elements.get('yesSelectBUY').disabled,false);
    assert.equal(f.panelMessages.filter(m=>m.event==='READ').length,2);
    assert.equal(f.snapshotReads.length,initial+i+1);
  }
  assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT','UPDATE'].includes(m.event)),false);
  gate.resolve();await f.flush();options.readGate=null;await f.click('yesSelectBUY');
  assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED.*order pending/);
});
for(const kind of ['missing','stale','unknown'])test(`M3 pending READ cannot bypass ${kind} cached private evidence`,async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture),options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot};
  if(kind==='stale')snapshot.observedAt=new Date(fixture.now-5000).toISOString();
  if(kind==='unknown'){snapshot.position={state:'unknown'};snapshot.orders={state:'unknown'};}
  const f=await harness(options);if(kind!=='missing')await f.click('checkTicket');
  const gate=deferred();options.readGate=gate;f.render();await f.flush();
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  const before=f.panelMessages.length;await f.click('yesSelectBUY');
  assert.equal(f.panelMessages.slice(before).some(m=>['PAUSE','PREPARE','COMMIT'].includes(m.event)),false);
  gate.resolve();await f.flush();
});
test('M3 explicit BUY requires its own fresh private verification after superseding a passive READ',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');const gate=deferred();options.readGate=gate;f.render();await f.flush();
  options.readGate=null;options.privateSnapshot={...options.privateSnapshot,position:{state:'unknown'},orders:{state:'unknown'}};
  await f.click('yesSelectBUY');gate.resolve();await f.flush();
  assert.equal(f.panelMessages.filter(m=>m.event==='READ').length,3);
  assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  assert.match(f.elements.get('positionStatus').textContent,/unknown/);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
});
for(const phase of ['PREPARING','SUBMITTING'])test(`M3 late passive READ cannot overwrite or unlock ${phase}`,async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');const read=deferred(),mutation=deferred();
  options.readGate=read;options.readReply={snapshot:{...options.privateSnapshot,position:{state:'unknown'},orders:{state:'unknown'}},status:{kind:'OFF'},order:{kind:'IDLE'}};
  f.render();await f.flush();options.readGate=null;options.readReply=null;options[phase==='PREPARING'?'prepareGate':'commitGate']=mutation;
  const selected=f.click('yesSelectBUY');await f.flush();assert.match(f.elements.get('manualOrderStatus').textContent,new RegExp(phase));
  read.resolve();await f.flush();await f.setStorage({logStatus:'Synthetic public refresh after late private reply'});await f.flush();
  assert.match(f.elements.get('manualOrderStatus').textContent,new RegExp(phase));
  assert.doesNotMatch(f.elements.get('positionStatus').textContent,/position or relevant order state unknown/);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');await f.click('submitManualOrder');
  assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,phase==='SUBMITTING'?1:0);
  mutation.resolve();await selected;assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED.*order pending/);
});
for(const failure of ['timeout','missing snapshot','stale snapshot','wrong binding','UNKNOWN status','UNKNOWN order'])test(`M3 explicit verification ${failure} cannot reuse the cached private snapshot`,async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture),options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot};
  const f=await harness(options);await f.click('checkTicket');const passive=deferred();options.readGate=passive;f.render();await f.flush();
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  const fresh=deferred();options.readGate=failure==='timeout'?fresh:null;
  const response={snapshot:structuredClone(snapshot),status:{kind:'PAUSED'},order:{kind:'PAUSED'}};
  if(failure==='missing snapshot')delete response.snapshot;
  if(failure==='stale snapshot')response.snapshot.observedAt=new Date(fixture.now-5000).toISOString();
  if(failure==='wrong binding')response.snapshot.binding={...response.snapshot.binding,collectorCommandId:2};
  if(failure==='UNKNOWN status')response.status={kind:'UNKNOWN',reason:'synthetic_read_uncertain'};
  if(failure==='UNKNOWN order')response.order={kind:'UNKNOWN',reason:'synthetic_read_uncertain'};
  options.privateReplies={READ:response};const selected=f.click('yesSelectBUY');await f.flush();
  if(failure==='timeout'){assert.equal(f.fireTimeout(3000),true);assert.equal(f.fireTimeout(3000),true);}
  await selected;passive.resolve();fresh.resolve();await f.flush();
  assert.equal(f.panelMessages.filter(m=>m.event==='READ').length,3,'explicit click performed its own verification');
  assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  if(['timeout','missing snapshot','UNKNOWN status','UNKNOWN order'].includes(failure))assert.match(f.elements.get('manualOrderStatus').textContent,/UNKNOWN/);
});
for(const stop of ['workflow Stop','Jev pause','disconnect','source recovery','collector','source URL','round','entry hold','shared entry generation'])test(`M3 ${stop} wins while explicit preparation supersedes a pending READ`,async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');const read=deferred(),prepare=deferred();
  options.readGate=read;f.render();await f.flush();options.readGate=null;options.prepareGate=prepare;
  const selected=f.click('yesSelectBUY');await f.flush();assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);
  if(stop==='workflow Stop')await f.click('workflowStop');
  if(stop==='Jev pause')await f.click('toggleJev');
  if(stop==='disconnect')await f.click('disconnectJev');
  if(stop==='source recovery'){f.updateProvider({safety:{state:'syncing',ready:false,acquisitionGrace:true}});f.render();await f.flush();}
  if(stop==='collector')await f.setStorage({collectorCommandId:fixture.state.collectorCommandId+1});
  if(stop==='source URL')await f.setStorage({observation:{...fixture.state.observation,sourceUrl:'https://robinhood.com/events/other-synthetic-event'}});
  if(stop==='round'){
    const previous=fixture.state.observation,title='BTC 15 min · 6:45–7:00 PM EST';
    const about=previous.terms.condition.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM')
      .replace(/^If /,'Will the price of Bitcoin be at or above the $63,713.28 target price? If ');
    const terms=Market.parseAbout(about,title,null);
    await advancePublicCandidate(f,fixture,'2026-11-14T23:45:01.000Z',{observation:{...previous,title,terms,window:terms.window},commandId:1});
  }
  if(stop==='entry hold')await f.click('holdResearchEntry');
  if(stop==='shared entry generation')await f.setStorage({researchEntryAuthority:{instance:'fixture-entry',epoch:1,roundKey:fixture.state.observation.roundKey,blocked:true}});
  read.resolve();prepare.resolve();await selected;await f.flush();
  assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'),false);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
});
test('M3 explicit PAUSE owns the lock until its own completion after an older preparation ends',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');const prepare=deferred();options.prepareGate=prepare;
  const selected=f.click('yesSelectBUY');await f.flush();const pause=deferred();options.pauseGate=pause;
  const paused=f.click('pauseLiveSync');prepare.resolve();await selected;await f.flush();
  assert.equal(f.elements.get('yesSelectBUY').disabled,true,'old mutation cleanup must not release pending PAUSE');
  const count=f.panelMessages.filter(m=>m.event==='PREPARE').length;await f.click('yesSelectBUY');await f.click('submitManualOrder');
  assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,count);assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'),false);
  pause.resolve();await paused;options.pauseGate=null;options.prepareGate=null;
  assert.match(f.elements.get('manualOrderStatus').textContent,/PAUSED/);
  await f.click('yesSelectBUY');assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
  assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED/);
});
test('M3 UPDATE is exclusive and a superseding PAUSE rejects its late reply',async()=>{
  const fixture=candidateFixture('YES',{bid:35,ask:36}),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
    commitOutcome:{kind:'IDLE',noClickConfirmed:true,review:{...separateBuyReview(fixture,privateFixture(fixture)),id:'fixture-review'}}};
  const f=await harness(options);await f.click('checkTicket');await f.click('yesSelectBUY');
  const update=deferred();options.updateGate=update;options.readReply={snapshot:options.privateSnapshot,status:{kind:'ARMED'},order:{kind:'IDLE'}};
  const refreshing=f.click('checkTicket');await f.flush();
  assert.equal(f.panelMessages.filter(m=>m.event==='UPDATE').length,1);assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  const count=f.panelMessages.filter(m=>m.event==='PREPARE').length;await f.click('yesSelectBUY');assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,count);
  const pause=deferred();options.pauseGate=pause;const pausing=f.click('cancelManualReview');
  update.resolve();await refreshing;await f.flush();assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  pause.resolve();await pausing;options.pauseGate=null;options.updateGate=null;options.readReply=null;
  assert.match(f.elements.get('manualOrderStatus').textContent,/PAUSED/);
  options.reviewId='second-review';
  options.commitOutcome=null;
  await f.click('yesSelectBUY');assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,2);
  assert.deepEqual(f.panelMessages.filter(m=>m.event==='COMMIT').map(m=>m.reviewId),['fixture-review','second-review']);
});

test('M3 separate Submit needs REVIEW_READY and ignores an older READ while committing',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture),commit=deferred();
  const review=separateBuyReview(fixture,snapshot);
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,privateOrder:{kind:'REVIEW_READY',review},commitGate:commit};
  const f=await harness(options);await f.click('submitManualOrder');assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'),false);
  await f.click('checkTicket');const read=deferred();options.readGate=read;options.readReply={snapshot,status:{kind:'OFF'},order:{kind:'IDLE'}};
  f.render();await f.flush();
  options.readGate=null;options.readReply=null;
  const submitting=f.click('submitManualOrder');await f.flush();
  assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTING/);read.resolve();await f.flush();
  assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTING/);assert.equal(f.elements.get('submitManualOrder').disabled,true);
  await f.click('submitManualOrder');assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
  assert.equal(f.panelMessages.find(m=>m.event==='COMMIT').reviewId,'separate-synthetic-review');
  commit.resolve();await submitting;assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED/);
});
test('M3 cancellation and its late cleanup cannot release a newer explicit PAUSE owner',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture),cancel=deferred();
  snapshot.orders.items=[{id:'synthetic-order',side:'YES',action:'BUY',status:'PENDING',quantity:1}];
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,orderList:true,cancelGate:cancel,
    privateReplies:{PREPARE_CANCEL:{snapshot,status:{kind:'PAUSED'},order:{kind:'REVIEW_READY',review:{id:'cancel-review',action:'CANCEL',side:'YES',quantity:1,limitCents:50,feesCents:0,binding:snapshot.binding}}}}};
  const f=await harness(options);await f.click('checkTicket');const canceling=f.cancelOrder();await f.flush();
  assert.equal(f.panelMessages.find(m=>m.event==='PREPARE_CANCEL').orderId,'synthetic-order');
  const pause=deferred();options.pauseGate=pause;const pausing=f.click('pauseLiveSync');cancel.resolve();await canceling;await f.flush();
  assert.equal(f.elements.get('openOrderList').children[0].children.find(child=>child.tagName==='BUTTON').disabled,true);
  await f.cancelOrder();await f.click('submitManualOrder');
  assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE_CANCEL').length,1);assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'),false);
  pause.resolve();await pausing;assert.match(f.elements.get('manualOrderStatus').textContent,/PAUSED/);
});
test('M3 late first PAUSE cannot release or overwrite a second pending PAUSE',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');const first=deferred(),second=deferred();
  options.pauseGate=first;const older=f.click('pauseLiveSync');options.pauseGate=second;const newer=f.click('cancelManualReview');
  first.resolve();await older;assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  await f.click('yesSelectBUY');assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'),false);
  second.resolve();await newer;options.pauseGate=null;await f.click('yesSelectBUY');
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED/);
});
test('M3 late separate Submit completion cannot release the superseding PAUSE lock',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture),commit=deferred();
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,commitGate:commit,
    privateOrder:{kind:'REVIEW_READY',review:separateBuyReview(fixture,snapshot)}};
  const f=await harness(options);await f.click('checkTicket');const submitting=f.click('submitManualOrder');await f.flush();
  const pause=deferred();options.pauseGate=pause;options.privateReplies={PAUSE:{snapshot,status:{kind:'PAUSED'},order:{kind:'PAUSED'}}};
  const pausing=f.click('pauseLiveSync');commit.resolve();await submitting;
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');await f.click('submitManualOrder');
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'),false);
  pause.resolve();await pausing;assert.match(f.elements.get('manualOrderStatus').textContent,/PAUSED/);
});
for(const revocation of ['Jev pause','disconnect','workflow Stop','entry hold','collector','source recovery'])test(`M3 later READ cannot UPDATE a selection after ${revocation}`,async()=>{
  const fixture=candidateFixture('YES'),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),commitOutcome:{kind:'IDLE'}};
  const f=await harness(options);await f.click('checkTicket');await f.click('yesSelectBUY');
  if(revocation==='Jev pause')await f.click('toggleJev');
  if(revocation==='disconnect')await f.click('disconnectJev');
  if(revocation==='workflow Stop')await f.click('workflowStop');
  if(revocation==='entry hold')await f.click('holdResearchEntry');
  if(revocation==='collector')await f.setStorage({collectorCommandId:fixture.state.collectorCommandId+1});
  if(revocation==='source recovery'){f.updateProvider({safety:{state:'syncing',ready:false,acquisitionGrace:true}});f.render();await f.flush();}
  options.readReply={snapshot:options.privateSnapshot,status:{kind:'ARMED'},order:{kind:'IDLE'}};
  const before=f.panelMessages.length;await f.click('checkTicket');
  assert.equal(f.panelMessages.slice(before).filter(m=>m.event==='READ').length,1);
  assert.equal(f.panelMessages.slice(before).some(m=>['UPDATE','PREPARE','COMMIT'].includes(m.event)),false);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
});

test('delayed private READ leaves each public forecast refresh live through the three-second timeout',async()=>{
  const fixture=candidateFixture('YES'),readGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),readGate,workflowStatus:{limits:{minRating:1}}});
  f.render();await f.flush();const initialReads=f.snapshotReads.length;
  assert.equal(f.panelMessages.filter(message=>message.event==='READ').length,1);
  for(let second=1;second<=3;second++){
    const at=new Date(fixture.now+second*1000).toISOString();
    await advancePublicCandidate(f,fixture,at,{strength:6+second,bid:29+second});
    assert.equal(f.snapshotReads.length,initialReads+second,'public status refresh must not wait for the private READ');
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+`${6+second}/10`+' is informational only'));
    assert.equal(f.elements.get('yesRecommended').textContent,`${31+second}¢`);
    assert.match(f.elements.get('lastSuccess').textContent,new RegExp(at.replace('.000Z','')));
    assert.equal(f.elements.get('yesSelectBUY').disabled,true,'pending private verification still blocks actions');
    assert.equal(f.panelMessages.filter(message=>message.event==='READ').length,1,'coalesce private reads while one is pending');
  }
  assert.equal(f.fireTimeout(3000),true);await f.flush();
  assert.match(f.elements.get('liveSyncStatus').textContent,/UNKNOWN.*ticket timeout stop unconfirmed/);
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'9/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'34¢');
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  readGate.resolve();await f.flush();
  assert.match(f.elements.get('liveSyncStatus').textContent,/UNKNOWN/,'a response after timeout cannot restore private authority');
  assertPassivePanel(f);
});
test('delayed private READ resolution preserves the latest forecast without overlapping reads or submitting',async()=>{
  const fixture=candidateFixture('YES'),readGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),readGate,workflowStatus:{limits:{minRating:1}}});
  f.render();await f.flush();
  await advancePublicCandidate(f,fixture,'2026-11-14T23:34:01.000Z');
  await advancePublicCandidate(f,fixture,'2026-11-14T23:34:02.000Z',{strength:9,bid:31});
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'9/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'33¢');
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assert.equal(f.panelMessages.filter(message=>message.event==='READ').length,1);
  readGate.resolve();await f.flush();
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'9/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'33¢');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false,'a resolved current private read can restore an eligible manual action');
  assert.equal(f.fireTimeout(3000),false);
  assertPassivePanel(f);
});
test('public polling stays fresh when a private READ resolves within its timeout after slower public requests',async()=>{
  const fixture=candidateFixture('YES'),readGate=deferred(),providerStatusGate=deferred(),entryGate=deferred();
  const options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),readGate,workflowStatus:{limits:{minRating:1}}};
  const f=await harness(options),initialReads=f.snapshotReads.length;
  options.providerStatusGate=providerStatusGate;options.entryGate=entryGate;
  f.render();await f.flush();assert.equal(f.snapshotReads.length,initialReads+1);
  f.setNow(fixture.now+1000);providerStatusGate.resolve();await f.flush();
  assert.equal(f.panelMessages.filter(message=>message.event==='READ').length,0);
  f.setNow(fixture.now+1500);entryGate.resolve();await f.flush();
  assert.equal(f.panelMessages.filter(message=>message.event==='READ').length,1);
  for(let second=2;second<=4;second++){
    await advancePublicCandidate(f,fixture,new Date(fixture.now+second*1000).toISOString(),{strength:9,bid:32});
    assert.equal(f.snapshotReads.length,initialReads+second,'a READ pending for less than three seconds cannot starve public polling');
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'9/10'+' is informational only'));
    assert.equal(f.elements.get('yesRecommended').textContent,'34¢');
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  }
  f.setNow(fixture.now+4200);readGate.resolve();await f.flush();
  assert.equal(f.fireTimeout(3000),false,'the READ resolved after 2700ms, before its production timeout');
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'9/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'34¢');
  assertPassivePanel(f);
});
test('a pending public capture cannot hold the panel status refresh lock or duplicate captures',async()=>{
  const fixture=candidateFixture('YES'),captureGate=deferred();
  fixture.providerStatus.settings={screenshotEnabled:true};fixture.providerStatus.screenshot={requested:true,available:false};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),captureGate});
  f.render();await f.flush();const initialReads=f.snapshotReads.length;
  assert.equal(f.panelMessages.filter(message=>message.type==='captureFallback').length,1);
  for(let second=1;second<=3;second++){
    await advancePublicCandidate(f,fixture,new Date(fixture.now+second*1000).toISOString(),{strength:9,bid:52});
    assert.equal(f.snapshotReads.length,initialReads+second,'an unresolved optional capture cannot starve public polling');
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'9/10'+' is informational only'));
    assert.equal(f.elements.get('yesRecommended').textContent,'54¢');
    assert.equal(f.panelMessages.filter(message=>message.type==='captureFallback').length,1);
  }
  captureGate.resolve();await f.flush();
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'9/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'54¢');
  assertPassivePanel(f);
});
test('late private READ after Stop cannot restore the stopped run or authorize actions',async()=>{
  const fixture=candidateFixture('YES'),readGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),readGate,workflowStatus:{limits:{minRating:1}}});
  f.render();await f.flush();await f.click('workflowStop');
  await advancePublicCandidate(f,fixture,'2026-11-14T23:34:01.000Z');
  readGate.resolve();await f.flush();
  assert.match(f.elements.get('workflowControlResult').textContent,/Run stopped/);
  assert.match(f.elements.get('positionStatus').textContent,/position or relevant order state unknown/);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assert.equal(f.panelMessages.filter(message=>message.type==='WORKFLOW_START').length,0);
  assertPassivePanel(f);
});
for(const change of ['collector command','market rollover'])test(`late private READ from the previous ${change} cannot authorize the current forecast`,async()=>{
  const fixture=candidateFixture('YES'),readGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),readGate,workflowStatus:{limits:{minRating:1}}});
  f.render();await f.flush();let observation=fixture.state.observation,at='2026-11-14T23:34:01.000Z',commandId=2;
  if(change==='market rollover'){
    const title='BTC 15 min · 6:45–7:00 PM EST',about=observation.terms.condition.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM')
      .replace(/^If /,'Will the price of Bitcoin be at or above the $63,713.28 target price? If ');
    const terms=Market.parseAbout(about,title,null);observation={...observation,title,terms,window:terms.window};
    at='2026-11-14T23:45:01.000Z';commandId=1;
  }
  await advancePublicCandidate(f,fixture,at,{observation,commandId});
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'7/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'32¢');
  readGate.resolve();await f.flush();
  assert.match(f.elements.get('positionStatus').textContent,/position or relevant order state unknown/);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assertPassivePanel(f);
});
test('provider refresh updates prediction cards and gates through waiting, new forecasts and rollover',async()=>{
  const fixture=candidateFixture('YES');
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStatus:{limits:{minRating:1}}});
  await f.click('checkTicket');
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'8/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'45¢');
  assert.equal(f.elements.get('yesMaximum').textContent,'59¢');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  assert.match(f.elements.get('lastSuccess').textContent,/2026-11-14T23:34:00/);

  f.setNow(fixture.now+1000);
  f.updateProvider({state:'waiting_for_current_data',contextStatus:{status:'unavailable',reason:'context_budget_exceeded'},lastForecast:null,recommendation:null});
  f.render();await f.flush();
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
  for(const id of ['yesMinimum','yesRecommended','yesMaximum'])assert.equal(f.elements.get(id).textContent,'—');
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assert.equal(f.elements.get('lastSuccess').textContent,'No successful forecast yet');

  const at='2026-11-14T23:34:02.000Z',spot=spotObservation(at,'$63,810.00');
  const fresh=PublicRecords.sanitizeObservation(pairedObservation({...fixture.state.observation,observedAt:at,
    pairs:fixture.state.observation.pairs.map(pair=>({...pair,observedAt:at,...(pair.side==='YES'?{bid:50,ask:52}:{})}))}));
  const recommendation={action:'BUY YES',side:'YES',strength:7};
  const forecast={...fixture.providerStatus.lastForecast,strength:7,probabilityYes:.72,inputAsOf:at,expiresAt:'2026-11-14T23:34:32.000Z',
    inputObservation:{...fresh,spotContext:spot},inputFingerprint:PublicRecords.marketFingerprint(fresh,spot),recommendation};
  f.setNow(fixture.now+2000);
  await f.setStorage({observation:fresh,spot});
  f.updateProvider({state:'running',contextStatus:{status:'ready',reason:null},lastForecast:forecast,recommendation});f.render();await f.flush();
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'7/10'+' is informational only'));
  assert.equal(f.elements.get('yesRecommended').textContent,'52¢');
  assert.equal(f.elements.get('yesMaximum').textContent,'67¢');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  assert.match(f.elements.get('lastSuccess').textContent,/2026-11-14T23:34:02/);
  assert.match(f.elements.get('forecastDetails').textContent,/pYES 0\.72/);

  const title='BTC 15 min · 6:45–7:00 PM EST',nextAt='2026-11-14T23:45:01.000Z';
  const about=fresh.terms.condition.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM')
    .replace(/^If /,'Will the price of Bitcoin be at or above the $63,713.28 target price? If ');
  const terms=Market.parseAbout(about,title,null),next=PublicRecords.sanitizeObservation(pairedObservation({...fresh,title,terms,
    window:terms.window,observedAt:nextAt,pairs:fresh.pairs.map(pair=>({...pair,observedAt:nextAt}))}));
  f.setNow(Date.parse(nextAt));
  await f.setStorage({observation:next,spot:spotObservation(nextAt),observationBinding:{collectorCommandId:f.state.collectorCommandId,
    eventTabId:f.state.eventTabId,sourceUrl:next.sourceUrl,roundKey:next.roundKey}});
  f.render();await f.flush();
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
  assert.equal(f.elements.get('yesRecommended').textContent,'—');
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assert.equal(f.modelTicks(),0);
  assert.equal(f.providerRequests.length,0);
  assert.equal(f.panelMessages.some(message=>message.type==='AUTO_ARM'||['PREPARE','COMMIT'].includes(message.event)),false);
});

test('a running Jev session waiting for context is labeled as waiting in the panel',async()=>{
  const fixture=estimateFixture();
  const f=await harness({...fixture,panel:true,providerStatus:{...fixture.providerStatus,state:'waiting_for_current_data',
    contextStatus:{status:'unavailable',reason:'context_budget_exceeded'},lastForecast:null,recommendation:null}});
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
  assert.equal(f.elements.get('recommendationTitle').textContent,'Waiting for usable input');
  assert.match(f.elements.get('jevStatus').textContent,/Waiting for usable input/);
  assert.match(f.elements.get('jevControlStatus').textContent,/waiting for usable input/i);
  assert.equal(f.modelTicks(),0);
});

test('retained source recovery keeps its recovering label when context is also unavailable',async()=>{
  const fixture=estimateFixture();
  const f=await harness({...fixture,panel:true,providerStatus:{...fixture.providerStatus,running:false,state:'waiting_for_data_recovery',
    analysisResumePending:true,forecastRefreshPending:true,contextStatus:{status:'unavailable',reason:'context_unavailable'},lastForecast:null,
    safety:{state:'paused',ready:false,incidentId:'synthetic-recovery',dataRecoveryEligible:true,resumeAvailable:false}}});
  assert.equal(f.elements.get('recommendationTitle').textContent,'Paused — recovering data');
  assert.match(f.elements.get('jevStatus').textContent,/^Paused — recovering/);
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
  assert.equal(f.modelTicks(),0);
});

test('real provider results reach the panel and resume after a blocked context without panel-driven calls',async()=>{
  const {createHistory}=require('../companion/market-context.cjs');
  const {createProviderSession}=require('../companion/provider-session.cjs');
  const fixture=candidateFixture('YES'),history=createHistory(),requests=[];
  let now=fixture.now,current=fixture.state.observation,spot=fixture.state.spot,blocked=false;
  const ingest=()=>{
    history.ingest({type:'observation',at:current.observedAt,evidenceReceivedAt:current.observedAt,observation:current});
    history.ingest({type:'spot',at:spot.observedAt,evidenceReceivedAt:spot.observedAt,spot});
  };
  ingest();
  const session=createProviderSession({now:()=>now,getEligibility:()=>({state:'none',hold:false}),
    getContext:settings=>{if(blocked)throw Error('context budget exceeded');return history.packet(current,spot,now,settings);},
    appendForecast:record=>history.ingest(record),fetchImpl:async(_url,options)=>{
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:.001,input_tokens:100},answers:{
        action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},
        settlement_yes:{type:'noul',noul:requests.length===1?.64:.72},
        strength:{type:'score',score:requests.length===1?7:6,confidence:.9,
          probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===(requests.length===1?7:6)?1:0]))}}}));
    }});
  try{
    session.configure({key:'offline-ui-flow-test-key',commandId:1});session.control({action:'start',commandId:2});
    assert.equal((await session.tick()).status,'forecast_recorded');
    const f=await harness({...fixture,panel:true,proposals:true,providerStatus:session.status(),privateSnapshot:privateFixture(fixture),workflowStatus:{limits:{minRating:1}}});
    await f.click('checkTicket');
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'8/10'+' is informational only'));
    assert.equal(f.elements.get('yesRecommended').textContent,'45¢');
    assert.equal(f.elements.get('yesSelectBUY').disabled,false);

    blocked=true;now+=1000;assert.equal((await session.tick()).status,'context_unavailable');
    f.setNow(now);f.updateProvider(session.status());f.render();await f.flush();
    assert.equal(f.elements.get('recommendationTitle').textContent,'Waiting for usable input');
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
    assert.equal(f.elements.get('yesMaximum').textContent,'—');
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    assert.equal(requests.length,1);

    blocked=false;now+=30000;const at=new Date(now).toISOString();
    current=PublicRecords.sanitizeObservation(pairedObservation({...current,observedAt:at,
      pairs:current.pairs.map(pair=>({...pair,observedAt:at,...(pair.side==='YES'?{bid:50,ask:52}:{})}))}));
    spot=spotObservation(at,'$63,810.00');ingest();
    assert.equal((await session.tick()).status,'forecast_recorded');
    f.setNow(now);await f.setStorage({observation:current,spot});f.updatePrivate(privateFixture({now,state:{observation:current}}));
    f.updateProvider(session.status());f.render();await f.flush();
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'7/10'+' is informational only'));
    assert.equal(f.elements.get('yesRecommended').textContent,'52¢');
    assert.equal(f.elements.get('yesMaximum').textContent,'67¢');
    assert.equal(f.elements.get('yesSelectBUY').disabled,false);
    assert.match(f.elements.get('lastSuccess').textContent,/2026-11-14T23:34:31/);
    assert.equal(requests.length,2);assert.equal(f.modelTicks(),0);assert.equal(f.providerRequests.length,0);
    assert.equal(f.panelMessages.some(message=>message.type==='AUTO_ARM'||['PREPARE','COMMIT'].includes(message.event)),false);
  }finally{session.stop();}
});

test('every Jev settings view warns about refresh gaps on load, edit and save without changing the interval',async()=>{
  for(const view of [{panel:true},{panel:false},{settings:true}]){
    const f=await harness({...view,providerStatus:{settings:{intervalSeconds:30,screenshotEnabled:false,missingScanThreshold:2}}});
    const hint=()=>f.elements.get('providerIntervalHint')?.textContent;
    assert.match(hint()||'',/30 seconds.*expire.*24 seconds/i);
    assert.equal(Number(f.elements.get('providerInterval').value),30);
    f.edit('providerInterval','24');assert.doesNotMatch(hint(),/expire/i);
    f.edit('providerInterval','60');assert.match(hint(),/expire/i);
    assertPassivePanel(f);
    await f.click('saveProviderSettings');
    assert.equal(f.providerRequests.length,1);
    assert.equal(f.providerRequests[0].body.intervalSeconds,60);
    assert.match(hint(),/30 seconds.*expire.*24 seconds/i);
  }
});

for(const intervalSeconds of [24,30])test('Manual refresh on a '+intervalSeconds+'s interval distinguishes a valid forecast from an expired score',async()=>{
  const {createHistory}=require('../companion/market-context.cjs');
  const {createProviderSession}=require('../companion/provider-session.cjs');
  const fixture=withManualMinimum(candidateFixture('YES'),5),history=createHistory(),gate=deferred(),requests=[];
  let now=fixture.now,current=bindCandidateBook(fixture),spot=fixture.state.spot;
  const session=createProviderSession({now:()=>now,requireLive:true,
    getEligibility:()=>({state:'none',hold:false}),getContext:settings=>history.packet(current,spot,now,settings),
    appendForecast:record=>history.ingest(record),fetchImpl:async()=>{
      requests.push(now);
      if(requests.length===2)await gate.promise;
      return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:.001,input_tokens:100},answers:{
        action:{type:'choice',choice:'WAIT',confidence:.9,probabilities:{WAIT:.9,YES:.05,NO:.05}},
        settlement_yes:{type:'noul',noul:requests.length===1?.55:.3},
        strength:{type:'score',score:7,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))}}}));
    }});
  session.updateSettings({intervalSeconds,screenshotEnabled:false,missingScanThreshold:2});
  try{
    session.configure({key:'offline-refresh-fixture',commandId:1});session.control({action:'start',commandId:2});
    assert.equal((await session.tick()).status,'forecast_recorded');
    const f=await harness({...fixture,panel:true,proposals:true,providerStatus:session.status(),privateSnapshot:privateFixture(fixture)});
    await f.click('checkTicket');
    assert.equal(f.elements.get('yesActionStrength').textContent,'5');
    assert.equal(f.elements.get('yesSelectBUY').disabled,false);
    now+=intervalSeconds*1000;
    const at=new Date(now).toISOString();
    current=PublicRecords.sanitizeObservation(withVerifiedBook(pairedObservation({...current,observedAt:at})));
    current.acquisition.cycleId=2;spot=spotObservation(at);
    const pending=session.tick();
    assert.equal(session.status().requestInFlight,true);
    f.setNow(now);f.updatePrivate(privateFixture({now,state:{observation:current}}));
    await f.setStorage({observation:current,spot});f.updateProvider(session.status());f.render();await f.flush();
    assert.equal(f.elements.get('yesSelectBUY').disabled,intervalSeconds===30);
    if(intervalSeconds===30){
      for(const side of ['yes','no']){
        assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
        assert.equal(f.elements.get(side+'Recommended').textContent,'—');
        assert.match(f.elements.get(side+'FillState').textContent,/forecast expired.*Jev.*refresh/i);
        assert.match(f.elements.get(side+'ActionName').textContent,/historical.*expired/i);
        assert.equal(f.elements.get(side+'StrengthArc').attributes['stroke-dasharray'],'0 157');
      }
    }else assert.match(f.elements.get('yesFillState').textContent,/Fill eligible/);
    now+=500;gate.resolve();assert.equal((await pending).status,'forecast_recorded');
    f.setNow(now);f.updateProvider(session.status());f.render();await f.flush();
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);assert.equal(f.elements.get('noSelectBUY').disabled,false);
    assert.doesNotMatch(f.elements.get('noFillState').textContent,/expired/i);
    assert.deepEqual(requests,[fixture.now,fixture.now+intervalSeconds*1000]);assertPassivePanel(f);
  }finally{gate.resolve();session.stop();}
});

test('real provider gaps keep only labeled prior scores and never restore action authority',async()=>{
  const {createHistory}=require('../companion/market-context.cjs');
  const {createProviderSession}=require('../companion/provider-session.cjs');
  const fixture=candidateFixture('YES'),history=createHistory();
  let now=fixture.now,current=bindCandidateBook(fixture),spot=fixture.state.spot,calls=0,blocked=false;
  let safety={state:'healthy',ready:true,resumeAvailable:true};
  const ingest=()=>{
    history.ingest({type:'observation',at:current.observedAt,evidenceReceivedAt:current.observedAt,observation:current});
    history.ingest({type:'spot',at:spot.observedAt,evidenceReceivedAt:spot.observedAt,spot});
  };
  const advance=ms=>{now+=ms;const at=new Date(now).toISOString();
    current=PublicRecords.sanitizeObservation(withVerifiedBook(pairedObservation({...current,observedAt:at})));
    spot=spotObservation(at);ingest();};
  ingest();
  const session=createProviderSession({now:()=>now,getSafety:()=>safety,getEligibility:()=>({state:'none',hold:false}),
    getContext:settings=>{if(blocked)throw Error('context budget exceeded');return history.packet(current,spot,now,settings);},
    appendForecast:record=>history.ingest(record),fetchImpl:async()=>{
      calls++;return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:.001,input_tokens:100},answers:{
        action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},
        settlement_yes:{type:'noul',noul:calls===1?.64:.72},
        strength:{type:'score',score:calls===1?7:6,confidence:.9,
          probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===(calls===1?7:6)?1:0]))}}}));
    }});
  session.updateSettings({intervalSeconds:30,screenshotEnabled:false,missingScanThreshold:2});
  try{
    session.configure({key:'offline-display-history-test-key',commandId:1});session.control({action:'start',commandId:2});
    assert.equal((await session.tick()).status,'forecast_recorded');
    const original=structuredClone(session.status().lastForecast);
    const f=await harness({...fixture,panel:true,proposals:true,providerStatus:session.status(),privateSnapshot:privateFixture(fixture),workflowStatus:{limits:{minRating:1}}});
    const sync=async()=>{
      f.setNow(now);await f.setStorage({observation:current,spot,observationBinding:{collectorCommandId:f.state.collectorCommandId,
        eventTabId:f.state.eventTabId,sourceUrl:current.sourceUrl,roundKey:current.roundKey}});
      f.updatePrivate(privateFixture({now,state:{observation:current}}));
      f.updateProvider(session.status());f.render();await f.flush();
    };
    const inactive=(lastScores=null)=>{
      assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
      for(const side of ['yes','no']){
        assert.equal(f.elements.get(side+'ActionStrength').textContent,lastScores?.[side]??'—');
        if(lastScores)assert.match(f.elements.get(side+'ActionName').textContent,
          now>=Date.parse(original.expiresAt)?/historical.*forecast expired/i:/last rated.*refreshing/i);
        for(const field of ['Minimum','Recommended','Maximum'])assert.equal(f.elements.get(side+field).textContent,'—');
        for(const action of ['BUY','BUY_MORE','CLOSE'])assert.equal(f.elements.get(side+'Select'+action).disabled,true);
      }
    };
    await f.click('checkTicket');
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'8/10'+' is informational only'));
    assert.equal(f.elements.get('yesRecommended').textContent,'45¢');
    assert.equal(f.elements.get('yesSelectBUY').disabled,false);
    const originalTargets=f.elements.get('yesHistoricalLimits').textContent;
    const lastScores=Object.fromEntries(['yes','no'].map(side=>[side,f.elements.get(side+'ActionStrength').textContent]));

    safety={state:'syncing',ready:false,acquisitionGrace:true,reasons:['quotes_stale']};session.reconcileContext();
    advance(1000);safety={state:'healthy',ready:true,resumeAvailable:true};
    assert.equal((await session.tick()).status,'not_due');await sync();inactive(lastScores);
    assert.equal(f.elements.get('recommendationTitle').textContent,'Waiting for next forecast');
    assert.match(f.elements.get('signal').textContent,/waiting for next fresh forecast; previous result is historical only/);
    assert.match(f.elements.get('lastSuccess').textContent,/Last forecast 2026-11-14T23:34:00.*historical only/);
    assert.equal(f.elements.get('yesHistoricalLimits').textContent,originalTargets);
    assert.match(f.elements.get('estimateState').textContent,/historical only; not actionable.*forecast strength 8\/10/);
    assert.ok(f.elements.get('estimateState').textContent.includes(original.expiresAt));
    assert.match(f.elements.get('forecastDetails').textContent,/Historical only.*pYES 0\.64/);
    assert.equal(calls,1);

    blocked=true;assert.equal((await session.tick()).status,'context_unavailable');await sync();inactive(lastScores);
    assert.equal(f.elements.get('recommendationTitle').textContent,'Waiting for usable input');
    assert.ok(f.elements.get('lastSuccess').textContent.includes(original.inputAsOf));
    blocked=false;assert.equal((await session.tick()).status,'not_due');await sync();inactive(lastScores);
    assert.ok(f.elements.get('estimateState').textContent.includes(original.expiresAt));
    advance(30000);await sync();inactive(lastScores);
    assert.match(f.elements.get('estimateState').textContent,/expired/);
    assert.equal(session.status().lastSuccessfulForecast.expiresAt,original.expiresAt);

    assert.equal((await session.tick()).status,'forecast_recorded');await sync();await f.click('checkTicket');
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('forecastDetails').textContent,new RegExp('Jev advisory strength '+'7/10'+' is informational only'));
    assert.match(f.elements.get('lastSuccess').textContent,/2026-11-14T23:34:31/);
    assert.match(f.elements.get('forecastDetails').textContent,/pYES 0\.72/);
    assert.match(f.elements.get('estimateState').textContent,/forecast strength 7\/10/);
    const next=session.status().lastSuccessfulForecast;
    assert.equal(calls,2);

    session.control({action:'stop',commandId:3});await sync();inactive();
    assert.match(f.elements.get('recommendationTitle').textContent,/Stopped/);
    session.control({action:'start',newSession:true,commandId:4});await sync();inactive();
    assert.equal(session.status().lastForecast,null);
    assert.match(f.elements.get('estimateState').textContent,/historical only; not actionable/);

    const title='BTC 15 min · 6:45–7:00 PM EST',at='2026-11-14T23:45:01.000Z';
    const about=current.terms.condition.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM')
      .replace(/^If /,'Will the price of Bitcoin be at or above the $63,713.28 target price? If ');
    const terms=Market.parseAbout(about,title,null);now=Date.parse(at);
    current=PublicRecords.sanitizeObservation(pairedObservation({...current,title,terms,window:terms.window,observedAt:at,
      pairs:current.pairs.map(pair=>({...pair,observedAt:at}))}));spot=spotObservation(at);ingest();
    await sync();inactive();
    assert.match(f.elements.get('estimateState').textContent,/previous round.*expired/);
    assert.ok(f.elements.get('lastSuccess').textContent.includes(next.inputAsOf));
    assert.equal(session.status().lastSuccessfulForecast.expiresAt,next.expiresAt);
    assert.equal(calls,2);assert.equal(f.modelTicks(),0);assert.equal(f.providerRequests.length,0);
    assert.equal(f.panelMessages.some(message=>message.type==='AUTO_ARM'||['PREPARE','COMMIT'].includes(message.event)),false);
  }finally{session.stop();}
});

test('Manual default research enables BUY while its account acknowledgement remains unknown',async()=>{
  const fixture=candidateFixture('YES',{bid:35,ask:36}),snapshot=privateFixture(fixture),roundKey=fixture.state.observation.roundKey;
  const entryStatus={roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:new Date(fixture.now).toISOString()};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,entryStatus});
  await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  assert.match(f.elements.get('entryGate').textContent,/account state.*unknown/i);
  assert.doesNotMatch(f.elements.get('entryGate').textContent,/no matching position|no entry yet/i);
  assert.match(f.elements.get('signal').textContent,/BUY YES/);
  assert.deepEqual(f.entryWrites,[]);
  assert.equal(f.panelMessages.some(message=>message.type==='AUTO_ARM'||['PREPARE','COMMIT'].includes(message.event)),false);
  for(const change of [{origin:'user'},{roundKey:'other'},{asOf:new Date(fixture.now-5000).toISOString()},{researchRunning:false}]){
    const blocked=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,entryStatus:{...entryStatus,...change}});
    await blocked.click('checkTicket');assert.equal(blocked.elements.get('yesSelectBUY').disabled,true);
    await blocked.click('yesSelectBUY');assert.equal(blocked.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('Pause and I entered block immediately and reject an older default response',async()=>{
  for(const button of ['holdResearchEntry','reportEntry']){
    const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
      entryStatus:{roundKey:fixture.state.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:new Date(fixture.now).toISOString()}};
    const f=await harness(options);await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,false);
    const oldRead=deferred(),post=deferred();options.entryGate=oldRead;f.render();await f.flush();await f.flush();
    options.entryPostGate=post;const pending=f.click(button);assert.equal(f.elements.get('yesSelectBUY').disabled,true,'local intent blocks before POST');
    await f.click('yesSelectBUY');assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'),false);
    post.resolve();await f.flush();oldRead.resolve();await pending;await f.flush();await f.flush();
    assert.equal(options.entryStatus.origin,'user');assert.equal(options.entryStatus.hold,true);
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');
    assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('unconfirmed entry changes remain blocked and superseded writes cannot reopen a newer Pause',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
    entryStatus:{roundKey:fixture.state.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:new Date(fixture.now).toISOString()}};
  const f=await harness(options);await f.click('checkTicket');options.entryPostFailure=true;
  await f.click('holdResearchEntry');f.render();await f.flush();await f.flush();assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  options.entryPostFailure=false;await f.click('allowResearchEntry');assert.equal(f.elements.get('yesSelectBUY').disabled,false,'fresh explicit recovery can reopen research');
  const post=deferred();options.entryPostGate=post;const older=f.click('allowResearchEntry');await f.flush();const newer=f.click('holdResearchEntry');
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);post.resolve();await Promise.all([older,newer]);await f.flush();
  assert.equal(options.entryStatus.state,'unknown');assert.equal(options.entryStatus.hold,true);assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assert.deepEqual(f.entryWrites.slice(-2).map(e=>e.state),['none','unknown']);
});

test('entry acknowledgement invalidates a pending BUY intent while verified CLOSE remains available',async()=>{
  const fixture=candidateFixture('YES'),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
    entryStatus:{roundKey:fixture.state.observation.roundKey,state:'unknown',hold:true,origin:'default',researchRunning:true,asOf:new Date(fixture.now).toISOString()}};
  const f=await harness(options);await f.click('checkTicket');const read=deferred();options.readGate=read;
  const buy=f.click('yesSelectBUY');await f.flush();const hold=f.click('holdResearchEntry');read.resolve();await Promise.all([buy,hold]);
  assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  const heldFixture=candidateFixture('YES'),snapshot=privateFixture(heldFixture);snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};snapshot.binding.mode='CLOSE';
  const close=await harness({...heldFixture,panel:true,proposals:true,privateSnapshot:snapshot});await close.click('checkTicket');await close.click('holdResearchEntry');
  assert.equal(close.elements.get('heldCLOSESelect').disabled,false);
});
test('another popup revokes a pending entry through shared authority metadata',async()=>{
  const fixture=candidateFixture('YES'),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
  const f=await harness(options);await f.click('checkTicket');const read=deferred();options.readGate=read;
  const buy=f.click('yesSelectBUY');await f.flush();
  await f.setStorage({researchEntryAuthority:{instance:'fixture-entry',epoch:1,roundKey:fixture.state.observation.roundKey,blocked:true}});
  read.resolve();await buy;f.render();await f.flush();
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
});

test('model WAIT is advisory and entry EV remains separate from action confidence',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6);fixture.providerStatus.lastForecast.modelAction='WAIT';
  fixture.providerStatus.lastForecast.actionConfidence=.73;
  fixture.providerStatus.recommendation={action:'WAIT',strength:8,reasonCodes:['model_wait']};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
  await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  assert.match(f.elements.get('yesFillState').textContent,/entry EV heuristic/);
  assert.match(f.elements.get('yesSignalMath').textContent,/advisory strength 8\/10 is informational only/);
  assert.match(f.elements.get('yesSignalMath').textContent,/action confidence 73\.0%/);
  assert.doesNotMatch(f.elements.get('yesSignalMath').textContent,/Model confidence 8/);
  await f.click('yesSelectBUY');assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='PREPARE').length,1);
});
for(const panel of [true,false])for(const side of ['YES','NO'])for(const minimum of [7,8]){
  test(`Manual 3 can display ${side} EV at minimum ${minimum} without a Buy or prior Stop in ${panel?'sidepanel':'popup'}`,async()=>{
    for(const [score,net] of [[6,10],[7,20],[8,25],[9,30],[10,35]]){
      const ask=46-net,fixture=candidateFixture(side,side==='YES'?{bid:ask-2,ask}:{bid:100-ask,ask:102-ask});
      const snapshot=privateFixture(fixture);
      snapshot.binding.side=side;
      fixture.providerStatus.lastForecast.probabilityYes=.5;
      fixture.state.workflowPreferences={mode:'manual',cycleLimit:3,limits:{minRating:minimum},autoMinRating:10};
      const f=await harness({...fixture,panel,proposals:true,privateSnapshot:snapshot,
        workflowStatus:{state:'stopped'},executionBook:ownedBookFixture(fixture,snapshot)});
      await f.click('workflowStart');
      const starts=f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
      assert.equal(starts.length,1);
      assert.deepEqual([starts[0].mode,starts[0].cycleLimit,starts[0].limits.minRating],['manual',3,minimum]);
      await f.click('checkTicket');
      const name=side.toLowerCase();
      assert.equal(f.elements.get(name+'ActionStrength').textContent,String(score));
      assert.equal(f.elements.get(name+'Candidate').textContent,score<minimum?'Not recommended':'Recommended');
      assert.equal(f.elements.get(name+'SelectBUY').disabled,score<minimum);
      assert.equal(f.elements.get(name+'EntryValue').textContent,'Expected wins per 100 · 50 · Net edge +'+net+'.00% of possible payouts');
      assert.equal(f.elements.get(name+'Recommended').textContent,ask+'¢');
      const math=f.elements.get(name+'SignalMath').textContent;
      assert.ok(math.includes('+'+net+'.00% of possible payouts at current ask '+ask+'¢'));
      assert.match(math,/2¢ opening [+] 2¢ exit/);
      assert.equal(f.elements.get((side==='YES'?'no':'yes')+'SelectBUY').disabled,true);
      assert.equal(f.panelMessages.some(m=>['WORKFLOW_STOP','AUTO_ARM'].includes(m.type)||['PREPARE','COMMIT'].includes(m.event)),false);
    }
  });
}

for(const side of ['YES','NO'])for(const [score,ask] of [[6,36],[7,26],[8,21]])for(const panel of [true,false])
test('MANUAL MINIMUM compares EV '+score+' with saved 7 / '+side+' / '+panel,async()=>{
  const fixture=candidateFixture(side,side==='YES'?{bid:ask-2,ask}:{bid:100-ask,ask:102-ask});
  fixture.providerStatus.lastForecast.probabilityYes=.5;
  fixture.state.workflowPreferences={mode:'manual',limits:{minRating:7},autoMinRating:9};
  const snapshot=privateFixture(fixture),prefix=side.toLowerCase();
  snapshot.binding.side=side;
  const f=await harness({...fixture,privateSnapshot:snapshot,panel,proposals:true,executionBook:ownedBookFixture(fixture,snapshot),
    workflowStatus:{mode:'manual',state:'running',limits:{minRating:5}}});
  await f.click('checkTicket');
  const field=id=>f.elements.get(prefix+id);
  assert.equal(field('ActionStrength').textContent,String(score));
  assert.equal(field('SelectBUY').disabled,score<7);
  if(score<7)assert.match(field('FillState').textContent,/Manual minimum|below entry threshold/i);
  assertPassivePanel(f);
  await f.click(prefix+'SelectBUY');
  const events=f.panelMessages.filter(m=>['PREPARE','COMMIT'].includes(m.event));
  assert.deepEqual(events.map(m=>m.event),score<7?[]:['PREPARE','COMMIT']);
  if(score>=7)assert.equal(events[0].proposal.side,side);
  f.render();await f.flush();
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,score<7?0:1);
});

for(const side of ['YES','NO'])test('Manual '+side+' separates expected wins from fractional edge at break-even',async()=>{
  for(const [yes,no,score,edge,blocked] of [[.3999,.6001,4,'-0.01',true],[.4,.6,5,'0.00',true],[.4001,.5999,5,'+0.01',false]]){
    const fixture=candidateFixture(side,side==='YES'?{bid:34,ask:36}:{bid:64,ask:66});
    fixture.state.workflowPreferences={limits:{minRating:5}};
    fixture.providerStatus.lastForecast.probabilityYes=side==='YES'?yes:no;
    const snapshot=privateFixture(fixture),prefix=side.toLowerCase();
    snapshot.binding.side=side;
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:ownedBookFixture(fixture,snapshot)});
    await f.click('checkTicket');
    assert.equal(f.elements.get(prefix+'ActionStrength').textContent,String(score));
    assert.equal(f.elements.get(prefix+'EntryValue').textContent,'Expected wins per 100 · '+Number((100*yes).toFixed(2))+' · Net edge '+edge+'% of possible payouts');
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,blocked);
    assert.equal(f.elements.get(prefix+'Maximum').textContent,blocked?'35¢':'36¢');
    assertPassivePanel(f);
  }
});

for(const panel of [false,true])for(const side of ['YES','NO'])test('MANUAL MINIMUM saves immediately in '+(panel?'side panel':'popup')+' / '+side,async()=>{
  const fixture=candidateFixture(side,side==='YES'?{bid:34,ask:36}:{bid:64,ask:66});
  fixture.providerStatus.lastForecast.probabilityYes=.5;
  const prefix=side.toLowerCase();
  fixture.state.workflowPreferences={mode:'manual',limits:{minRating:8,maxSpendCents:625},autoMinRating:9};
  const snapshot=privateFixture(fixture);
  snapshot.binding.side=side;
  const f=await harness({...fixture,panel,proposals:true,privateSnapshot:snapshot,executionBook:ownedBookFixture(fixture,snapshot),
    workflowStatus:{limits:{minRating:8,maxSpendCents:800}}});
  await f.click('checkTicket');
  const field=id=>f.elements.get(id);
  const score=6;
  assert.equal(field(prefix+'ActionStrength').textContent,String(score));
  assert.equal(field(prefix+'Candidate').textContent,'Not recommended');
  assert.equal(field(prefix+'SelectBUY').disabled,true);
  await f.click(prefix+'SelectBUY');
  assertPassivePanel(f);
  assert.equal(field('manualSessionRating').disabled,false);
  assert.equal(field('autoSessionRating').disabled,false);
  assert.equal(field('autoSessionBudget').disabled,true);
  assert.equal(field('saveWorkflowLimits').disabled,false);
  f.edit('autoSessionBudget','999.00');
  for(const [threshold,label] of [[score,'Recommended'],[score+1,'Not recommended'],[score-1,'Recommended']]){
    f.edit('manualSessionRating',String(threshold));
    await f.click('saveWorkflowLimits');
    assert.equal(f.state.workflowPreferences.limits.minRating,threshold);
    assert.equal(f.state.workflowPreferences.limits.maxSpendCents,625);
    assert.equal(f.state.workflowPreferences.autoMinRating,9);
    assert.equal(field(prefix+'Candidate').textContent,label);
    assert.equal(field(prefix+'SelectBUY').disabled,score<threshold);
    assert.match(field(prefix+'FillState').textContent,new RegExp('minimum '+threshold+'/10','i'));
  }
  assertPassivePanel(f);
  await f.click(prefix+'SelectBUY');
  assert.equal(f.panelMessages.find(message=>message.event==='PREPARE')?.proposal.side,side);
});

for(const panel of [true,false])for(const side of ['YES','NO'])test('MANUAL MINIMUM recovers as the current score changes / '+panel+' / '+side,async()=>{
  const market=ask=>candidateFixture(side,side==='YES'?{bid:ask-2,ask}:{bid:100-ask,ask:102-ask});
  const initial=market(36),prefix=side.toLowerCase();
  initial.providerStatus.lastForecast.probabilityYes=.5;
  initial.state.workflowPreferences={mode:'manual',limits:{minRating:7},autoMinRating:10};
  const snapshot=privateFixture(initial);snapshot.binding.side=side;
  const f=await harness({...initial,panel,proposals:true,privateSnapshot:snapshot,executionBook:ownedBookFixture(initial,snapshot)});
  await f.click('checkTicket');
  for(const [ask,score] of [[36,6],[26,7],[21,8],[36,6],[26,7]]){
    const next=market(ask);
    next.providerStatus.lastForecast.probabilityYes=.5;
    await f.setStorage({observation:next.state.observation});
    f.updateProvider({lastForecast:next.providerStatus.lastForecast});
    f.render();await f.flush();f.render();await f.flush();
    assert.equal(f.elements.get(prefix+'ActionStrength').textContent,String(score));
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,score<7);
    assertPassivePanel(f);
  }
  await f.click(prefix+'SelectBUY');
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
});

test('LIVE EV popup and side panel preserve concurrent edits to different levels',async()=>{
  const entered=deferred(),wait=deferred();
  const initial={mode:'manual',limits:{minRating:7,maxSpendCents:625},autoMinRating:8};
  const sharedLimits={preferences:initial,async save(preferences){
    if(this.preferences===initial){entered.resolve();await wait.promise;}
    this.preferences=preferences;
  }};
  const queues=new Map(),locks={request(name,save){
    const pending=(queues.get(name)||Promise.resolve()).then(save);
    queues.set(name,pending);
    return pending;
  }};
  const limits={...initial.limits,maxSpendCents:900};
  const options={sharedLimits,locks,state:{workflowPreferences:initial},workflowStatus:{state:'running',mode:'manual',limits}};
  const popup=await harness(options),panel=await harness({...options,panel:true});
  popup.edit('manualSessionRating','6');
  panel.edit('autoSessionRating','9');
  const first=popup.click('saveWorkflowLimits');
  await entered.promise;
  const second=panel.click('saveWorkflowLimits');
  await panel.flush();
  wait.resolve();
  await Promise.all([first,second]);
  assert.equal(sharedLimits.preferences.limits.minRating,6);
  assert.equal(sharedLimits.preferences.autoMinRating,9);
  assert.equal(sharedLimits.preferences.limits.maxSpendCents,625);
  assertPassivePanel(popup);assertPassivePanel(panel);
});

test('preview strength uses saved run settings while Manual locks still require a live verified run',async()=>{
  for(const workflowStatus of [{state:'stopped'},{state:'unknown',mode:null}]){
    const fixture=candidateFixture('YES');fixture.state.observation.pairs[0].ask=50;fixture.providerStatus.lastForecast.strength=5;
    fixture.state.strengthThreshold=7;fixture.state.workflowPreferences={limits:{minRating:5}};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStatus});
    await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    assert.match(f.elements.get('yesFillState').textContent,/Fill blocked/);
    assert.match(f.elements.get('yesFillState').textContent,/6\/10.*minimum 5\/10/);
    assert.doesNotMatch(f.elements.get('yesFillState').textContent,/Fill eligible/);
    await f.click('yesSelectBUY');assert.equal(f.panelMessages.some(value=>value.event==='PREPARE'),false);
  }
});

test('WAIT remains advisory while paused inputs still lock all held actions',async()=>{
  const fixture=candidateFixture('YES');fixture.state.observation.pairs[0].ask=50;
  fixture.state.workflowPreferences={limits:{minRating:5}};fixture.providerStatus.lastForecast.modelAction='WAIT';
  const snapshot=privateFixture(fixture);snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,workflowStatus:{limits:{minRating:5}}});
  await f.click('checkTicket');assert.equal(f.elements.get('heldBUY_MORESelect').disabled,false);
  assert.match(f.elements.get('heldBUY_MOREAvailability').textContent,/6\/10.*minimum 5\/10/);
  f.updateWorkflow({state:'paused',reason:'source_or_safety_paused'});f.render();await f.flush();
  for(const action of ['BUY_MORE','CLOSE','HOLD']){
    assert.equal(f.elements.get('held'+action+'Select').disabled,true);
    assert.match(f.elements.get('held'+action+'Availability').textContent,/source or safety paused/);
    assert.doesNotMatch(f.elements.get('held'+action+'Availability').textContent,/Fill eligible/);
  }
});

test('a stale workflow read cannot unlock an otherwise eligible Manual action',async()=>{
  const fixture=candidateFixture('YES');fixture.state.observation.pairs[0].ask=50;
  fixture.state.workflowPreferences={limits:{minRating:5}};
  const options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStatus:{limits:{minRating:5}}};
  const f=await harness(options);await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  options.failedWorkflowStatus=true;f.setNow(fixture.now+3000);f.render();await f.flush();
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assert.match(f.elements.get('yesFillState').textContent,/run status unverified/);
  assert.doesNotMatch(f.elements.get('yesFillState').textContent,/Fill eligible/);
  await f.click('yesSelectBUY');assert.equal(f.panelMessages.some(value=>value.event==='PREPARE'),false);
});

test('source recovery blocks all trade choices until companion freshness is confirmed',async()=>{
  for(const action of ['BUY','BUY_MORE','CLOSE']){
    const fixture=candidateFixture('YES',{bid:35,ask:36}),snapshot=privateFixture(fixture);
    if(action!=='BUY')snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
    if(action==='CLOSE')fixture.providerStatus.lastForecast.probabilityYes=.1;
    fixture.providerStatus.safety={state:'syncing',ready:false,acquisitionGrace:true,recoveryDeadline:new Date(fixture.now+5000).toISOString()};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot});await f.click('checkTicket');
    const id=action==='BUY'?'yesSelectBUY':'held'+action+'Select',before=f.panelMessages.length;
    assert.equal(f.elements.get(id).disabled,true);
    assert.match(f.elements.get(action==='BUY'?'yesFillState':'held'+action+'Availability').textContent,/waiting for fresh data/);
    await f.click(id);await f.click('submitManualOrder');
    assert.equal(f.panelMessages.slice(before).some(value=>['PREPARE','COMMIT','PAUSE','UPDATE','ARM'].includes(value.event)),false);
    f.updateProvider({safety:{state:'healthy',ready:true,acquisitionGrace:false}});f.render();await f.flush();
    assert.equal(f.elements.get(id).disabled,false);
  }
});

test('source recovery arriving during preparation prevents a late Manual commit',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),prepareGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),prepareGate});
  await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  const selecting=f.click('yesSelectBUY');await f.flush();
  assert.equal(f.panelMessages.filter(value=>value.event==='PREPARE').length,1);
  f.updateProvider({safety:{state:'syncing',ready:false,acquisitionGrace:true}});f.render();await f.flush();
  prepareGate.resolve();await selecting;
  assert.equal(f.panelMessages.some(value=>value.event==='COMMIT'),false);
  assert.match(f.elements.get('manualOrderStatus').textContent,/waiting for fresh data/);
});

test('compact math shows current gap, movement coverage and ten-window cost assumptions, then clears on stale data',async()=>{
  const fixture=candidateFixture('YES');
  fixture.providerStatus.decisionMath=require('../companion/decision-math.cjs').buildDecisionMath({
    observation:fixture.state.observation,spot:fixture.state.spot,now:fixture.now,costs:{
      runningCostPerRoundCents:{status:'assumed',value:1},settlementFeeCents:{status:'assumed',value:0}}});
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
  assert.match(f.elements.get('mathRound').textContent,/Target.*BTC context.*Gap.*to cutoff/);
  assert.match(f.elements.get('mathMovement').textContent,/USD\/s.*sampled coverage/);
  assert.match(f.elements.get('mathTenRounds').textContent,/Running cost 1\.00¢.*all ten windows including skips/);
  assert.match(f.elements.get('mathTenRounds').textContent,/Ten skipped windows: -10\.00¢/);
  f.setNow(fixture.now+5000);f.render();await f.flush();
  assert.match(f.elements.get('mathRound').textContent,/unavailable/);assert.equal(f.elements.get('mathTenRounds').textContent,'');
});
test('YES and NO outlined boxes highlight only the eligible explicit BUY side and stay off the observations page',async()=>{
  for(const side of ['YES','NO']) {
    const fixture=candidateFixture(side),f=await harness({panel:true,...fixture});
    assert.equal(f.elements.get('recommendationTitle').textContent,'BUY '+side);
    assert.match(f.elements.get('signal').textContent,new RegExp('BUY '+side+' · recommended target .* · Jev advisory only'));
    for(const view of ['YES','NO']) {
      assert.equal(f.elements.get(view.toLowerCase()+'EstimateBox').attributes['data-recommended'],String(view===side));
      assert.equal(f.elements.get(view.toLowerCase()+'Candidate').textContent,view===side?'Recommended side':'Estimate only');
      assert.notEqual(f.elements.get(view.toLowerCase()+'Recommended').textContent,'—');
    }
    await f.click('observationsTab');assert.equal(f.elements.get('summary').hidden,true);
    await f.click('overviewTab');assert.equal(f.elements.get('summary').hidden,false);
  }
});
test('advisory WAIT, stale and held legacy previews keep both side boxes neutral with a specific current reason',async()=>{
  for(const reason of ['WAIT','stale','held']) {
    const fixture=candidateFixture('YES');
    if(reason==='WAIT')fixture.providerStatus.recommendation.action='WAIT';
    if(reason==='low'){fixture.providerStatus.recommendation.strength=4;fixture.providerStatus.lastForecast.strength=4;}
    const f=await harness({panel:true,...fixture,entryStatus:reason==='held'?{state:'filled',hold:true}:undefined});
    if(reason==='stale'){f.setNow(fixture.now+31000);f.render();await f.flush();}
    for(const side of ['yes','no'])assert.equal(f.elements.get(side+'EstimateBox').attributes['data-recommended'],'false');
    assert.match(f.elements.get('signal').textContent,/WAIT/);assert.doesNotMatch(f.elements.get('signal').textContent,/forecast stopped/);
    assert.match(f.elements.get('signal').textContent,reason==='low'?/strength 4\/10/:reason==='stale'?/expired/:reason==='held'?/held/:/recommends waiting/);
  }
});

test('Jev watch strength is advisory when Manual has no eligible entry',async()=>{
  for(const panel of [true,false]){
    const fixture=candidateFixture('YES',{bid:44,ask:46}),snapshot=privateFixture(fixture);
    fixture.providerStatus.lastForecast.strength=6;
    fixture.providerStatus.recommendation={action:'WAIT',watchSide:'YES',strength:6,reasonCodes:['strength_watch']};
    const f=await harness({...fixture,panel,proposals:true,privateSnapshot:snapshot,executionBook:ownedBookFixture(fixture,snapshot)});
    await f.click('checkTicket');
    assert.equal(f.elements.get('signal').textContent,'WAIT · Jev watch signal at advisory strength 6/10. See Buy cards for eligibility.');
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    assert.match(f.elements.get('yesFillState').textContent,/46¢.*45¢/);
    assertPassivePanel(f);
  }
});

test('WAIT explains existing ask-limit and better-side policy reason codes without calling a running Jev stopped',async()=>{
  for(const [code,expected] of [['ask_above_maximum',/ask exceeds the maximum/],['better_scenario_other_side',/other observed side has better/],['model_wait',/Jev recommends waiting/]]) {
    const fixture=candidateFixture('YES');fixture.providerStatus.recommendation={action:'WAIT',side:null,strength:8,reasonCodes:[code]};
    const f=await harness({panel:true,...fixture});assert.match(f.elements.get('signal').textContent,expected);
    assert.doesNotMatch(f.elements.get('signal').textContent,/stopped/);
    assert.match(f.elements.get('jevStatus').textContent,/Running/);
  }
});

test('optional protected key save is explicit, clears the field and makes no model request or browser-storage write',async()=>{
  const f=await harness({settings:true,providerStatus:{savedKey:{supported:true,saved:false,reason:'empty'}}});
  assert.equal(f.elements.get('rememberKey').checked,false);assert.equal(f.elements.get('forgetSavedKey').disabled,false);
  f.elements.get('apiKey').value='fake-protected-key';f.edit('rememberKey',true,true);await f.click('saveKey');
  assert.equal(f.providerRequests.at(-1).body.remember,true);assert.equal(f.elements.get('apiKey').value,'');
  assert.equal(f.elements.get('rememberKey').checked,false);assert.equal(f.elements.get('forgetSavedKey').disabled,false);
  assert.match(f.elements.get('keyStatus').textContent,/saved in protected storage/);
  assert.doesNotMatch(JSON.stringify(f.state)+JSON.stringify(f.changes)+f.elements.get('keyStatus').textContent,/fake-protected-key/);
  assert.equal(f.modelTicks(),0);assert.equal(f.providerRequests.some(r=>r.body.action==='start'),false);
  f.elements.get('apiKey').value='fake-ram-replacement';await f.click('saveKey');
  assert.equal(f.providerRequests.at(-1).body.remember,undefined);assert.equal(f.elements.get('forgetSavedKey').disabled,false);
  assert.match(f.elements.get('keyStatus').textContent,/remembered key is unchanged/);assert.equal(f.elements.get('apiKey').value,'');
});

test('old companion cannot silently accept Remember as a RAM-only save and Forget leaves a live RAM session running',async()=>{
  const old=await harness({settings:true});old.elements.get('apiKey').value='fake-not-sent';old.edit('rememberKey',true,true);
  await old.click('saveKey');assert.equal(old.providerRequests.length,0);assert.equal(old.elements.get('apiKey').value,'fake-not-sent');
  assert.match(old.elements.get('keyStatus').textContent,/No key was sent/);assert.equal(old.elements.get('forgetSavedKey').disabled,true);
  const f=await harness({settings:true,state:{enabled:true},providerStatus:{configured:true,running:true,savedKey:{supported:true,saved:true,reason:'saved'}}});
  await f.click('forgetSavedKey');assert.match(f.providerRequests.at(-1).url,/provider\/forget$/);
  assert.equal(Object.keys(f.providerRequests.at(-1).body).join(','),'commandId');
  assert.match(f.elements.get('jevStatus').textContent,/Running/);assert.match(f.elements.get('keyStatus').textContent,/RAM session is unchanged/);
  assert.equal(f.providerRequests.some(r=>r.body.action==='disconnect'),false);assert.equal(f.modelTicks(),0);
});

test('protected save failure reports an unconfirmed result without echoing the key or claiming a successful save',async()=>{
  const f=await harness({settings:true,failedRemember:true,providerStatus:{configured:true,savedKey:{supported:true,saved:true,reason:'saved'}}});
  f.elements.get('apiKey').value='fake-replacement-key';f.edit('rememberKey',true,true);await f.click('saveKey');
  assert.equal(f.elements.get('apiKey').value,'fake-replacement-key');assert.match(f.elements.get('keyStatus').textContent,/not confirmed/);
  assert.doesNotMatch(f.elements.get('keyStatus').textContent,/fake-replacement-key|Key saved/);
  assert.equal(f.elements.get('forgetSavedKey').disabled,false);assert.equal(f.modelTicks(),0);
});

test('Forget remains available for a failed saved-key restore even when no usable saved key is reported',async()=>{
  const f=await harness({settings:true,providerStatus:{savedKey:{supported:true,saved:false,reason:'restore_failed'}}});
  assert.equal(f.elements.get('forgetSavedKey').disabled,false);assert.match(f.elements.get('savedKeyStatus').textContent,/No usable saved key/);
  await f.click('forgetSavedKey');assert.match(f.providerRequests.at(-1).url,/provider\/forget$/);
  assert.match(f.elements.get('keyStatus').textContent,/Saved key forgotten/);
});
test('unobserved actual quote cells remain unavailable while implied target scenarios stay separate',async()=>{
  const fixture=estimateFixture(),f=await harness({panel:true,...fixture});
  assert.equal(f.elements.get('noBid').textContent,'—');assert.equal(f.elements.get('noAsk').textContent,'—');
  assert.match(f.elements.get('noQuoteStatus').textContent,/No actual NO quote captured/);
  assert.equal(f.elements.get('noRecommended').textContent,'10¢');assert.match(f.elements.get('noEstimateAge').textContent,/Implied from YES/);
  assert.match(f.elements.get('comparisonStatus').textContent,/NO has better estimated original scenario value/);
  assert.equal(f.state.observation.pairs.length,1);
  await f.setStorage({observation:{...fixture.state.observation,pairs:[{...fixture.state.observation.pairs[0],bid:20,ask:21}]}});
  assert.equal(f.elements.get('noAsk').textContent,'—');assert.equal(f.elements.get('noRecommended').textContent,'10¢');
  f.setNow(fixture.now+31000);f.render();await f.flush();assert.equal(f.elements.get('noAsk').textContent,'—');
});

function privateFixture(f){
  const o=PublicRecords.sanitizeObservation(f.state.observation);
  return {observedAt:new Date(f.now).toISOString(),binding:{tabId:1,documentId:'synthetic',collectorCommandId:1,roundKey:o.roundKey,sourceUrl:o.sourceUrl,contractFingerprint:PublicRecords.contractFingerprint(o),side:'YES',mode:'BUY'},
    position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0},ticket:{verified:true,stage:'ENTRY'}};
}
function ownedBookFixture(f,snapshot){return {schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',state:'ready',reason:null,ledgerId:'ui-ledger',revision:1,profileScope:'ui-pool',validatedAt:f.now,
  budget:{kind:'user-declared',declaredCapCents:500,reservedCents:0,debitedCents:0,availableDeclaredCents:500},
  activeRun:{closedAt:null,maxContractsPerCycle:1,maxPriceCents:99,quantitySettingsFingerprint:require('../extension/order-sizing.js').fingerprint(f.state.orderSizing)},
  currentRound:{roundKey:snapshot.binding.roundKey,contractFingerprint:snapshot.binding.contractFingerprint,initialBuyBlockedReason:null,ownPosition:{state:'none'},
    ownOrders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0,items:[]}},priorOwnedRounds:[]};}

async function b3StoredPanel(side){
  const fixture=withManualMinimum(qualifyingCandidate(side),6),canonical=PublicRecords.sanitizeObservation(fixture.state.observation);
  const sort=value=>Array.isArray(value)?value.map(sort):value&&typeof value==='object'
    ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,sort(value[key])])):value;
  const stored=sort(canonical);fixture.state.observation=stored;
  const record=PublicRecords.sanitize({type:'forecast',at:new Date(fixture.now).toISOString(),reference:'b'.repeat(64),
    forecast:{...fixture.providerStatus.lastForecast,inputObservation:{...canonical,spotContext:fixture.state.spot},
      actionConfidence:.8,reportedCost:0,inputHash:'a'.repeat(64),recommendation:{action:'BUY '+side,limitCents:40}}});
  fixture.providerStatus.lastForecast=record.forecast;fixture.providerStatus.recommendation=record.forecast.recommendation;
  const Ticket=require('../extension/ticket.js'),Own=require('../extension/own-execution.js');let saved=null;
  const store=Own.create({storage:{async read(){return structuredClone(saved);},async write(value){saved=structuredClone(value);}},
    core:require('../extension/own-orders.js'),receipts:require('../extension/own-order-receipt.js'),now:()=>fixture.now,noKnownLegacyOwnUnresolved:()=>true});
  await store.enrollDeclaredPool({declared:true,ledgerId:'b3-ledger',accountScope:'b3-pool',declaredCapCents:1000});
  await store.beginRun({runId:'b3-run',mode:'manual',maxSpendCents:300,maxContractsPerCycle:1,maxPriceCents:99,
    quantitySettingsFingerprint:require('../extension/order-sizing.js').fingerprint()});
  const ticket=Ticket.create({document:{querySelector:selector=>selector==='h1'?{innerText:stored.title}:null,querySelectorAll:()=>[]},
    location:{origin:'https://robinhood.com',pathname:new URL(stored.sourceUrl).pathname},documentId:'b3-document',
    readPublic:()=>({enabled:true,observation:stored,spot:fixture.state.spot,collectorCommandId:1}),now:()=>fixture.now});
  const account=ticket.readAccount(1),snapshot={...privateFixture(fixture),...account,ticket:{verified:true,stage:'ENTRY'}},
    book=structuredClone(await store.readBook({roundKey:stored.roundKey,contractFingerprint:PublicRecords.contractFingerprint(stored)}));
  assert.equal(snapshot.position.state,'unknown');assert.equal(snapshot.orders.state,'unknown');
  assert.equal(book.currentRound.contractFingerprint,snapshot.binding.contractFingerprint);
  const options={...fixture,panel:true,proposals:true,diagnostics:true,privateSnapshot:snapshot,executionBook:book,
    readReply:{snapshot,executionBook:book,status:{kind:'PAUSED'},order:{kind:'PAUSED'}}};
  const panel=await harness(options);await panel.click('checkTicket');panel.render();await panel.flush();
  return {panel,fixture,canonical,stored,snapshot,book,options};
}

test('B3 actual stored Ticket and own book match resanitized panel proposals for both entry sides',async()=>{
  for(const side of ['YES','NO']){
    const {panel,fixture,snapshot}=await b3StoredPanel(side),prefix=side.toLowerCase();
    assert.equal(panel.elements.get(prefix+'SelectBUY').disabled,false);assert.match(panel.elements.get(prefix+'FillState').textContent,/Fill eligible/);
    const report=panel.diagnosticRequests.at(-1).manualUiDiagnostic;
    assert.equal(report.context.verification.nativeMatchesPublic,true);assert.equal(report.context.verification.bookMatchesNative,true);
    assert.equal(report.buy[side].blocker,null);assert.equal(snapshot.position.state,'unknown');assert.equal(snapshot.orders.state,'unknown');
    assert.equal(fixture.providerStatus.lastForecast.contractFingerprint,snapshot.binding.contractFingerprint);assertPassivePanel(panel);
    await panel.click('workflowStop');panel.render();await panel.flush();
    assert.equal(panel.elements.get('yesSelectBUY').disabled,true);assert.equal(panel.elements.get('noSelectBUY').disabled,true);
    assert.equal(panel.panelMessages.some(message=>['PREPARE','COMMIT'].includes(message.event)),false);
  }
});

test('B3 old forecast remains noncurrent until a complete new forecast arrives',async()=>{
  const {panel,fixture,canonical}=await b3StoredPanel('YES'),fresh=fixture.providerStatus.lastForecast,{displayThreshold,...terms}=canonical.terms;
  const legacy=JSON.stringify({roundKey:canonical.roundKey,sourceUrl:canonical.sourceUrl,threshold:canonical.threshold,terms});
  panel.updateProvider({lastForecast:{...fresh,contractFingerprint:legacy}});panel.render();await panel.flush();
  assert.equal(panel.elements.get('yesSelectBUY').disabled,true);
  panel.updateProvider({lastForecast:fresh});panel.render();await panel.flush();assert.equal(panel.elements.get('yesSelectBUY').disabled,false);
  assertPassivePanel(panel);
});

test('B3 matching stored identity never bypasses stale data, changed identity or own uncertainty',async()=>{
  for(const fault of ['native-stale','book-stale','collector','public-contract','own-unknown']){
    const {panel,fixture,snapshot,book}=await b3StoredPanel('YES');assert.equal(panel.elements.get('yesSelectBUY').disabled,false);
    if(fault==='native-stale')snapshot.observedAt=new Date(fixture.now-5000).toISOString();
    if(fault==='book-stale')book.validatedAt=fixture.now-5000;
    if(fault==='collector')snapshot.binding.collectorCommandId=2;
    if(fault==='public-contract')await panel.setStorage({observation:{...fixture.state.observation,sourceUrl:fixture.state.observation.sourceUrl+'-different'}});
    if(fault==='own-unknown'){book.state='blocked';book.reason='own_submission_unresolved';book.currentRound.initialBuyBlockedReason=book.reason;}
    await panel.click('checkTicket');panel.render();await panel.flush();assert.equal(panel.elements.get('yesSelectBUY').disabled,true,fault);
    assert.equal(panel.elements.get('noSelectBUY').disabled,true,fault);assertPassivePanel(panel);
  }
});
test('P1 null-context rejects incomplete matching identities without manufacturing an app context',()=>{
  const Proposals=require('../extension/proposals.js'),f=candidateFixture('YES'),snapshot=privateFixture(f),book=ownedBookFixture(f,snapshot);
  assert.equal(Proposals.appContext({snapshot,executionBook:book},f.now).scope,'app-owned-entry');
  const cases=[
    [null,{}],[undefined,{}],[[],{}],[{},{}],[{roundKey:'round'},{roundKey:'round'}],
    [{contractFingerprint:'contract'},{contractFingerprint:'contract'}],
    [{roundKey:'',contractFingerprint:''},{roundKey:'',contractFingerprint:''}],
    [{roundKey:'  ',contractFingerprint:'  '},{roundKey:'  ',contractFingerprint:'  '}],
    [{roundKey:2,contractFingerprint:3},{roundKey:2,contractFingerprint:3}],
    [Object.assign([],{...book.currentRound}),snapshot.binding],[book.currentRound,Object.assign([],{...snapshot.binding})],
  ];
  for(const [currentRound,binding]of cases)assert.equal(Proposals.appContext({snapshot:{...snapshot,binding},executionBook:{...book,currentRound}},f.now),null);
  for(const change of [{validatedAt:f.now-5000},{validatedAt:f.now+1},{currentRound:{...book.currentRound,roundKey:'other'}},
    {currentRound:{...book.currentRound,contractFingerprint:'other'}}])assert.equal(Proposals.appContext({snapshot,executionBook:{...book,...change}},f.now),null);
});

test('P1 null-context actual panel storage refresh stays responsive and recovers only on a complete fresh context',async()=>{
  for(const side of ['YES','NO']){
    const fixture=withManualMinimum(qualifyingCandidate(side),6),raw=privateFixture(fixture),book=ownedBookFixture(fixture,raw),prefix=side.toLowerCase();
    raw.position={state:'unknown'};raw.orders={state:'unknown'};
    const fullBinding={...raw.binding},fullRound=structuredClone(book.currentRound);
    const options={...fixture,panel:true,proposals:true,privateSnapshot:raw,executionBook:book},f=await harness(options);
    await f.click('checkTicket');assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
    for(const fault of ['null','missing','array','partial','blank','stale','round','fingerprint']){
      raw.binding={...fullBinding};book.currentRound=structuredClone(fullRound);book.validatedAt=fixture.now;
      if(fault==='null'||fault==='missing'){book.currentRound=fault==='null'?null:undefined;delete raw.binding.roundKey;delete raw.binding.contractFingerprint;}
      if(fault==='array')book.currentRound=Object.assign([],{...fullRound});
      if(fault==='partial'){delete book.currentRound.contractFingerprint;delete raw.binding.contractFingerprint;}
      if(fault==='blank'){book.currentRound.roundKey=raw.binding.roundKey=' ';book.currentRound.contractFingerprint=raw.binding.contractFingerprint=' ';}
      if(fault==='stale')book.validatedAt=fixture.now-5000;
      if(fault==='round')book.currentRound.roundKey='other';
      if(fault==='fingerprint')book.currentRound.contractFingerprint='other';
      await assert.doesNotReject(f.setStorage({spot:structuredClone(fixture.state.spot)}),fault);
      assert.equal(f.elements.get('yesSelectBUY').disabled,true,fault);assert.equal(f.elements.get('noSelectBUY').disabled,true,fault);
      await f.click(prefix+'SelectBUY');await f.flush();
      assert.equal(f.panelMessages.some(message=>message.event==='PREPARE'||message.event==='COMMIT'),false,fault);
      assert.match(f.elements.get(prefix+'FillState').textContent,/Fill blocked/);
      f.render();await f.flush();assert.match(f.elements.get('provider').textContent,/Jev ~typesafe\/jev-latest running · key configured in companion RAM/);
    }
    raw.binding={...fullBinding};book.currentRound=structuredClone(fullRound);book.validatedAt=fixture.now;
    await f.click('checkTicket');await f.setStorage({spot:structuredClone(fixture.state.spot)});f.render();await f.flush();
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);assert.match(f.elements.get(prefix+'FillState').textContent,/Fill eligible/);
    assert.match(f.elements.get('provider').textContent,/Jev ~typesafe\/jev-latest running · key configured in companion RAM/);
    assert.equal(f.panelMessages.some(message=>message.type==='WORKFLOW_START'||message.type==='AUTO_ARM'),false);
    await f.click(prefix+'SelectBUY');assert.equal(f.panelMessages.filter(message=>message.event==='PREPARE').length,1);
    assert.equal(f.panelMessages.filter(message=>message.event==='COMMIT').length,1);
    assert.equal(raw.position.state,'unknown');assert.equal(raw.orders.state,'unknown');
  }
});
test('app entry uses separate own book and keeps a still-valid forecast actionable while its next request is in flight',async()=>{
  for(const side of ['YES','NO']){
    const fixture=withManualMinimum(qualifyingCandidate(side),6),raw=privateFixture(fixture),executionBook=ownedBookFixture(fixture,raw);raw.position={state:'unknown'};raw.orders={state:'unknown'};
    const options={...fixture,panel:true,proposals:true,privateSnapshot:raw,executionBook,providerStatus:{...fixture.providerStatus,requestInFlight:true,state:'requesting'}};
    const f=await harness(options);await f.click('checkTicket');const prefix=side.toLowerCase();
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);assert.match(f.elements.get('positionStatus').textContent,/This app.*External positions remain unknown/);
    const values=['Minimum','Recommended','Maximum','ActionStrength'].map(k=>f.elements.get(prefix+k).textContent);f.render();await f.flush();
    assert.deepEqual(['Minimum','Recommended','Maximum','ActionStrength'].map(k=>f.elements.get(prefix+k).textContent),values);
    await f.click(prefix+'SelectBUY');assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
    assert.equal(raw.position.state,'unknown');assert.equal(raw.orders.state,'unknown');
  }
});
test('Manual expiry distinguishes waiting for the next request from a mismatched forecast',async()=>{
  const fixture=candidateFixture('YES');
  fixture.providerStatus.lastForecast.expiresAt=new Date(fixture.now).toISOString();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
  await f.click('checkTicket');
  for(const side of ['yes','no']){
    assert.match(f.elements.get(side+'FillState').textContent,/forecast expired.*waiting for the next Jev forecast/i);
    assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
  }
  f.updateProvider({requestInFlight:true,lastForecast:{...fixture.providerStatus.lastForecast,contractFingerprint:'different-contract'}});
  f.render();await f.flush();
  for(const side of ['yes','no']){
    assert.match(f.elements.get(side+'FillState').textContent,/forecast does not match this contract/i);
    assert.doesNotMatch(f.elements.get(side+'ActionReason').textContent,/expired/i);
    assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
  }
  assertPassivePanel(f);
});
test('in-flight forecast does not bypass expired, changed-market or durable own-UNKNOWN entry holds',async()=>{
  for(const fault of ['expired','market','unknown']){
    const fixture=qualifyingCandidate('YES'),raw=privateFixture(fixture),book=ownedBookFixture(fixture,raw);raw.position={state:'unknown'};raw.orders={state:'unknown'};
    if(fault==='expired')fixture.providerStatus.lastForecast.expiresAt=new Date(fixture.now).toISOString();
    if(fault==='market')fixture.providerStatus.lastForecast.contractFingerprint='different-contract';
    if(fault==='unknown'){book.state='blocked';book.reason='own_submission_unresolved';book.currentRound.ownOrders.submissionPendingQuantity=1;}
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:raw,executionBook:book,providerStatus:{...fixture.providerStatus,requestInFlight:true}});
    await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,true,fault);await f.click('yesSelectBUY');
    assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'||m.event==='COMMIT'),false,fault);
  }
});
test('Activity and Executions explain the different History tab requirements without starting another action',async()=>{
  const deferred={status:'history_tab_required'};
  const f=await harness({panel:true,historyResult:deferred,activityReadResult:deferred});
  await f.click('readPredictActivity');await f.flush();
  assert.match(f.elements.get('accountReadStatus').textContent,/untouched background History tab opened by Observer/i);
  assert.match(f.elements.get('accountReadStatus').textContent,/saved history/i);
  await f.click('checkPredictHistory');await f.flush();
  assert.match(f.elements.get('predictHistoryStatus').textContent,/one.*History.*Predictions.*same.*window/i);
  assert.deepEqual(f.panelMessages.filter(m=>['PREDICT_ACTIVITY_READ','OWN_HISTORY_READ','WORKFLOW_START','OBSERVER_START','AUTO_ARM'].includes(m.type)||m.event==='COMMIT').map(m=>m.type),
    ['PREDICT_ACTIVITY_READ','OWN_HISTORY_READ']);
});
test('Executions separates read-only history comparisons from ledger updates',async()=>{
  for(const [corroborated,expected] of [[1,/1 expanded order matches the ticket terms.*does not prove ownership.*reserved/],
    [0,/No unique match.*Expand the order/]]){
    const f=await harness({panel:true,historyResult:{status:'history_checked',updated:0,corroborated}});
    await f.click('checkPredictHistory');await f.flush();
    assert.match(f.elements.get('predictHistoryStatus').textContent,expected);
    assert.equal(f.elements.get('checkPredictHistory').disabled,false);
    assert.equal(f.panelMessages.filter(m=>m.type==='OWN_HISTORY_READ').length,1);
    assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'||m.event==='COMMIT'||m.type==='OWN_POOL_UPDATE'),false);
  }
});

test('Auto shows a verified late receipt separately from the pause and ignores unknown evidence',async()=>{
  for(const stage of ['filled_receipt','PRIVATE_CANARY','completion_unlinked']){
    const f=await harness({panel:true,automaticStatus:{state:'paused',reason:'execution_uncertain',lastReceipt:stage}});
    const message=f.elements.get('automaticStatus').textContent;
    assert.match(message,/PAUSED.*execution uncertain/);
    if(stage==='filled_receipt')assert.match(message,/latest Auto receipt.*fill verified/i);
    if(stage==='completion_unlinked')assert.match(message,/ownership unconfirmed/i);
    assert.doesNotMatch(message,/PRIVATE_CANARY/);
    assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'||m.event==='PREPARE'),false);
  }
});

test('Auto Review diagnostic warns against a repeat only for the uncertain click awaiting a receipt',async()=>{
  for(const override of [{},{lastReceipt:'filled_receipt'},{receiptDiagnostic:'PRIVATE_CANARY'},{state:'disarmed'},
    {state:'disarmed',lastSubmissionStage:'execution_uncertain'},{state:'disarmed',lastSubmissionStage:'execution_uncertain',reason:'user_stopped'}]){
    const warn=!Object.keys(override).length||override.lastSubmissionStage==='execution_uncertain'&&!override.reason;
    const automaticStatus={state:'paused',reason:'execution_uncertain',lastReceipt:'awaiting_receipt',receiptDiagnostic:'review_still_visible',...override};
    const workflowStatus={state:'running',mode:'auto',cycleLimit:5,remainingCycles:4,automatic:automaticStatus};
    const f=await harness({panel:true,automaticStatus,workflowStatus});
    assert.equal(f.elements.get('workflowStatus').textContent.includes('Do not submit again'),warn);
    const message=f.elements.get('automaticStatus').textContent;
    if(warn)assert.match(message,/Review remained visible after the click.*broker acknowledgment.*Do not submit again/i);
    else assert.doesNotMatch(message,/Review remained visible|PRIVATE_CANARY/);
  }
});

for(const panel of [true,false])test('Manual and Auto show the same post-click feedback in '+(panel?'sidebar':'popup'),async()=>{
  for(const [side,receiptDiagnostic,notice] of [
    ['YES','review_quantity_error','Robinhood reported a quantity error.'],
    ['NO','review_gone','Original review disappeared before a receipt could be verified.'],
    ['YES','PRIVATE_CANARY',null]
  ]){
    const fixture=qualifyingCandidate(side);
    fixture.state.workflowPreferences={mode:'manual',limits:{minRating:5}};
    const manual=await harness({...fixture,panel,proposals:true,privateSnapshot:privateFixture(fixture),
      commitOutcome:{kind:'UNKNOWN',reason:'own_submission_unresolved',scope:'app-owned-entry',receiptDiagnostic}});
    const automaticStatus={state:'paused',reason:'execution_uncertain',lastReceipt:'awaiting_receipt',receiptDiagnostic};
    const auto=await harness({panel,automaticStatus,
      workflowStatus:{state:'running',mode:'auto',cycleLimit:5,remainingCycles:4,automatic:automaticStatus}});
    await manual.click('checkTicket');
    assert.equal(manual.elements.get(side.toLowerCase()+'SelectBUY').disabled,false);
    await manual.click(side.toLowerCase()+'SelectBUY');
    const messages=[manual.elements.get('manualOrderStatus').textContent,auto.elements.get('automaticStatus').textContent,
      auto.elements.get('workflowStatus').textContent];
    for(const message of messages){
      if(notice)assert.ok(message.includes(notice+' Submission is unconfirmed. Do not submit again. Check the order in Robinhood.'),message);
      assert.doesNotMatch(message,/PRIVATE_CANARY/);
    }
    assert.equal(manual.panelMessages.filter(m=>m.event==='COMMIT').length,1);
    assert.equal(auto.panelMessages.some(m=>m.event==='COMMIT'||m.event==='PREPARE'),false);
  }
});

test('Executions prioritizes a matching unreferenced completion over unrelated historical fills',async()=>{
  const now=Date.parse('2026-12-03T04:00:00Z');
  for(const match of [true,false]){
    const currentRound={roundKey:'current',contractFingerprint:'current-contract'};
    const executionBook={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',validatedAt:now,
      state:'blocked',reason:'own_submission_unresolved',receiptEvidence:'mixed',unreferencedCount:2,currentRound,
      observedCompletions:[{...currentRound,contractFingerprint:match?'current-contract':'other-contract'}],
      historyFills:[{side:'NO',quantity:1,priceCents:19,feeCents:2,observedAt:now,
        marketWindow:{start:'2026-12-03T03:30:00Z',end:'2026-12-03T03:45:00Z'}}]};
    const f=await harness({now,panel:true,executionBook});
    const message=f.elements.get('heldReceiptStatus').textContent;
    assert.match(message,match?/completion in this market.*reserved.*Do not repeat/:/1 of 2.*Predict history.*ownership unconfirmed/);
    assertPassivePanel(f);
  }
});

test('Executions distinguishes history fills from app ownership and preserves held costs',async()=>{
  const now=Date.parse('2026-12-03T04:00:00Z');
  for(const completionSeen of [true,false]){
    const executionBook={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',validatedAt:now,
      state:'blocked',reason:'own_submission_unresolved',receiptEvidence:'first_receipt_missing',unreferencedCount:2,
      historyFills:[{side:'NO',quantity:1,priceCents:19,feeCents:2,completionSeen,observedAt:now,
        marketWindow:{start:'2026-12-03T03:30:00Z',end:'2026-12-03T03:45:00Z'}}]};
    const f=await harness({now,panel:true,executionBook});
    const message=f.elements.get('heldReceiptStatus').textContent;
    assert.match(message,/1 of 2.*Predict history.*NO.*19¢.*2¢.*ownership unconfirmed.*reserved/i);
    assert.match(message,completionSeen?/completion observed/i:/history only/i);
    assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'||m.event==='PREPARE'),false);
  }
});

test('Settings and Executions describe held app receipt evidence without disclosing order details or changing controls',async()=>{
  const now=Date.parse('2026-12-03T04:00:00Z');
  const base={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',validatedAt:now,state:'blocked',reason:'own_submission_unresolved',
    readTargets:[{brokerOrderId:'private-order-reference'}]};
  for(const [change,expected] of [
    [{receiptEvidence:'known_reference'},/matching Robinhood order reference was saved for each unresolved attempt/],
    [{receiptEvidence:'known_reference',validatedAt:now-4999},/matching Robinhood order reference was saved for each unresolved attempt/],
    [{receiptEvidence:'first_receipt_missing'},/no matched receipt saved/],
    [{receiptEvidence:'first_receipt_missing',observedCompletions:[{}]},/completion without an order reference.*reserved/],
    [{receiptEvidence:'mixed'},/Some unresolved attempts had a matching Robinhood order reference. Others had no matched receipt saved/],
    [{receiptEvidence:'private-order-reference'},/cannot verify which Robinhood order references/],
    [{receiptEvidence:'known_reference',validatedAt:now-5000},/Last checked .*current status unverified.*matching Robinhood order reference was saved/],
    [{receiptEvidence:'known_reference',validatedAt:now+1},/cannot verify which Robinhood order references/],
    [{receiptEvidence:'known_reference',validatedAt:'unknown'},/cannot verify which Robinhood order references/],
    [{receiptEvidence:'known_reference',validatedAt:null},/cannot verify which Robinhood order references/],
    [{receiptEvidence:'known_reference',validatedAt:-1},/cannot verify which Robinhood order references/],
    [{receiptEvidence:'known_reference',authority:'unverified'},/cannot verify which Robinhood order references/],
    [{receiptEvidence:'known_reference',reason:'own_ledger_unavailable'},/cannot verify which Robinhood order references/],
    [{reason:'legacy_own_submission_unresolved'},/cannot verify which Robinhood order references/],
    [{state:'ready',reason:null,receiptEvidence:'first_receipt_missing'},null],
    [{reason:'own_fees_unknown',receiptEvidence:'known_reference'},null],
  ]){
    for(const panel of [false,true]){
      const f=await harness({now,panel,settings:!panel,executionBook:{...base,...change}});
      const status=f.elements.get(panel?'heldReceiptStatus':'ownPoolStatus').textContent;
      if(panel)assert.equal(f.elements.get('heldReceiptStatus').hidden,!expected);
      if(expected)assert.match(status,expected);else assert.doesNotMatch(status,/Robinhood order reference|matched receipt saved/);
      assert.doesNotMatch(status,/private-order-reference/);
      assert.equal(f.panelMessages.some(m=>m.type==='OWN_POOL_ENROLL'||m.event==='COMMIT'||m.event==='PREPARE'),false);
    }
  }
  const f=await harness({settings:true,now,workflowStatus:{startBlocker:'execution_uncertain'},
    executionBook:{...base,state:'ready',reason:null,validatedAt:now-5000}});
  assert.match(f.elements.get('ownPoolStatus').textContent,/cannot verify which Robinhood order references/);
});
test('Settings keeps only a verified receipt result as a dated observation after thirty seconds',async()=>{
  const now=Date.parse('2026-12-03T04:00:00Z');
  for(const [caseName,change,expected] of [
    ['known',{},/matching Robinhood order reference was saved/],
    ['missing',{receiptEvidence:'first_receipt_missing'},/no matched receipt saved/],
    ['matched',{receiptEvidence:'first_receipt_missing',unreferencedCount:1,
      historyFills:[{side:'YES',quantity:1,priceCents:18,feeCents:2,completionSeen:true,observedAt:now,
        marketWindow:{start:'2026-12-03T03:30:00Z',end:'2026-12-03T03:45:00Z'}}]},/match fills in Predict history/],
    ['mixed',{receiptEvidence:'mixed'},/Some unresolved attempts had a matching Robinhood order reference/],
    ['future at read',{validatedAt:now+100},null],
    ['invalid book',{reason:'own_ledger_unavailable'},null],
    ['unknown prior hold',{receiptEvidence:undefined},null],
    ['older non-hold',{state:'ready',reason:null},null],
  ]){
    const f=await harness({now,settings:true,executionBook:{schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',
      state:'blocked',reason:'own_submission_unresolved',validatedAt:now,receiptEvidence:'known_reference',...change}});
    const status=()=>f.elements.get('ownPoolStatus').textContent;
    assert.doesNotMatch(status(),/Last checked/);
    f.setNow(now+30000);f.render();await f.flush();
    if(expected){
      assert.ok(status().includes('Last checked '+new Date(now).toISOString()+' (current status unverified)'),caseName);
      assert.match(status(),expected);
    }else assert.doesNotMatch(status(),/Last checked|matching Robinhood order reference was saved|no matched receipt saved/,caseName);
    assert.equal(f.panelMessages.filter(m=>m.type==='OWN_POOL_STATUS').length,caseName==='invalid book'?2:1,caseName);
    assert.equal(f.panelMessages.some(m=>m.type==='OWN_POOL_ENROLL'||m.type==='privateTicket'),false,caseName);
  }
});
test('budget enrollment is explicit and missing enrolled history has distinct repair guidance',async()=>{
  const f=await harness({settings:true,executionBook:{scope:'app-owned-entry',state:'blocked',reason:'declared_pool_required'}});
  assert.match(f.elements.get('ownPoolStatus').textContent,/Set the app working budget in Settings/);await f.click('ownPoolEnroll');
  assert.equal(f.panelMessages.some(m=>m.type==='OWN_POOL_ENROLL'),false);
  f.edit('ownPoolBudget','5.25');f.edit('ownPoolConfirm',true,true);await f.click('ownPoolEnroll');
  const sent=f.panelMessages.find(m=>m.type==='OWN_POOL_ENROLL');assert.equal(sent.declaredCapCents,525);assert.equal(sent.declared,true);assert.equal(sent.noUnconfirmedAppOrders,true);
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.event==='PREPARE'||m.event==='COMMIT'),false);
  const broken=await harness({settings:true,executionBook:{scope:'app-owned-entry',state:'blocked',reason:'own_ledger_unavailable'}});
  assert.match(broken.elements.get('ownPoolStatus').textContent,/App order history needs repair/);assert.doesNotMatch(broken.elements.get('ownPoolStatus').textContent,/Set the app working budget/);
});
test('an ineligible side leaves the Review untouched until explicit cancellation',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture);
  const review=separateBuyReview(fixture,snapshot);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,privateOrder:{kind:'REVIEW_READY',review}});
  await f.click('checkTicket');
  assert.equal(f.elements.get('yesActionStrength').textContent,'6');
  assert.equal(f.elements.get('noActionStrength').textContent,'2');
  assert.equal(f.elements.get('noSelectBUY').disabled,true);
  assert.equal(f.elements.get('manualReviewCard').hidden,false);
  const requests=f.panelMessages.length;
  await f.click('noSelectBUY');
  assert.equal(f.panelMessages.length,requests);
  assert.equal(f.elements.get('manualReviewCard').hidden,false);
  await f.click('cancelManualReview');
  assert.equal(f.panelMessages.at(-1).event,'PAUSE');
  assert.equal(f.elements.get('manualReviewCard').hidden,true);
  await f.click('checkTicket');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  assert.equal(f.elements.get('noSelectBUY').disabled,true);
  assertPassivePanel(f);
});
test('a pending Jev Stop cannot prepare another candidate and unavailable gauges do not announce numeric strength',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),providerStopGate=deferred();fixture.state.liveSyncEnabled=true;
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),providerStopGate});
  await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  await f.click('yesSelectBUY');const stopping=f.click('toggleJev');await f.flush();await f.click('yesSelectBUY');
  assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='PREPARE').length,1);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);providerStopGate.resolve();await stopping;
  const empty=await harness({proposals:true});assert.equal(empty.elements.get('yesStrengthGauge').attributes['aria-valuenow'],undefined);
  assert.equal(empty.elements.get('yesStrengthGauge').attributes['aria-valuetext'],'Unavailable');
});
test('observer header compares fresh spot with the current target while Jev is stopped and formats cost without binary noise',async()=>{
  const fixture=estimateFixture(),f=await harness({...fixture,providerStatus:{configured:true,running:false,reportedCost:.10000000000000002}});
  assert.equal(f.elements.get('headerPriceComparison').attributes['data-relation'],'above');assert.match(f.elements.get('headerRelation').textContent,/Above target/);
  assert.equal(f.elements.get('usageCost').textContent,'$0.10');
  await f.setStorage({spot:spotObservation(fixture.state.spot.observedAt,'$63,713.28')});assert.equal(f.elements.get('headerRelation').textContent,'At target');
  f.setNow(fixture.now+31000);f.render();await f.flush();assert.equal(f.elements.get('headerPriceComparison').attributes['data-relation'],'unknown');
});

test('a selected eligible CLOSE has its own sell limit and strength despite an entry already being filled',async()=>{
  const fixture=candidateFixture('YES');fixture.providerStatus.lastForecast.probabilityYes=.1;fixture.state.liveSyncEnabled=true;
  const snapshot=privateFixture(fixture);snapshot.binding.mode='CLOSE';snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:1};
  Object.assign(snapshot.orders,{filledEntryQuantity:2,pendingCloseQuantity:1});
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,entryStatus:{state:'filled',hold:true}});
  await f.click('yesSelectCLOSE');assert.equal(f.elements.get('recommendationTitle').textContent,'CLOSE YES');
  assert.match(f.elements.get('signal').textContent,/sell limit 40¢.*exit value 10\/10/);
  assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='PREPARE').at(-1).proposal.mode,'CLOSE');
  await f.click('yesSelectHOLD');assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket').at(-2).event,'PAUSE');
  assert.equal(f.elements.get('recommendationTitle').textContent,'HOLD YES');
});

test('navigation invalidates current quote columns until the new round verifies without changing historical forecast inputs',async()=>{
  const fixture=estimateFixture(),f=await harness({...fixture});
  assert.equal(f.elements.get('yesAsk').textContent,'90¢');await f.setStorage({collectorReadyCommandId:null,observationBinding:null,collectorStatus:'finding_current_market'});
  assert.equal(f.elements.get('yesAsk').textContent,'—');assert.equal(f.elements.get('noAsk').textContent,'—');
  assert.match(f.elements.get('yesQuoteStatus').textContent,/Refreshing current market/);
  assert.equal(f.elements.get('yesRecommended').textContent,'—');assert.match(f.elements.get('yesHistoricalLimits').textContent,/preferred 58¢/);
});

test('five verified quarters reset the market clock independently of stale collector status and a completed analysis session',async()=>{
  const fixture=estimateFixture(),f=await harness({...fixture,panel:true,providerStatus:{...fixture.providerStatus,
    settings:{intervalSeconds:5,roundLimit:5},analysisSession:{phase:'completed',limit:5,elapsedWindows:5,deadline:fixture.now-60000}}});
  const starts=['6:30','6:45','7:00','7:15','7:30'],ends=['6:45','7:00','7:15','7:30','7:45'];
  for(let index=0;index<5;index++){
    const title=`BTC 15 min · ${starts[index]}–${ends[index]} PM EST`;
    const about=`Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${ends[index]} PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${starts[index]} PM EST on November 14, 2026, then the market resolves to Yes.`;
    const terms=Market.parseAbout(about,title,null),now=Date.parse(terms.window.start)+1000,at=new Date(now).toISOString();
    f.setNow(now);
    const current=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/round-'+index,title,
      window:terms.window,terms,observedAt:at,pairs:[]});
    await f.setStorage({observation:current,observationBinding:{collectorCommandId:1,eventTabId:1,
      sourceUrl:current.sourceUrl,roundKey:current.roundKey},collectorReadyCommandId:1,collectorStatus:'finding_current_market'});
    f.render();await f.flush();
    assert.equal(f.elements.get('countdown').textContent,'14:59');assert.equal(f.elements.get('event').textContent,title);
    assert.notEqual(f.elements.get('recommendationTitle').textContent,'Finding current market');
    assert.match(f.elements.get('analysisSessionStatus').textContent,/5\/5 elapsed windows · completed/);
    assert.equal(Number(f.elements.get('providerInterval').value),5);
    assert.match(f.elements.get('automaticStatus').textContent,/DISARMED/);
    f.setNow(now+1000);f.render();assert.equal(f.elements.get('countdown').textContent,'14:58');
  }
  await f.setStorage({observationBinding:null});
  assert.equal(f.elements.get('recommendationTitle').textContent,'Finding current market');
  assert.equal(f.elements.get('countdown').textContent,'14:58');
  assert.equal(f.panelMessages.some(message=>message.type==='AUTO_ARM'),false);
  assert.equal(f.providerRequests.some(request=>request.url.endsWith('/settings')),false);
  assert.equal(f.modelTicks(),0);
});

test('closing BRTI target shows both actual quotes, ages them and clears the expired round',async()=>{
  const o=observation(),now=Date.parse(o.observedAt),at=new Date(now).toISOString();
  const about="Will BTC be at or above the $63,713.28 target price at the end of the 15-minute window (6:30 PM - 6:45 PM EST)? "
    +"The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "
    +"Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:45 PM EST on Saturday, November 14, 2026.";
  o.terms=Market.parseAbout(about,o.title,null);
  const evidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId:'22222222-2222-4222-8222-222222222222',symbol:'BTC15M-26NOV141845-45',
    sourceUrl:o.sourceUrl,roundKey:Market.roundKey(o.window,'63,713.28',o.sourceUrl),sourceUpdatedAt:at,
    receivedAt:at,validatedAt:at,metadataReceivedAt:at,identityVerifiedAt:at,quoteState:'inactive',
    eventState:'ARSENAL_EVENT_STATE_ACTIVE',contractTradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'};
  o.pairs=['YES','NO'].map((side,i)=>({...o.pairs[0],side,bid:i?54:42,ask:i?55:43,
    observedAt:at,provenance:'companion-public-book',quoteEvidence:{...evidence}}));
  const fixture={now,state:{enabled:true,observation:o,spot:spotObservation(at)}};
  const native=privateFixture(fixture);
  native.binding.side='NO';
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:native,
    observerConnection:{connected:false,lastDisconnectReason:'capture_ack_timeout'}});
  for(let i=0;i<2;i++){f.render();await f.flush();}
  const direction=f.elements.get('buyDirection');
  assert.equal(direction.hidden,false);
  assert.match(direction.textContent,/YES = Up · NO = Down · Selected on Robinhood — Down/);
  assert.match(f.elements.get('companionState').textContent,/Capture timed out/);
  native.binding.roundKey='previous-window';
  f.render();await f.flush();f.render();
  assert.match(direction.textContent,/Up preview by default/);
  assert.equal(f.panelMessages.some(message=>message.event==='PREPARE'||message.event==='COMMIT'),false);
  const cells=()=>['yesBid','yesAsk','noBid','noAsk'].map(id=>f.elements.get(id).textContent);
  assert.deepEqual(cells(),['42¢','43¢','54¢','55¢']);
  for(const side of ['yes','no'])assert.match(f.elements.get(side+'QuoteStatus').textContent,/Quote capture fresh/);
  f.setNow(now+5000);f.render();await f.flush();
  for(const side of ['yes','no'])assert.match(f.elements.get(side+'QuoteStatus').textContent,/Quote capture stale/);
  f.setNow(Date.parse(o.window.end));f.render();await f.flush();
  assert.equal(direction.hidden,true);
  assert.equal(direction.textContent,'');
  assert.deepEqual(cells(),['—','—','—','—']);
});

test('both companion book quotes display their verified source and retain observed estimate values',async()=>{
  const fixture=estimateFixture(),o=fixture.state.observation,at=o.observedAt;
  const evidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId:'22222222-2222-4222-8222-222222222222',symbol:'KXBTC15M-SYNTHETIC',
    sourceUrl:o.sourceUrl,roundKey:o.roundKey,sourceUpdatedAt:at,receivedAt:at,validatedAt:at,
    metadataReceivedAt:at,identityVerifiedAt:at};
  o.pairs=['YES','NO'].map((side,index)=>({...o.pairs[0],side,bid:index?54:42,ask:index?55:43,
    observedAt:at,provenance:'companion-public-book',quoteEvidence:{...evidence}}));
  fixture.providerStatus.lastForecast.inputObservation={...o,spotContext:fixture.state.spot};
  const f=await harness({...fixture,panel:true});
  assert.equal(f.elements.get('yesAsk').textContent,'43¢');assert.equal(f.elements.get('noAsk').textContent,'55¢');
  for(const side of ['yes','no']){
    assert.match(f.elements.get(side+'QuoteStatus').textContent,/Robinhood public book · current market verified/);
    assert.notEqual(f.elements.get(side+'Recommended').textContent,'—');
  }
  assert.match(f.elements.get('comparisonStatus').textContent,/estimated original scenario value/);
});

test('current candidate limit follows eligible YES and NO quotes while original forecast targets stay historical',async()=>{
  for(const [side,original,initial,moves]of [['YES',42,45,[36,48]],['NO',57,60,[50,65]]]){
    const fixture=candidateFixture(side),commitGate=deferred(),prefix=side.toLowerCase();
    const forecast=JSON.stringify(fixture.providerStatus.lastForecast);
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),commitGate,
      workflowStatus:{limits:{minRating:1}}});
    await f.click('checkTicket');
    assert.equal(f.elements.get('recommendationTitle').textContent,'BUY '+side);
    assert.equal(f.elements.get(prefix+'Recommended').textContent,initial+'¢');
    assert.equal(f.elements.get('proposalLimit').textContent,initial+'¢');
    assert.equal(f.elements.get('proposalStatus').textContent,side+' · Current entry candidate at '+initial+'¢. All gates still apply.');
    const historical=f.elements.get(prefix+'HistoricalLimits').textContent;
    assert.match(historical,new RegExp('preferred '+original+'¢'));
    for(const [index,bid]of moves.entries()){
      const now=fixture.now+(index+1)*1000,at=new Date(now).toISOString();
      const current=PublicRecords.sanitizeObservation(pairedObservation({...fixture.state.observation,observedAt:at,
        pairs:fixture.state.observation.pairs.map(pair=>({...pair,observedAt:at,...(pair.side===side?{bid,ask:bid+2}:{})}))}));
      f.setNow(now);f.updatePrivate(privateFixture({now,state:{observation:current}}));
      await f.setStorage({observation:current,spot:spotObservation(at)});f.render();await f.flush();await f.click('checkTicket');
      assert.equal(f.elements.get('recommendationTitle').textContent,'BUY '+side);
      assert.equal(f.elements.get('proposalLimit').textContent,(bid+2)+'¢');
      assert.equal(f.elements.get('proposalStatus').textContent,side+' · Current entry candidate at '+(bid+2)+'¢. All gates still apply.');
      assert.equal(f.elements.get(prefix+'Recommended').textContent,(bid+2)+'¢');
      assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
      assert.equal(f.elements.get(prefix+'HistoricalLimits').textContent,historical);
    }
    const chosen=f.click(prefix+'SelectBUY');await f.flush();
    const prepared=f.panelMessages.filter(message=>message.type==='privateTicket'&&message.event==='PREPARE');
    assert.equal(prepared.length,1);assert.equal(prepared[0].proposal.side,side);
    const final=moves.at(-1)+2;
    assert.equal(prepared[0].proposal.limits.recommendedCents,final);assert.equal(prepared[0].proposal.quantity,1);
    assert.equal(f.elements.get('proposalLimit').textContent,final+'¢');
    assert.equal(f.elements.get(prefix+'Recommended').textContent,final+'¢');
    assert.match(f.elements.get('manualReviewTerms').textContent,new RegExp('BUY '+side+' · 1 contracts'));
    assert.match(f.elements.get('manualReviewTerms').textContent,new RegExp('Limit \\$0\\.'+final+' · Fees \\$0\\.02'));
    assert.equal(f.elements.get(prefix+'HistoricalLimits').textContent,historical);
    assert.equal(JSON.stringify(fixture.providerStatus.lastForecast),forecast);
    commitGate.resolve();await chosen;
    assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED.*order pending/);
    assert.equal(f.panelMessages.filter(message=>message.event==='COMMIT').length,1);
  }
});

for(const side of ['YES','NO'])test('account entry keeps a 52¢ '+side+' ask blocked even at the lowest EV trigger',async()=>{
  const fixture=candidateFixture(side,side==='YES'?{bid:50,ask:52}:{bid:48,ask:50}),snapshot=privateFixture(fixture);
  for(const sample of [null,[0,0],[80,20]]){
    const book=ownedBookFixture(fixture,snapshot);
    if(sample)book.evHistory=tradeHistoryBook(fixture.now,...sample).evHistory;
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book,workflowStatus:{limits:{minRating:1}}});
    await f.click('checkTicket');
    const prefix=side.toLowerCase();
    assert.match(f.elements.get(prefix+'SignalMath').textContent,/-6\.00% of possible payouts/);
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,true);
    assert.equal(f.elements.get('recommendationTitle').textContent,'WAIT');
    await f.click(prefix+'SelectBUY');
    assertPassivePanel(f);
  }
});

test('current candidate clears a raw BUY YES at the no-data ceiling and after a verified loss',async()=>{
  const fixture=candidateFixture('YES',{bid:44,ask:46}),snapshot=privateFixture(fixture);
  assert.equal(fixture.providerStatus.recommendation.action,'BUY YES');
  for(const losses of [0,1]){
    const book={...ownedBookFixture(fixture,snapshot),evHistory:tradeHistoryBook(fixture.now,0,losses).evHistory};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,executionBook:book});
    await f.click('checkTicket');
    const text=id=>f.elements.get(id).textContent;
    assert.equal(text('recommendationTitle'),'WAIT');
    assert.equal(text('proposalLimit'),'—');
    assert.equal(text('proposalStatus'),'WAIT · historical analysis only. No eligible current entry.');
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    assert.match(text('yesFillState'),new RegExp('46¢.*'+(losses?44:45)+'¢.*positive edge'));
    assert.equal(text('evSample'),losses?'49 wins · 51 losses':'50 wins · 50 losses');
  }
});

test('current candidate limit clears when no entry is eligible and stale or unknown private data cannot prepare',async()=>{
  for(const reason of ['unaffordable','stale','private-unknown']){
    const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture);
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot});
    await f.click('checkTicket');
    assert.equal(f.elements.get('proposalLimit').textContent,'45¢');
    assert.equal(f.elements.get('yesSelectBUY').disabled,false);
    if(reason==='unaffordable')await f.setStorage({observation:{...fixture.state.observation,
      pairs:fixture.state.observation.pairs.map(pair=>({...pair,bid:98,ask:99}))}});
    if(reason==='stale')f.setNow(fixture.now+5000);
    if(reason==='private-unknown'){f.updatePrivate({...snapshot,position:{state:'unknown'},orders:{state:'unknown'}});await f.click('checkTicket');}
    f.render();await f.flush();
    assert.equal(f.elements.get('proposalLimit').textContent,'—',reason);
    assert.equal(f.elements.get('yesSelectBUY').disabled,true,reason);
    await f.click('yesSelectBUY');
    assert.equal(f.panelMessages.some(message=>['PREPARE','COMMIT'].includes(message.event)),false,reason);
  }
});

test('manual card choice prepares and submits exactly once, never from render or refresh',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),commitGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),commitGate});
  const events=()=>f.panelMessages.filter(m=>m.type==='privateTicket');
  f.render();await f.flush();assert.equal(events().some(m=>['PREPARE','COMMIT','ARM'].includes(m.event)),false);
  const chosen=f.click('yesSelectBUY');await f.flush();
  assert.deepEqual(events().filter(m=>m.event!=='READ').map(m=>m.event),['PAUSE','PREPARE','COMMIT']);
  const prepared=events().find(m=>m.event==='PREPARE');assert.equal(prepared.proposal.side,'YES');assert.equal(prepared.proposal.quantity,1);
  assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTING/);
  assert.match(f.elements.get('manualReviewTerms').textContent,/BUY YES · 1 contracts/);
  assert.match(f.elements.get('manualReviewTerms').textContent,/Fees \$0\.02/);
  assert.match(f.elements.get('manualReviewTerms').textContent,/Good till date/);
  await f.click('yesSelectBUY');await f.click('submitManualOrder');
  for(let i=0;i<3;i++){f.render();await f.flush();}
  assert.equal(events().filter(m=>m.event==='PREPARE').length,1);assert.equal(events().filter(m=>m.event==='COMMIT').length,1);
  assert.equal(events().find(m=>m.event==='COMMIT').reviewId,'fixture-review');
  commitGate.resolve();await chosen;
  assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED.*order pending/);
  assert.match(f.elements.get('positionStatus').textContent,/No matching position/,'submission does not invent a fill');
});

test('unknown submission outcomes remain visible and are never replayed by refresh or a second submit click',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
    commitOutcome:{kind:'UNKNOWN',reason:'submission_outcome_unconfirmed'}});
  await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  await f.click('yesSelectBUY');await f.click('submitManualOrder');
  for(let i=0;i<3;i++){f.render();await f.flush();await f.click('submitManualOrder');}
  assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='COMMIT').length,1);
  assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='PREPARE').length,1);
  assert.match(f.elements.get('manualOrderStatus').textContent,/UNKNOWN.*submission outcome unconfirmed/);
  assert.equal(f.elements.get('submitManualOrder').disabled,true);
});

test('Manual shows the quantity error only on the attempted side and never retries an uncertain buy',async()=>{
  const fixture=candidateFixture('NO'),snapshot=privateFixture(fixture);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,
    commitOutcome:{kind:'UNKNOWN',reason:'own_submission_unresolved',scope:'app-owned-entry',receiptDiagnostic:'review_quantity_error'}});
  await f.click('checkTicket');assert.equal(f.elements.get('noSelectBUY').disabled,false);
  await f.click('noSelectBUY');
  assert.match(f.elements.get('noFillState').textContent,/quantity error.*unconfirmed/);
  assert.doesNotMatch(f.elements.get('yesFillState').textContent,/quantity error/);
  assert.match(f.elements.get('manualOrderStatus').textContent,/UNKNOWN.*quantity error/);
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
  await f.setStorage({collectorReadyCommandId:null,observationBinding:null,collectorStatus:'finding_current_market'});
  assert.doesNotMatch(f.elements.get('noFillState').textContent,/quantity error/);
});

for(const side of ['YES','NO']){
  for(const [failure,reply,expected] of [
    ['missing snapshot',{status:{kind:'PAUSED'},order:{kind:'PAUSED'}},/ticket check.*could not verify/i],
    ['uncertain read',{status:{kind:'UNKNOWN',reason:'private_read_unavailable'},order:{kind:'UNKNOWN'}},/ticket check.*could not verify/i],
    ['another pending order',{status:{kind:'PAUSED',reason:'native_order_pending'}},/ticket check.*order.*pending/i],
    ['unconfirmed pause',{status:{kind:'UNKNOWN',reason:'private_read_unavailable'}},/ticket check.*pause.*unconfirmed/i]
  ])test(`Manual Buy ${side} explains ${failure} after a fresh passive read`,async()=>{
    const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot=privateFixture(fixture);
    const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot};
    const f=await harness(options);await f.click('checkTicket');
    const prefix=side.toLowerCase(),card=()=>f.elements.get(prefix+'FillState').textContent;
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
    if(failure==='unconfirmed pause')options.privateReplies={PAUSE:{status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}}};
    options.readReply=reply;
    await f.click(prefix+'SelectBUY');
    assert.match(card(),new RegExp('Last Buy '+side));
    options.readReply=null;f.render();await f.flush();
    assert.match(card(),expected);
    assert.match(card(),/Robinhood history/);
    assert.doesNotMatch(card(),/retry|try again|not submitted|no final click/i);
    assert.doesNotMatch(f.elements.get((side==='YES'?'no':'yes')+'FillState').textContent,/Last Buy/);
    assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
    await f.setStorage({observationBinding:null,collectorReadyCommandId:null,collectorStatus:'finding_current_market'});
    assert.doesNotMatch(card(),/Last Buy/);
  });

  for(const [reason,explanation] of [
    ['ticket_target_pending',/Robinhood still displays \$TBD\. Waiting for a verified ticket/],
    ['ticket_contract_identity',/could not match the Robinhood ticket to this market/i]
  ])test(`Manual Buy ${side} explains ${reason} in the ticket check and after preparation`,async()=>{
    const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot={...privateFixture(fixture),ticket:{verified:false,reason}};
    const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,
      privateReplies:{PREPARE:{snapshot,status:{kind:'PAUSED'},order:{kind:'PAUSED',reason}}}};
    const f=await harness(options);await f.click('checkTicket');
    assert.match(f.elements.get('ticketDiagnostic').textContent,explanation);
    const prefix=side.toLowerCase(),card=()=>f.elements.get(prefix+'FillState').textContent;
    await f.click(prefix+'SelectBUY');
    options.readReply={snapshot:privateFixture(fixture),status:{kind:'PAUSED'},order:{kind:'PAUSED'}};
    await f.click('checkTicket');
    assert.match(card(),new RegExp('Last Buy '+side+' stopped during form preparation'));
    assert.match(card(),explanation);
    assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);
    assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'),false);
    f.setNow(fixture.now+30000);f.render();
    assert.doesNotMatch(card(),/Last Buy/);
  });
}

test('Manual preparation failure stays on the affected card across passive reads only for the same ticket',async()=>{
  const fixture=candidateFixture('NO'),snapshot=privateFixture(fixture);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,
    privateReplies:{PREPARE:{snapshot,status:{kind:'PAUSED'},order:{kind:'PAUSED',reason:'ticket_quantity_unverified'}}}});
  await f.click('checkTicket');assert.equal(f.elements.get('noSelectBUY').disabled,false);
  await f.click('noSelectBUY');await f.click('checkTicket');f.render();
  assert.match(f.elements.get('noFillState').textContent,/Last Buy NO stopped during form preparation.*ticket quantity unverified/);
  assert.doesNotMatch(f.elements.get('yesFillState').textContent,/Last Buy/);
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,0);
  await f.setStorage({collectorCommandId:fixture.state.collectorCommandId+1});
  assert.doesNotMatch(f.elements.get('noFillState').textContent,/Last Buy/);
});

test('a compact completion reports Done separately and keeps the order reference unresolved',async()=>{
  for(const dismissed of [true,false]){
    const fixture=candidateFixture('NO'),snapshot=privateFixture(fixture);
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,
      commitOutcome:{kind:'UNKNOWN',reason:'own_submission_unresolved',scope:'app-owned-entry',
        receiptDiagnostic:dismissed?'completion_dismissed':'completion_recorded'}});
    await f.click('checkTicket');assert.equal(f.elements.get('noSelectBUY').disabled,false);
    await f.click('noSelectBUY');
    const card=f.elements.get('noFillState').textContent;
    assert.match(card,dismissed?/dismissed Done/:/could not confirm Done/);
    assert.match(card,/reference is pending.*reserved.*Do not repeat/);
    assert.doesNotMatch(f.elements.get('yesFillState').textContent,/dismissed Done|confirm Done/);
    assert.match(f.elements.get('manualOrderStatus').textContent,/UNKNOWN.*completed purchase/);
    assert.equal(f.elements.get('submitManualOrder').disabled,true);
    assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
  }
});

test('receipt diagnostic stays visible for the current Manual unknown across passive reads',async()=>{
  const fixture=candidateFixture('NO'),snapshot=privateFixture(fixture);
  const unknown={kind:'UNKNOWN',reason:'own_submission_unresolved',scope:'app-owned-entry'};
  const readReply={snapshot,status:{kind:'PAUSED'},order:{kind:'IDLE'}};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,readReply,
    commitOutcome:{...unknown,receiptDiagnostic:'review_gone'}});
  await f.click('checkTicket');assert.equal(f.elements.get('noSelectBUY').disabled,false);
  await f.click('noSelectBUY');
  const status=()=>f.elements.get('manualOrderStatus').textContent;
  assert.match(status(),/UNKNOWN.*own submission unresolved.*Original review disappeared/);
  readReply.order=unknown;
  await f.click('checkTicket');
  assert.match(status(),/UNKNOWN.*own submission unresolved.*Original review disappeared/);
  assert.equal(f.elements.get('submitManualOrder').disabled,true);
  assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='COMMIT').length,1);
  readReply.order={kind:'FILLED'};
  await f.click('checkTicket');
  assert.equal(status(),'Order preparation: FILLED');
  readReply.order=unknown;
  await f.click('checkTicket');
  assert.equal(status(),'Order preparation: UNKNOWN · own submission unresolved');
});

test('receipt diagnostic from a delayed commit cannot overwrite the next collector context',async()=>{
  const fixture=candidateFixture('NO'),commitGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),commitGate,
    commitOutcome:{kind:'UNKNOWN',reason:'own_submission_unresolved',scope:'app-owned-entry',receiptDiagnostic:'review_gone'}});
  await f.click('checkTicket');assert.equal(f.elements.get('noSelectBUY').disabled,false);
  const selected=f.click('noSelectBUY');await f.flush();
  assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='COMMIT').length,1);
  await f.setStorage({collectorCommandId:fixture.state.collectorCommandId+1});
  commitGate.resolve();await selected;
  assert.doesNotMatch(f.elements.get('manualOrderStatus').textContent,/Original review disappeared/);
});

for(const transition of ['clear-first','read-first','reply-during-clear','reply-after-rebind','different-commit-document']){
  test(`receipt diagnostic stays with the original document through ${transition}`,async()=>{
    const fixture=candidateFixture('NO'),snapshot=privateFixture(fixture);
    const replacement={...snapshot,binding:{...snapshot.binding,documentId:'replacement'}};
    const unknown={kind:'UNKNOWN',reason:'own_submission_unresolved',scope:'app-owned-entry'};
    const diagnosed={...unknown,receiptDiagnostic:'review_gone'};
    const readReply={snapshot,status:{kind:'PAUSED'},order:{kind:'IDLE'}};
    const delayed=transition.startsWith('reply-'),commitGate=delayed?deferred():null;
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,readReply,commitGate,
      commitOutcome:diagnosed,privateReplies:transition==='different-commit-document'?{COMMIT:{snapshot:replacement,status:{kind:'PAUSED'},order:diagnosed}}:undefined});
    const bound=f.state.observationBinding;
    const clear=()=>f.setStorage({collectorReadyCommandId:null,observationBinding:null,collectorStatus:'finding_current_market'});
    const rebind=()=>f.setStorage({collectorReadyCommandId:f.state.collectorCommandId,observationBinding:{...bound}});
    const status=()=>f.elements.get('manualOrderStatus').textContent;
    const onlyUnknown=()=>assert.equal(status(),'Order preparation: UNKNOWN · own submission unresolved');
    await f.click('checkTicket');assert.equal(f.elements.get('noSelectBUY').disabled,false);
    const submitted=f.click('noSelectBUY');await f.flush();
    assert.equal(f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='COMMIT').length,1);
    if(delayed){
      await clear();
      if(transition==='reply-after-rebind')await rebind();
      commitGate.resolve();await submitted;onlyUnknown();
    }else{
      await submitted;
      if(transition==='different-commit-document'){onlyUnknown();return;}
      assert.match(status(),/Original review disappeared/);
      if(transition==='clear-first'){await clear();onlyUnknown();await rebind();onlyUnknown();}
    }
    readReply.snapshot=replacement;readReply.order=unknown;
    await f.click('checkTicket');onlyUnknown();
    await rebind();onlyUnknown();
    assert.equal(f.elements.get('submitManualOrder').disabled,true);
  });
}

test('pausing Jev preserves observations but close requires a fresh valid Manual run after coherent Stop',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture);
  snapshot.binding.mode='CLOSE';snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  snapshot.orders.filledEntryQuantity=2;
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,entryStatus:{state:'filled',hold:true}});
  const observed=fixture.state.observation;
  const twoSides={...observed,pairs:[observed.pairs[0],{...observed.pairs[1],bid:39,ask:40}]};
  await f.setStorage({...observerHealthSample(twoSides,fixture.now,1),observerConnection:observerHealthConnection(fixture.now)});
  await f.click('toggleJev');assert.equal(f.state.enabled,true);
  assert.equal(f.commands.some(command=>command.active===false),false);
  const at=new Date(fixture.now+1000).toISOString();f.setNow(fixture.now+1000);
  await f.setStorage({...observerHealthSample(twoSides,fixture.now+1000,2),spot:spotObservation(at,'$63,810.00')});
  snapshot.observedAt=at;f.render();await f.flush();
  assert.match(f.elements.get('jevStatus').textContent,/Stopped/);
  assert.match(f.elements.get('sourceHealth').textContent,/Fresh paired data/);
  assert.equal(f.elements.get('yesSelectBUY_MORE').disabled,true);
  assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_STOP').length,1);
  assert.equal(f.elements.get('yesSelectCLOSE').disabled,true);
  await f.click('yesSelectCLOSE');assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,0);
  await f.click('toggleJev');await f.click('checkTicket');
  const start=f.panelMessages.filter(m=>m.type==='WORKFLOW_START').at(-1);assert.equal(start.mode,'manual');assert.equal(start.cycleLimit,5);
  assert.equal(f.elements.get('yesSelectCLOSE').disabled,false);
  await f.click('yesSelectCLOSE');
  const prepared=f.panelMessages.filter(m=>m.type==='privateTicket'&&m.event==='PREPARE');
  assert.equal(prepared.length,1);assert.equal(prepared[0].proposal.mode,'CLOSE');
  assert.equal(prepared[0].proposal.quantity,2);
  assert.match(f.elements.get('manualOrderStatus').textContent,/SUBMITTED/);
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
  assert.equal(f.modelTicks(),0);
});

test('recent timestamps alone cannot enable a manual entry without paired live source evidence',async()=>{
  for(const missing of ['pair','event-source','spot-source']) {
    const fixture=withManualMinimum(candidateFixture('YES'),6);
    if(missing==='pair')delete fixture.state.observation.acquisition;
    if(missing==='event-source')fixture.state.observation.sourceHealth={...freshSource(fixture.state.observation.observedAt),sourceStatus:'unknown',lastSourceUpdateAt:null};
    if(missing==='spot-source')fixture.state.spot={...fixture.state.spot,lastSourceUpdateAt:new Date(fixture.now-5000).toISOString()};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
    await f.click('checkTicket');
    assert.equal(f.elements.get('yesSelectBUY').disabled,true,missing);
    await f.click('yesSelectBUY');
    assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'||m.event==='COMMIT'),false,missing);
    assert.match(f.elements.get('yesFillState').textContent,/live inputs unavailable/i,missing);
  }
});

test('freshness labels distinguish a new capture from a stale original source update',async()=>{
  for(const reported of ['stale','fresh']){
    const fixture=estimateFixture(),updated='2026-11-14T23:33:39.000Z';
    fixture.state.observation.sourceHealth={...freshSource(fixture.state.observation.observedAt),sourceStatus:reported,lastSourceUpdateAt:updated};
    fixture.state.spot={...fixture.state.spot,sourceStatus:reported,lastSourceUpdateAt:updated};
    const f=await harness({...fixture,panel:true});
    await f.setStorage({observerConnection:observerHealthConnection(fixture.now)});
    assert.equal(f.elements.get('observationDataStatus').textContent,'Market data stale');
    assert.equal(f.elements.get('observed').textContent,'Event captured 2026-11-14T23:34:00.000Z · 0s old. Source stale · last update 21s old (2026-11-14T23:33:39.000Z).');
    assert.match(f.elements.get('spot').textContent,/captured 0s old\. Source stale · last update 21s old/);
    assert.match(f.elements.get('sourceHealth').textContent,/Event source: stale · BTC source: stale/);
    assert.equal(f.state.spot.lastSourceUpdateAt,updated);
    assert.equal(f.state.observation.sourceHealth.lastSourceUpdateAt,updated);
  }
});

test('freshness labels preserve unknown sources and keep current BTC visible while the event refreshes',async()=>{
  const fixture=estimateFixture();
  fixture.state.observation.sourceHealth={sourceStatus:'unknown',lastReadAt:fixture.state.observation.observedAt,lastSourceUpdateAt:null};
  fixture.state.spot={...fixture.state.spot,sourceStatus:'unknown',lastSourceUpdateAt:null};
  const f=await harness({...fixture,panel:true});
  assert.match(f.elements.get('observed').textContent,/Source unknown · last update unverified/);
  assert.match(f.elements.get('spot').textContent,/Source unknown · last update unverified/);
  assert.doesNotMatch(f.elements.get('sourceHealth').textContent,/Fresh paired data/);
  await f.setStorage({observation:null,collectorReadyCommandId:null,spot:spotObservation('2026-11-14T23:34:00Z','$63,810.00'),
    observerConnection:observerHealthConnection(fixture.now)});
  assert.equal(f.elements.get('observationDataStatus').textContent,'Finding current market');
  assert.equal(f.elements.get('headerSpotPrice').textContent,'$63,810.00');assert.equal(f.elements.get('spotPrice').textContent,'$63,810.00');
  assert.equal(f.elements.get('yesAsk').textContent,'—');assert.equal(f.elements.get('noAsk').textContent,'—');
  assert.match(f.elements.get('spot').textContent,/BTC context \$63,810\.00 · captured 0s old\. Source fresh/);
  assert.match(f.elements.get('sourceHealth').textContent,/Event source: unknown · BTC source: fresh/);
});

test('freshness labels age source evidence at five seconds without altering stored timestamps',async()=>{
  const fixture=estimateFixture(),f=await harness({...fixture,panel:true});
  assert.match(f.elements.get('spot').textContent,/Source fresh/);
  f.setNow(fixture.now+5000);f.render();await f.flush();
  assert.match(f.elements.get('spot').textContent,/captured 5s old\. Source stale · last update 5s old/);
  assert.match(f.elements.get('sourceHealth').textContent,/Event source: stale · BTC source: stale/);
  assert.equal(f.state.spot.lastSourceUpdateAt,'2026-11-14T23:34:00Z');
});

test('manual pause label identifies manual actions without implying observations are paused',async()=>{
  const fixture=candidateFixture('YES');
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),privateOrder:{kind:'PAUSED',reason:'observation_or_session_changed'}});
  await f.click('checkTicket');
  assert.equal(f.elements.get('manualOrderStatus').textContent,'Order preparation: PAUSED · observation or session changed');
  assert.equal(f.elements.get('observationDataStatus').textContent,'Waiting for Observer connection');assert.equal(f.state.enabled,true);
});

test('current actual quote cells stay visible when event or BTC source eligibility is stale',async()=>{
  for(const staleSource of ['event','BTC']){
    const fixture=candidateFixture('YES'),updated=new Date(fixture.now-21000).toISOString();
    fixture.state.observation.pairs=fixture.state.observation.pairs.map(pair=>pair.side==='NO'?{...pair,bid:65,ask:66}:pair);
    const clean=PublicRecords.sanitizeObservation(fixture.state.observation);
    fixture.state.observationBinding={collectorCommandId:1,eventTabId:1,sourceUrl:clean.sourceUrl,roundKey:clean.roundKey};
    fixture.state.collectorReadyCommandId=null;
    if(staleSource==='event')fixture.state.observation.sourceHealth={...fixture.state.observation.sourceHealth,sourceStatus:'stale',lastSourceUpdateAt:updated};
    else fixture.state.spot={...fixture.state.spot,sourceStatus:'stale',lastSourceUpdateAt:updated};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
    await f.setStorage({observerConnection:observerHealthConnection(fixture.now)});
    const original=JSON.stringify(f.state.observation);
    assert.equal(f.elements.get('yesBid').textContent,`${clean.pairs[0].bid}¢`);
    assert.equal(f.elements.get('yesAsk').textContent,`${clean.pairs[0].ask}¢`);
    assert.equal(f.elements.get('noBid').textContent,'65¢');assert.equal(f.elements.get('noAsk').textContent,'66¢');
    assert.match(f.elements.get('yesQuoteStatus').textContent,/Quote capture fresh · 0s old/);
    assert.match(f.elements.get('yesQuoteStatus').textContent,staleSource==='event'?/Event source stale · last update 21s old/:/Event source fresh · last update 0s old/);
    assert.match(f.elements.get('sourceHealth').textContent,staleSource==='event'?/Event source: stale/:/BTC source: stale/);
    assert.equal(f.elements.get('observationDataStatus').textContent,`${staleSource==='event'?'Market data':'BTC spot'} stale`);
    await f.click('checkTicket');assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    f.render();await f.flush();assert.equal(JSON.stringify(f.state.observation),original);
    assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'||m.event==='COMMIT'),false);assert.equal(f.modelTicks(),0);
  }
});

test('actual quote display rejects missing or mismatched observation binding and expired rounds',async t=>{
  for(const invalid of ['missing','command','tab','source','round','expired','futureQuote'])await t.test(invalid,async()=>{
    const fixture=estimateFixture(),o=fixture.state.observation;
    const binding={collectorCommandId:1,eventTabId:1,sourceUrl:o.sourceUrl,roundKey:o.roundKey};
    if(invalid==='command')binding.collectorCommandId=2;
    if(invalid==='tab')binding.eventTabId=2;
    if(invalid==='source')binding.sourceUrl='https://robinhood.com/events/other';
    if(invalid==='round')binding.roundKey='different-round';
    if(invalid==='expired')fixture.now=Date.parse(o.window.end);
    if(invalid==='futureQuote')o.pairs=o.pairs.map(pair=>({...pair,observedAt:new Date(fixture.now+1000).toISOString()}));
    fixture.state.observationBinding=invalid==='missing'?null:binding;
    const f=await harness({...fixture,panel:true});
    for(const id of ['yesBid','yesAsk','noBid','noAsk'])assert.equal(f.elements.get(id).textContent,'—',id);
    assert.equal(f.elements.get('yesRecommended').textContent,'—');assert.match(f.elements.get('yesHistoricalLimits').textContent,/preferred 58¢/);
  });
});

test('actual public feed quotes name their provenance and keep original source timestamps',async()=>{
  const fixture=estimateFixture(),o=fixture.state.observation,updated=new Date(fixture.now-1000).toISOString();
  const evidence={kind:'public-marketdata',sourceUrl:o.sourceUrl,roundKey:o.roundKey,
    eventId:'11111111-1111-4111-8111-111111111111',instrumentId:'22222222-2222-4222-8222-222222222222',
    symbol:'KXBTC15M-26NOV141845-45',sourceUpdatedAt:updated,receivedAt:o.observedAt,validatedAt:o.observedAt,domCorroboratedSide:'YES'};
  o.exchangeContractId=evidence.instrumentId;
  o.sourceHealth={...o.sourceHealth,lastSourceUpdateAt:updated};
  o.pairs=o.pairs.map(pair=>({...pair,provenance:'page-public-feed',observedAt:updated,quoteEvidence:evidence}));
  const f=await harness({...fixture,panel:true});
  assert.equal(f.elements.get('yesAsk').textContent,'90¢');assert.equal(f.elements.get('noAsk').textContent,'—');
  assert.match(f.elements.get('yesQuoteStatus').textContent,/Quote capture fresh · 1s old.*Robinhood public feed · page corroborated.*last update 1s old/);
  assert.doesNotMatch(f.elements.get('yesQuoteStatus').textContent,/legacy observation/);
  assert.equal(f.state.observation.pairs[0].observedAt,updated);
});


test('confirmed external holding replaces entry choices and transient unknown read retains verification mode',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture);
  snapshot.position={state:'held',side:'YES',quantity:3,availableCloseQuantity:2};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot});
  await f.click('checkTicket');
  assert.equal(f.elements.get('entryChoices').hidden,true);assert.equal(f.elements.get('positionChoices').hidden,false);
  assert.match(f.elements.get('positionModeStatus').textContent,/YES.*3 confirmed/);
  assert.match(f.elements.get('heldBUY_MOREValues').textContent,/Add 1 contracts/);
  f.updatePrivate({...snapshot,position:{state:'unknown'}});await f.click('checkTicket');
  assert.equal(f.elements.get('entryChoices').hidden,true);assert.match(f.elements.get('positionModeStatus').textContent,/needs verification/);
  assert.equal(f.elements.get('heldCLOSESelect').disabled,true);assert.equal(f.elements.get('heldBUY_MORESelect').disabled,true);
  f.updatePrivate({...snapshot,position:{state:'none'}});await f.click('checkTicket');
  assert.equal(f.elements.get('entryChoices').hidden,false);assert.equal(f.elements.get('positionChoices').hidden,true);
});

test('held YES and NO positions show independent action meters and clear unavailable ratings',async()=>{
  for(const side of ['YES','NO']){
    const fixture=candidateFixture(side),snapshot=privateFixture(fixture);
    const pair=fixture.state.observation.pairs.find(value=>value.side===side);pair.bid=40;pair.ask=50;
    fixture.providerStatus.lastForecast.probabilityYes=side==='YES'?.64:.36;
    snapshot.binding.side=side;snapshot.position={state:'held',side,quantity:3,availableCloseQuantity:2};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot});await f.click('checkTicket');
    assert.equal(f.elements.get('positionChoices').hidden,false);
    for(const [action,value]of Object.entries({BUY_MORE:6,CLOSE:1,HOLD:10})){
      const id='held'+action;
      assert.equal(f.elements.get(id+'ActionStrength').textContent,String(value));
      assert.equal(f.elements.get(id+'StrengthGauge').attributes['aria-valuenow'],String(value));
      assert.match(f.elements.get(id+'StrengthGauge').attributes['aria-valuetext'],action==='BUY_MORE'?/Entry EV heuristic/:/value heuristic; not Jev confidence/);
      assert.equal(f.elements.get(id+'StrengthArc').attributes['stroke-dasharray'],`${(value-1)/9*157} 157`);
    }
    f.updateProvider({lastForecast:{...fixture.providerStatus.lastForecast,strength:7}});f.render();await f.flush();
    assert.equal(f.elements.get('heldHOLDActionStrength').textContent,'10');assert.equal(f.elements.get('heldBUY_MOREActionStrength').textContent,'6');
    assert.equal(f.elements.get('heldBUY_MOREActionStrength').textContent,'6');
    assert.equal(f.elements.get('heldCLOSEActionStrength').textContent,'1');
    f.updatePrivate({...snapshot,position:{state:'unknown'}});await f.click('checkTicket');
    for(const action of ['BUY_MORE','CLOSE','HOLD']){
      const id='held'+action;
      assert.equal(f.elements.get(id+'ActionStrength').textContent,'—');
      assert.equal(f.elements.get(id+'StrengthGauge').attributes['aria-valuenow'],undefined);
      assert.equal(f.elements.get(id+'StrengthGauge').attributes['aria-valuetext'],'Unavailable');
      assert.equal(f.elements.get(id+'StrengthArc').attributes['stroke-dasharray'],'0 157');
      assert.equal(f.elements.get(id+'Select').disabled,true);
    }
  }
});

test('stale held-position and forecast data cannot retain current action meter ratings',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture);
  snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot});await f.click('checkTicket');
  assert.equal(f.elements.get('heldHOLDActionStrength').textContent,'10');
  f.setNow(fixture.now+6000);f.render();await f.flush();
  for(const action of ['BUY_MORE','CLOSE','HOLD']){
    assert.equal(f.elements.get('held'+action+'ActionStrength').textContent,'—');
    assert.equal(f.elements.get('held'+action+'StrengthGauge').attributes['aria-valuenow'],undefined);
    assert.equal(f.elements.get('held'+action+'StrengthArc').attributes['stroke-dasharray'],'0 157');
  }
  assert.equal(f.elements.get('heldCLOSESelect').disabled,true);
});

test('a submitted entry is not a holding, and a stale holding cannot become a new-round position',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture);
  snapshot.orders.pendingEntryQuantity=2;
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot});await f.click('checkTicket');
  assert.equal(f.elements.get('entryChoices').hidden,false);assert.equal(f.elements.get('positionChoices').hidden,true);
  assert.equal(f.elements.get('heldBUY_MOREStrengthGauge').attributes['aria-valuenow'],undefined);
  snapshot.position={state:'held',side:'NO',quantity:2,availableCloseQuantity:1};snapshot.orders.pendingEntryQuantity=0;
  await f.click('checkTicket');assert.equal(f.elements.get('entryChoices').hidden,true);
  f.setNow(fixture.now+6000);f.render();await f.flush();
  assert.match(f.elements.get('positionModeStatus').textContent,/needs verification/);
  await f.setStorage({observation:{...fixture.state.observation,roundKey:'different-round',sourceUrl:'https://robinhood.com/events/different'}});
  assert.equal(f.elements.get('positionChoices').hidden,true);
});

test('paused and stale forecasts clear current BUY prices while retaining collapsed historical targets',async()=>{
  const fixture=candidateFixture('YES');const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
  await f.click('checkTicket');assert.notEqual(f.elements.get('yesRecommended').textContent,'—');
  await f.click('toggleJev');assert.equal(f.elements.get('yesRecommended').textContent,'—');
  assert.equal(f.elements.get('yesActionStrength').textContent,'—');assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
  assert.doesNotMatch(f.elements.get('yesActionName').textContent,/BUY/);
  assert.match(f.elements.get('yesHistoricalLimits').textContent,/Original YES targets/);
});

test('quantity preset defaults Manual one; invalid Auto cannot save and changed preset invalidates review',async()=>{
  const fixture=candidateFixture('YES');const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
  assert.equal(f.elements.get('sizingMode').value,'manual');assert.equal(f.elements.get('manualContracts').value,1);
  f.edit('sizingMode','auto');await f.click('saveOrderSizing');assert.equal(f.state.orderSizing,undefined);
  assert.match(f.elements.get('orderSizingStatus').textContent,/Budget-based sizing also requires/);
  f.edit('autoBudget','2.50');f.edit('autoMaxContracts','4');await f.click('saveOrderSizing');
  assert.equal(f.state.orderSizing.mode,'auto');assert.equal(f.state.orderSizing.autoBudgetCents,250);assert.equal(f.state.orderSizing.autoMaxContracts,4);
  assert.equal(f.state.orderSizing.revision,1);assert.equal(f.elements.get('submitManualOrder').disabled,true);
  assert.equal(f.panelMessages.at(-1).event,'PAUSE');
});

test('incident repair requires explicit Resume acknowledgement and cannot auto-restart',async()=>{
  const fixture=candidateFixture('YES'),safety={state:'paused',ready:false,incidentId:'synthetic-incident',reasons:['event_source_stale'],resumeAvailable:false,incidentDelivery:{state:'disabled'}};
  const f=await harness({...fixture,panel:true,proposals:true,providerStatus:{...fixture.providerStatus,running:false,safety}});
  assert.match(f.elements.get('toggleJev').textContent,/Resume/);assert.equal(f.elements.get('toggleJev').disabled,true);
  await f.click('toggleJev');assert.equal(f.providerRequests.filter(r=>r.url.endsWith('/control')).length,0);
  f.updateProvider({safety:{...safety,ready:true,resumeAvailable:true}});f.render();await f.flush();
  assert.equal(f.providerRequests.filter(r=>r.url.endsWith('/control')).length,0);assert.equal(f.elements.get('toggleJev').disabled,false);
  await f.click('toggleJev');assert.equal(f.panelMessages.filter(value=>value.type==='WORKFLOW_START').at(-1).mode,'manual');
  assert.equal(f.panelMessages.filter(value=>value.type==='WORKFLOW_START').at(-1).cycleLimit,5);
});
test('Manual Resume with an earlier execution hold rechecks eligibility through the saved countdown',async()=>{
  const safety={state:'paused',ready:false,incidentId:'synthetic-execution-incident',reasons:['execution_uncertain'],
    ratingsOnlyReady:true,resumeAvailable:false};
  for(const panel of [true,false]){
    const f=await harness({panel,state:{enabled:true,workflowPreferences:{mode:'manual',cycleLimit:3,countdownCycles:3}},
      providerStatus:{configured:true,running:false,safety},workflowStatus:{state:'paused',reason:'session_changed'}});
    assert.equal(f.elements.get('toggleJev').disabled,false);
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
    await f.click('toggleJev');
    const starts=f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
    assert.equal(starts.length,1);
    assert.deepEqual([starts[0].mode,starts[0].cycleLimit,starts[0].requireStopped],['manual',3,true]);
    assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'||m.event==='PREPARE'||m.event==='COMMIT'),false);
    assert.equal(f.providerRequests.some(r=>r.body?.action==='start'),false);
  }
  for(const control of [{workflowStatus:{stopPending:true}},{workflowStatus:{state:'completed'}},
    {automaticStatus:{state:'armed'}},{state:{enabled:true,workflowPreferences:{mode:'auto'}}}]){
    const f=await harness({panel:true,state:{enabled:true},workflowStatus:{state:'paused',reason:'session_changed'},
      providerStatus:{configured:true,running:false,safety},...control});
    assert.equal(f.elements.get('toggleJev').disabled,true);
    await f.click('toggleJev');
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='AUTO_ARM'),false);
    assert.equal(f.providerRequests.some(r=>r.body?.action==='start'),false);
  }
});

test('a reservation read from another view cannot replace or report this view\'s submission',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture);
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,commitOutcome:{kind:'FILLED',reason:'own_fill'}};
  const f=await harness(options);await f.click('checkTicket');await f.click('yesSelectBUY');await f.flush();
  const orderStatus=()=>f.elements.get('manualOrderStatus').textContent;
  const reports=()=>f.providerRequests.filter(r=>r.url.endsWith('/safety/issue')).map(r=>r.body.active);
  const filled=orderStatus();assert.match(filled,/FILLED/);assert.deepEqual(reports(),[false]);
  for(const order of [{kind:'SUBMITTING'},null]){
    options.readReply={status:{kind:'PAUSED',reason:'native_order_pending'},...(order?{order}:{})};
    await f.click('checkTicket');await f.flush();
    assert.match(f.elements.get('liveSyncStatus').textContent,/PAUSED · native order pending/);
    assert.deepEqual(reports(),[false],'a read-only reservation cannot publish an execution incident');
    assert.equal(orderStatus(),filled);
  }
  await f.click('yesSelectBUY');await f.flush();
  assert.deepEqual(reports(),[false]);assert.equal(orderStatus(),filled);
  assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
});

test('only actual uncertain submission reports an execution incident; unreadable initial position does not',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,commitOutcome:{kind:'UNKNOWN',reason:'submission_response_lost'}});
  await f.click('checkTicket');assert.equal(f.providerRequests.filter(r=>r.url.endsWith('/safety/issue')).length,0);
  await f.click('yesSelectBUY');await f.click('submitManualOrder');await f.flush();
  const reports=f.providerRequests.filter(r=>r.url.endsWith('/safety/issue'));
  assert.equal(reports.length,1);assert.equal(reports[0].body.active,true);assert.equal(reports[0].body.reason,'execution_uncertain');
  assert.equal(reports[0].body.roundKey,snapshot.binding.roundKey);
});


for(const panel of [true,false])test((panel?'side panel':'popup')+' identifies only a matching execution incident PAUSE',async()=>{
  const fixture=candidateFixture('YES'),roundKey=PublicRecords.sanitizeObservation(fixture.state.observation).roundKey;
  const deadline=new Date(fixture.now+1800000).toISOString();
  const f=await harness({...fixture,panel,proposals:true,workflowStatus:{state:'running',mode:'auto',deadline,cycleLimit:5,remainingCycles:3}});
  const pauses=()=>f.panelMessages.filter(message=>message.type==='privateTicket'&&message.event==='PAUSE');
  const incident=async id=>{
    f.updateProvider({running:false,safety:{state:'paused',incidentId:id,reasons:['execution_uncertain']},
      manualRatingsPause:{ratingsIncidentId:'incident',roundKey,deadline}});
    if(panel)f.render();else await f.setStorage({logStatus:'recording'});
    await f.flush();
  };
  await incident('incident');
  assert.equal(pauses().length,1);
  assert.equal(pauses()[0].origin,'execution_incident');
  assert.equal(pauses()[0].pausedRoundKey,roundKey);
  assert.equal(pauses()[0].pausedDeadline,deadline);
  f.render();await f.flush();
  assert.equal(pauses().length,1);
  await f.click('pauseLiveSync');
  assert.equal(pauses().length,2);
  assert.equal(pauses()[1].origin,undefined);
  await incident('other');
  assert.equal(pauses().length,3);
  assert.equal(pauses()[2].origin,undefined);
  assert.equal(f.panelMessages.some(message=>message.event==='COMMIT'),false);
});

test('a newly latched safety incident revokes a pending card preparation without submitting',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture),prepareGate=deferred();
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,prepareGate});
  const preparing=f.click('yesSelectBUY');await f.flush();
  f.updateProvider({running:false,safety:{state:'paused',incidentId:'synthetic-incident',resumeAvailable:false,reasons:['event_source_stale']}});
  f.render();await f.flush();assert.equal(f.elements.get('submitManualOrder').disabled,true);
  prepareGate.resolve();await preparing;await f.click('submitManualOrder');assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,0);
  assert.equal(f.elements.get('yesRecommended').textContent,'—');
});


test('header modes persist preferences without starting from status or saved Auto',async()=>{
  const f=await harness({settings:true,state:{workflowPreferences:{mode:'auto',cycleLimit:5,countdownCycles:5}}});
  assert.equal(f.elements.get('autoSessionBudget').value,'3.00');
  assert.equal(f.elements.get('autoSessionContracts').value,1);
  assert.equal(f.elements.has('autoSessionOrders'),false);
  for(let i=0;i<3;i++){f.render();await f.flush();}
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='AUTO_ARM'),false);
  await f.click('workflowAuto');assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false,'selecting Auto never starts it');
  assert.equal(f.elements.get('workflowStart').textContent,'Start Auto');
  await f.click('workflowStart');assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false,'the first Start only asks for confirmation');
  assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
  assert.match(f.elements.get('workflowControlResult').textContent,/spend up to \$3\.00, net loss limit \$3\.00, 1 contract per round, entry price at most 99¢, minimum entry EV score 7\/10, 5 cycles/);
  await f.click('workflowStart');
  const start=f.panelMessages.find(m=>m.type==='WORKFLOW_START');
  assert.equal(start.mode,'auto');assert.equal(start.cycleLimit,5);assert.equal(start.limits.maxSpendCents,300);assert.equal(start.limits.maxContractsPerCycle,1);
  assert.match(f.elements.get('workflowStatus').textContent,/Auto running/);
  assert.equal(f.state.workflowPreferences.mode,'auto');assert.equal('active' in f.state.workflowPreferences,false);
});

test('a recovering run keeps its countdown and allows only EV edits',async()=>{
  for(const mode of ['manual','auto']){
    const fixture=candidateFixture('YES'),limits={maxSpendCents:200,maxContracts:20,maxOrders:40,minRating:7,roundLimit:2,runningCostCentsPerOrder:2,maxPriceCents:90,maxContractsPerCycle:2};
    fixture.state.workflowPreferences={mode,cycleLimit:5,countdownCycles:5,limits:{...limits,minRating:5}};
    fixture.providerStatus.running=false;fixture.providerStatus.analysisResumePending=true;
    fixture.providerStatus.safety={state:'paused',ready:false,incidentId:'source-outage',reasons:['event_source_stale'],resumeAvailable:false};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
      workflowStatus:{state:'paused',mode,cycleLimit:2,remainingCycles:1,recoveryPending:true,reason:'source_recovery_wait',limits},
      automaticStatus:{state:'paused',recoveryPending:mode==='auto',reason:'source_recovery_wait',limits}});
    await f.click('checkTicket');
    assert.match(f.elements.get('workflowStatus').textContent,/Paused.*recovering data; resumes automatically/);
    assert.equal(f.elements.get('workflowRemaining').textContent,'1 cycle left');assert.equal(f.elements.get('workflowCycles').value,2);
    assert.equal(f.elements.get('manualSessionRating').value,5);
    assert.equal(f.elements.get('autoSessionRating').value,mode==='auto'?7:5);
    assert.equal(f.elements.get('autoSessionBudget').value,'2.00');
    assert.equal(f.elements.get('workflowStart').textContent,'Recovering…');assert.equal(f.elements.get('workflowStart').disabled,true);
    assert.equal(f.elements.get('workflowStop').disabled,false);assert.equal(f.elements.get('toggleJev').disabled,true);
    assert.match(f.elements.get('jevStatus').textContent,/Paused.*recovering/);assert.doesNotMatch(f.elements.get('recommendationTitle').textContent,/Stopped/);
    for(const id of ['workflowManual','workflowAuto','workflowCycles','workflowUnlimited','workflowCountdown','autoSessionBudget','autoSessionContracts','autoMaxPrice','autoRunningCost'])assert.equal(f.elements.get(id).disabled,true,id);
    if(mode==='auto')assert.match(f.elements.get('automaticStatus').textContent,/PAUSED.*RECOVERING.*resumes automatically/);
    for(const id of ['manualSessionRating','autoSessionRating','saveWorkflowLimits'])assert.equal(f.elements.get(id).disabled,false,id);
    const before=f.changes.length;
    await f.click('workflowStart');await f.click('workflowAuto');await f.click('workflowManual');await f.click('workflowUnlimited');await f.click('saveWorkflowLimits');await f.click('settingsStartJev');
    for(let n=0;n<3;n++){f.render();await f.flush();}
    assert.equal(f.changes.length,before);assert.equal(f.panelMessages.some(value=>['WORKFLOW_START','AUTO_ARM'].includes(value.type)),false);
    assert.equal(f.providerRequests.some(value=>value.url.endsWith('/control')&&value.body.action==='start'),false);
    f.updateWorkflow({state:'running',recoveryPending:false,reason:null});
    f.updateProvider({running:true,analysisResumePending:false,forecastRefreshPending:false,safety:{state:'healthy',ready:true}});f.render();await f.flush();
    assert.match(f.elements.get('workflowStatus').textContent,new RegExp(mode==='auto'?'Auto running':'Manual running'));
    assert.equal(f.elements.get('workflowRemaining').textContent,'1 cycle left');assert.equal(f.elements.get('workflowCycles').value,2);
    assert.equal(f.elements.get('yesSelectBUY').disabled,mode==='auto');
    assert.equal(f.panelMessages.some(value=>['WORKFLOW_START','AUTO_ARM'].includes(value.type)),false);
  }
});

test('a hard-paused run remains a deliberate restart and Stop remains available during recovery',async()=>{
  const hard=await harness({workflowStatus:{state:'paused',recoveryPending:false,reason:'execution_uncertain'}});
  assert.doesNotMatch(hard.elements.get('workflowStatus').textContent,/resumes automatically/);
  assert.equal(hard.elements.get('workflowStart').disabled,false);assert.equal(hard.elements.get('workflowStart').textContent,'Start Manual');
  const recovering=await harness({workflowStatus:{state:'paused',recoveryPending:true,reason:'source_recovery_wait'}});
  await recovering.click('workflowStop');
  assert.match(recovering.elements.get('workflowStatus').textContent,/stopped/);
  assert.equal(recovering.panelMessages.filter(value=>value.type==='WORKFLOW_STOP').length,1);
  assert.equal(recovering.panelMessages.some(value=>value.type==='WORKFLOW_START'),false);
});

test('stopped countdown previews the saved selection instead of the previous run',async()=>{
  for(const mode of ['manual','auto']){
    const f=await harness({panel:true,state:{workflowPreferences:{mode,cycleLimit:3,countdownCycles:3}},
      workflowStatus:{state:'stopped',mode,reason:'not_started',cycleLimit:5,remainingCycles:5}});
    assert.equal(f.elements.get('workflowRemaining').textContent,'3 cycles left');
    assert.equal(Number(f.elements.get('workflowCycles').value),3);
    await f.click('workflowUnlimited');
    assert.equal(f.elements.get('workflowRemaining').textContent,'Unlimited 15-minute cycles');
    f.edit('workflowCycles','7');await f.click('workflowCountdown');
    assert.equal(f.elements.get('workflowRemaining').textContent,'7 cycles left');
    f.updateWorkflow({state:'stopped',reason:'user_stopped',cycleLimit:2,remainingCycles:1});
    f.render();await f.flush();
    assert.equal(f.elements.get('workflowRemaining').textContent,'7 cycles left');
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='AUTO_ARM'),false);
  }
});

test('shared countdown shows zero and completed state for Manual and Auto',async()=>{
  for(const mode of ['manual','auto']){
    const f=await harness({workflowStatus:{state:'running',mode,cycleLimit:5,remainingCycles:3}});
    assert.equal(f.elements.get('workflowRemaining').textContent,'3 cycles left');
    f.updateWorkflow({state:'completed',remainingCycles:0});f.render();await f.flush();
    assert.equal(f.elements.get('workflowRemaining').textContent,'0 cycles left');
    assert.match(f.elements.get('workflowStatus').textContent,/Countdown complete/);
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
  }
});

test('countdown and saved limits are explicit, while live status updates preserve edited fields',async()=>{
  const f=await harness({settings:true});f.edit('workflowCycles','8');await f.click('workflowCountdown');
  assert.equal(f.state.workflowPreferences.cycleLimit,8);
  f.edit('autoSessionBudget','2.25');f.edit('autoSessionContracts','2');f.edit('autoMaxPrice','12');
  await f.click('saveWorkflowLimits');assert.equal(f.state.workflowPreferences.limits.maxSpendCents,225);
  assert.equal(f.state.workflowPreferences.limits.maxContractsPerCycle,2);assert.equal(f.state.workflowPreferences.limits.maxPriceCents,12);
  await f.click('workflowUnlimited');assert.equal(f.state.workflowPreferences.cycleLimit,0);assert.equal(f.state.workflowPreferences.countdownCycles,8);
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
});

test('Stop supersedes delayed Start and repeated Start coalesces',async()=>{
  const workflowStartGate=deferred(),f=await harness({settings:true,workflowStartGate});
  const starting=f.click('workflowStart');await f.flush();await f.click('workflowStart');
  assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
  await f.click('workflowStop');assert.match(f.elements.get('workflowStatus').textContent,/stopped/);
  workflowStartGate.resolve();await starting;
  assert.match(f.elements.get('workflowStatus').textContent,/stopped/);assert.equal(f.state.workflowPreferences,undefined);
});

test('unconfirmed stop and mismatched start remain unknown',async()=>{
  const f=await harness({settings:true,failedWorkflowStop:true,workflowStatus:{state:'running',mode:'auto'}});
  await f.click('workflowStop');assert.match(f.elements.get('workflowStatus').textContent,/unverified/);
  assert.match(f.elements.get('workflowControlResult').textContent,/do not assume an in-flight order was canceled/);
  const mismatch=await harness({settings:true,workflowStartResult:{mode:'manual'}});
  await startAuto(mismatch);assert.match(mismatch.elements.get('workflowStatus').textContent,/unverified/);
  assert.match(mismatch.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/);
});

test('pending next cycle is visible without ending or restarting the run',async()=>{
  const f=await harness({workflowStatus:{state:'running',mode:'auto',reason:'pending_next_cycle'}});
  assert.equal(f.elements.get('workflowStatus').textContent,'Pending next cycle');
  f.render();await f.flush();assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='WORKFLOW_STOP'),false);
});

test('shadow research is read-only, labels assumptions and preserves unknown net without arming',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  const shadowStatus={version:1,mode:'shadow',status:'recording',policy:{label:'Reference policy',quantity:1,minRating:7,entryFeeCents:2,exitFeeCents:2,runningCostPerRoundCents:null,settlementFeeCents:0},
    metrics:{netAfterAllCostsCents:null,grossPnlCents:50,feesCents:4,runningCostCents:null,settlementWins:1,settlementLosses:0,profitableRounds:0,unknownRounds:1,completedRounds:2}};
  const f=await harness({now,shadowStatus});
  assert.match(f.elements.get('shadowPolicy').textContent,/declared simulation policy/);
  assert.match(f.elements.get('shadowNet').textContent,/after all costs: Unknown/);
  assert.match(f.elements.get('shadowCosts').textContent,/settlement fee 0/);
  assert.match(f.elements.get('shadowResults').textContent,/wins\/losses: 1 \/ 0.*profitable rounds: 0/);
  assert.equal(f.shadowReads.length,1);assert.equal(f.shadowReads[0].method,'GET');assert.equal(f.shadowReads[0].credentials,'omit');
  f.render();await f.flush();assert.equal(f.shadowReads.length,1,'read throttled independently of panel timer');
  assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'||m.type==='privateTicket'),false);
  assert.equal(f.providerRequests.length,0);assert.equal(f.modelTicks(),0);
});
test('missing or failed shadow response clears the visible result claim',async()=>{
  const f=await harness({offlineShadow:true});assert.match(f.elements.get('shadowStatus').textContent,/unavailable/);
  assert.match(f.elements.get('shadowNet').textContent,/Unknown/);assert.equal(f.providerRequests.length,0);
});

test('blocked or unavailable shadow status with historical metrics cannot retain a current profit claim',async()=>{
  for(const status of ['blocked','unavailable','unexpected']){
    const f=await harness({shadowStatus:{version:1,mode:'shadow',status,metrics:{netAfterAllCostsCents:900,grossPnlCents:950,profitableRounds:10,completedRounds:10}}});
    assert.match(f.elements.get('shadowStatus').textContent,/unavailable.*no result claim/);
    assert.match(f.elements.get('shadowNet').textContent,/after all costs: Unknown/);
    assert.doesNotMatch(f.elements.get('shadowNet').textContent,/9\.00|9\.50/);
    assert.match(f.elements.get('shadowResults').textContent,/profitable rounds: Unknown/);
  }
  const waiting=await harness({shadowStatus:{version:1,mode:'shadow',status:'waiting',metrics:{netAfterAllCostsCents:null,completedRounds:0}}});
  assert.match(waiting.elements.get('shadowStatus').textContent,/waiting.*no recorded result yet/);
  assert.match(waiting.elements.get('shadowNet').textContent,/after all costs: Unknown/);
  assert.match(waiting.elements.get('shadowCoverage').textContent,/0 \/ 10/);
});
test('ten ended shadow windows do not imply complete coverage or complete net accounting',async()=>{
  for(const coverageComplete of [false,true]){
    const f=await harness({shadowStatus:{version:1,mode:'shadow',status:'completed',coverageComplete,tenRoundComplete:false,
      metrics:{completedRounds:10,netAfterAllCostsCents:null}}});
    const text=f.elements.get('shadowCoverage').textContent;
    assert.match(text,/10 \/ 10/);assert.match(text,/accounting not complete/);
    assert.match(text,coverageComplete?/Observed coverage complete/:/Coverage incomplete/);
  }
  const complete=await harness({shadowStatus:{version:1,mode:'shadow',status:'completed',coverageComplete:true,tenRoundComplete:true,
    metrics:{completedRounds:10,netAfterAllCostsCents:25}}});
  assert.match(complete.elements.get('shadowCoverage').textContent,/Ten-window simulation accounting complete/);
});


test('key save is disabled for unavailable or stale companion without erasing the password field',async()=>{
  const offline=await harness({settings:true,offlineProvider:true});
  offline.elements.get('apiKey').value='synthetic-unsent-key';assert.equal(offline.elements.get('saveKey').disabled,true);
  await offline.click('saveKey');assert.equal(offline.elements.get('apiKey').value,'synthetic-unsent-key');assert.equal(offline.providerRequests.length,0);
  const now=Date.parse('2026-11-14T23:34:00Z'),stale=await harness({settings:true,now});
  stale.elements.get('apiKey').value='synthetic-stale-key';stale.setNow(now+3000);
  await stale.click('saveKey');assert.equal(stale.providerRequests.length,0);assert.equal(stale.elements.get('apiKey').value,'synthetic-stale-key');
  assert.match(stale.elements.get('keyStatus').textContent,/connection is unverified/);
  assert.doesNotMatch(JSON.stringify(stale.state)+JSON.stringify(stale.changes),/synthetic-stale-key/);
});

test('Remember requires a successful protected-save receipt even when an older saved copy exists',async()=>{
  const f=await harness({settings:true,providerStatus:{savedKey:{supported:true,saved:true,reason:'saved'}},
    keySaveResult:{configured:true,running:false,savedKey:{supported:true,saved:true,reason:'save_failed'}}});
  f.elements.get('apiKey').value='synthetic-unconfirmed-replacement';f.edit('rememberKey',true,true);await f.click('saveKey');
  assert.equal(f.elements.get('apiKey').value,'synthetic-unconfirmed-replacement');assert.match(f.elements.get('keyStatus').textContent,/not confirmed/);
  assert.match(f.elements.get('savedKeyStatus').textContent,/Protected save failed/);assert.equal(f.elements.get('rememberKey').checked,true);
  assert.doesNotMatch(JSON.stringify(f.state)+JSON.stringify(f.changes)+f.elements.get('keyStatus').textContent,/synthetic-unconfirmed-replacement/);
});

test('Auto start with altered limits is unverified and never shows running approval',async()=>{
  const f=await harness({settings:true,workflowStartResult:{limits:{maxSpendCents:100000}}});
  await startAuto(f);assert.match(f.elements.get('workflowStatus').textContent,/unverified/);
  assert.match(f.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/);
});

for(const panel of [true,false])for(const side of ['YES','NO'])
test(`Shared Buy asks the armed worker for only ${side} in ${panel?'sidepanel':'popup'}`,async()=>{
  const fixture=qualifyingCandidate(side),snapshot=privateFixture(fixture);
  const limits={minRating:6,maxSpendCents:500,maxContracts:5,maxOrders:5,roundLimit:5,runningCostCentsPerOrder:0};
  const runId='synthetic-auto-run';
  const executionBook=ownedBookFixture(fixture,snapshot);
  Object.assign(executionBook.activeRun,{mode:'auto',runId});
  fixture.state.workflowPreferences={mode:'auto',autoMinRating:6};
  const f=await harness({...fixture,panel,proposals:true,privateSnapshot:snapshot,executionBook,
    workflowStatus:{mode:'auto',state:'running',cycleLimit:5,remainingCycles:5,limits},automaticStatus:{state:'armed',limits,entryClickRunId:runId}});
  f.render();await f.flush();
  await f.click('checkTicket');
  const button=f.elements.get(side.toLowerCase()+'SelectBUY');
  const other=f.elements.get((side==='YES'?'no':'yes')+'SelectBUY');
  assert.equal(other.disabled,true);
  assert.equal(f.panelMessages.some(m=>m.type==='AUTO_BUY'),false,'passive refresh never dispatches a click');
  await button.handlers.click({type:'click',isTrusted:false,currentTarget:button});
  assert.equal(f.panelMessages.some(m=>m.type==='AUTO_BUY'),false,'a scripted event cannot request entry');
  await button.click();
  const commands=f.panelMessages.filter(m=>m.type==='AUTO_BUY');
  assert.deepEqual([button.disabled,commands.map(m=>[m.side,m.runId])],[false,[[side,runId]]],
    f.elements.get(side.toLowerCase()+'ActionReason').textContent);
  assert.equal(commands[0].documentId,snapshot.binding.documentId);
  assert.equal(commands[0].limitCents,34);
  assert.equal(commands[0].quantity,1);
  assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'||['PAUSE','PREPARE','COMMIT'].includes(m.event)),false);
});

test('completed countdown and unarmed Auto both block card submission',async()=>{
  for(const workflowStatus of [{state:'completed',mode:'manual',cycleLimit:1,remainingCycles:0},{state:'running',mode:'auto'}]){
    const fixture=candidateFixture('YES');
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStatus});
    await f.click('yesSelectBUY');assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'||m.event==='COMMIT'),false);
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  }
});


test('outside a run, Start shows and submits the selected mode, not the last runtime mode',async()=>{
  for(const [savedMode,runtimeMode,label] of [['auto','manual','Start Auto'],['manual','auto','Start Manual']]){
    const f=await harness({settings:true,state:{workflowPreferences:{mode:savedMode,cycleLimit:0}},workflowStatus:{state:'stopped',mode:runtimeMode}});
    assert.equal(f.elements.get('workflowStart').textContent,label);
    await f.click('workflowStart');if(savedMode==='auto')await f.click('workflowStart');
    assert.equal(f.panelMessages.find(m=>m.type==='WORKFLOW_START').mode,savedMode);
  }
});

function researchFixture(at=Date.parse('2026-11-14T23:34:00Z')){
  const stamp=value=>new Date(value).toISOString(),end=Math.floor(at/900000)*900000;
  const budgetHistory={schemaVersion:'research-history/v1',asOf:stamp(at),sourceMode:'shadow_reference',minimumCycles:10,feeScenario:null,
    cycles:Array.from({length:10},(_,i)=>{const start=end-(10-i)*900000;return {roundId:'ui-record-'+i,start:stamp(start),end:stamp(start+900000),
      coverageComplete:true,referenceQuantity:1,modeledFill:true,filled:true,entry:{side:'YES',priceCents:45,at:stamp(start+1000),priceObservedAt:stamp(start+500)},
      exit:null,settlement:{winner:i<4?'NO':'YES',observedAt:stamp(start+901000)},jevExpenseCents:2};})};
  return {schemaVersion:'research-panel/v1',asOf:stamp(at),status:'ready',reason:null,plans:[],review:null,budgets:null,
    evaluation:{schemaVersion:'research-evaluation/v1',mode:'shadow-research',asOf:stamp(at),profitabilityVerified:false,basis:{sourceStatus:'completed',actualAccountPnl:'unknown'},
      coverage:{calendarCycles:10,tenTradingCycleComplete:true,tenAllInCycleComplete:true,coverageComplete:true},budgetHistory,
      performance:{trading:{netCents:110,losingTrades:4,maxDrawdownCents:196,profitStdDevCentsPerCycle:52},jev:{planningExpenseCents:20},allIn:{netCents:90},
        counts:{completedTrades:10,unfilledCycles:0,skippedCycles:0,unknownTradingCycles:0,missingCycles:0}},rejected:{rounds:0},
      excursions:[{maximumAdverseCents:8,maximumFavorableCents:22}],comparators:{holdSameOriginalEntry:{netCents:90},noTradeSameJevCost:{netCents:-20}}},
    study:{status:'not_frozen',record:null,evaluation:null},markRetention:{count:20,limit:4096,trimmed:0,continuous:false}};
}

test('research renders trading profit development expense and combined result separately without financial activation',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),f=await harness({panel:true,now:at,researchStatus:researchFixture(at)});await f.flush();
  assert.equal(f.elements.get('researchTradingNet').textContent,'Trading profit after fees: $1.10');
  assert.equal(f.elements.get('researchJevExpense').textContent,'Jev development expense (planned): $0.20');
  assert.equal(f.elements.get('researchAllInNet').textContent,'Combined result after planned Jev: $0.90');
  assert.match(f.elements.get('researchMetrics').textContent,/Cycles 10; completed hypothetical trades 10; losing trades 4/);
  assert.match(f.elements.get('researchMetrics').textContent,/Drawdown \$1\.96/);assert.match(f.elements.get('researchExcursions').textContent,/adverse 8¢, favorable 22¢/);
  assert.match(f.elements.get('researchBenchmarks').textContent,/same planned Jev expense -\$0\.20/);
  assert.equal(f.providerRequests.length,0);assert.equal(f.commands.length,0);
  assert.equal(f.panelMessages.some(message=>['AUTO_ARM','WORKFLOW_START'].includes(message.type)||message.event==='COMMIT'),false);
});

test('unknown fees and incomplete history render one hundred unavailable budget rows',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at);research.evaluation.budgetHistory=null;research.evaluation.coverage.calendarCycles=8;
  research.evaluation.coverage.tenTradingCycleComplete=false;
  const f=await harness({now:at,researchStatus:research,state:{researchPreferences:{feeMode:'non_gold_kalshi',settlementFeeCents:0}}});await f.flush();
  const rows=f.elements.get('researchBudgetRows').children;assert.equal(rows.length,100);
  assert.equal(rows[0].children[0].textContent,'$1.00');assert.equal(rows[99].children[0].textContent,'$100.00');
  assert.ok(rows.every(row=>row.children[2].textContent==='Unknown'&&row.children[1].textContent==='—'));
  assert.match(f.elements.get('researchBudgetStatus').textContent,/Eight cycles are a functional test only/);
  assert.equal(f.budgetCalculations(),0);
  const unknown=await harness({now:at,researchStatus:researchFixture(at)});await unknown.flush();
  assert.equal(unknown.budgetCalculations(),0,'the UI never infers account tier or venue');
});

test('explicit historical fee selection renders actual calculator rows and caches the expensive replay',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at),f=await harness({now:at,researchStatus:research,
    state:{researchPreferences:{feeMode:'non_gold_kalshi',settlementFeeCents:0}}});await f.flush();
  const row=f.elements.get('researchBudgetRows').children[9];
  assert.deepEqual(row.children.map(cell=>cell.textContent),['$10.00','20','$23.00','$22.80','$48.50','$97.00']);
  assert.match(f.elements.get('researchBudgetMinimum').textContent,/per-round entry budget.*\$1\.00.*starting pool \$4\.85.*credits \$9\.70.*timing.*unverified/);
  assert.match(f.html,/Per-round entry stake/);assert.match(f.html,/Conditional starting pool/);assert.match(f.html,/No-credit-reuse pool/);
  assert.equal(f.budgetCalculations(),1);f.render();f.render();await f.flush();assert.equal(f.budgetCalculations(),1);
  f.edit('researchTarget','80');await f.click('researchScenarioSave');await f.flush();assert.equal(f.budgetCalculations(),1,'changing only an exit scenario does not rerun history sizing');
  assert.equal(f.state.orderSizing,undefined);assert.equal(f.state.workflowPreferences,undefined);
});

test('variable original entry prices display a per-round contract range without changing live order sizing',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at);research.evaluation.budgetHistory.cycles[0].entry.priceCents=90;
  const f=await harness({now:at,researchStatus:research,state:{researchPreferences:{feeMode:'non_gold_kalshi',settlementFeeCents:0}}});await f.flush();
  const one=f.elements.get('researchBudgetRows').children[0];assert.equal(one.children[1].textContent,'1–2');assert.equal(one.children.length,6);
  assert.match(f.elements.get('researchBudgetStatus').textContent,/per-round.*starting pool.*separate/i);
  assert.equal(f.state.orderSizing,undefined);assert.equal(f.providerRequests.length,0);
});

test('research scenarios persist only whitelisted assumptions while header mode and cycle placement remain unchanged',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),f=await harness({panel:true,now:at,researchStatus:researchFixture(at),
    state:{workflowPreferences:{mode:'manual',cycleLimit:2,limits:{maxSpendCents:300,maxContractsPerCycle:1}},
      researchPreferences:{privateKey:'PRIVATE_CANARY'}}});await f.flush();
  const previous=JSON.stringify(f.state.workflowPreferences);
  f.edit('researchFeeMode','non_gold_kalshi');f.edit('researchSettlementFee','0');f.edit('researchScenarioSide','NO');
  f.edit('researchTarget','70');f.edit('researchStop','30');await f.click('researchScenarioSave');await f.flush();
  assert.equal(f.state.researchPreferences.feeMode,'non_gold_kalshi');assert.equal(f.state.researchPreferences.side,'NO');
  assert.equal(f.state.researchPreferences.targetPriceCents,70);assert.equal(f.state.researchPreferences.settlementFeeCents,0);
  assert.doesNotMatch(JSON.stringify(f.state.researchPreferences),/PRIVATE_CANARY|privateKey/);assert.equal(JSON.stringify(f.state.workflowPreferences),previous);
  assert.ok(f.html.indexOf('id="workflowManual"')<f.html.indexOf('id="workflowUnlimited"'));
  assert.ok(f.html.indexOf('id="workflowUnlimited"')<f.html.indexOf('id="shadowResearch"'));
  assert.equal(f.changes.every(change=>Object.keys(change).every(key=>key==='researchPreferences')),true);
  assert.equal(f.providerRequests.length,0);assert.equal(f.commands.length,0);
});

test('Freeze Study sends only its research operation and leaves Jev observations and trading stopped',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at),frozen={...research,study:{status:'waiting',record:{manifest:{
    evaluationStart:new Date(at+660000).toISOString(),evaluationEnd:new Date(at+9660000).toISOString()}},evaluation:null}};
  const f=await harness({now:at,researchStatus:research,researchFreezeResult:{status:'frozen',research:frozen},state:{enabled:false}});await f.flush();
  await f.click('researchFreezeStudy');await f.flush();assert.equal(f.researchWrites.length,1);
  assert.deepEqual(f.researchWrites[0].body,{action:'freeze'});assert.equal(f.researchWrites[0].headers['X-Market-Observer'],'1');
  assert.equal(f.researchWrites[0].credentials,'omit');assert.match(f.elements.get('researchStudyStatus').textContent,/waiting for the next quarter/);
  assert.equal(f.providerRequests.length,0);assert.equal(f.commands.length,0);assert.equal(f.state.enabled,false);
  assert.equal(f.panelMessages.some(message=>['WORKFLOW_START','AUTO_ARM'].includes(message.type)||message.event==='COMMIT'),false);
});

test('a frozen study invalidated by runtime changes explains the mismatch without promoting older coverage',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at);
  research.study={status:'protocol_changed',reason:'frozen_protocol_does_not_match_current_runtime',record:{manifest:{
    evaluationStart:new Date(at-9000000).toISOString(),evaluationEnd:new Date(at).toISOString()}},
    evaluation:{coverage:{tenTradingCycleComplete:true}}};
  const f=await harness({now:at,researchStatus:research});await f.flush();
  const text=f.elements.get('researchStudyStatus').textContent;
  assert.match(text,/Frozen study no longer matches current runtime or cost assumptions/);
  assert.match(text,/Original protocol retained; evaluation unavailable/);assert.doesNotMatch(text,/Ten complete trading-fee cycles recorded/);
  assert.equal(f.researchWrites.length,0);assert.equal(f.providerRequests.length,0);
  assert.equal(f.panelMessages.some(message=>message.type==='WORKFLOW_START'||message.event==='COMMIT'),false);
});

test('stale or unavailable research clears old profit and funding values rather than carrying them forward',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at),f=await harness({now:at,researchStatus:research,
    state:{researchPreferences:{feeMode:'non_gold_kalshi',settlementFeeCents:0}}});await f.flush();
  assert.match(f.elements.get('researchTradingNet').textContent,/\$1\.10/);
  f.updateResearch({...research,asOf:new Date(at+16000).toISOString(),status:'unavailable'});f.setNow(at+16000);f.render();await f.flush();await f.flush();
  for(const id of ['researchTradingNet','researchJevExpense','researchAllInNet'])assert.match(f.elements.get(id).textContent,/Unknown/);
  assert.ok(f.elements.get('researchBudgetRows').children.every(row=>row.children[2].textContent==='Unknown'));
  assert.equal(f.elements.get('researchFreezeStudy').disabled,true);assert.equal(f.providerRequests.length,0);
});

test('unverified source results and an eight-cycle report cannot unlock leftover ten-cycle budget history',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at);
  research.evaluation.coverage={calendarCycles:8,tenTradingCycleComplete:false,tenAllInCycleComplete:false,coverageComplete:false};
  const f=await harness({now:at,researchStatus:research,state:{researchPreferences:{feeMode:'non_gold_kalshi',settlementFeeCents:0}}});await f.flush();
  assert.equal(f.budgetCalculations(),0);assert.ok(f.elements.get('researchBudgetRows').children.every(row=>row.children[2].textContent==='Unknown'));
  research.evaluation.basis.sourceStatus='unavailable_or_unverified';
  const blocked=await harness({now:at,researchStatus:research});await blocked.flush();
  assert.match(blocked.elements.get('researchTradingNet').textContent,/Unknown/);
});

function completedCostStudy(){return {schemaVersion:'key-cost-study/v1',state:'completed',reason:'reported_costs_match_key_delta',chargesMayBePending:false,
  reconciled:true,reportedCostDeltaDollars:.004,requestDelta:4,keyUsageDeltaDollars:.004,keyUsageDeltaObserved:true,
  start:{status:'known',usageDollars:1},end:{status:'known',usageDollars:1.004}};}

test('malformed research amounts never become HTML or a claimed profit and billing remains unattributed',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),research=researchFixture(at);
  research.evaluation.performance.trading.netCents='<img src=x onerror=alert(1)>';
  research.evaluation.performance.jev.planningExpenseCents={privateCanary:'PRIVATE_CANARY'};
  research.evaluation.performance.allIn.netCents=Infinity;
  const f=await harness({now:at,researchStatus:research,providerStatus:{costStudy:{...completedCostStudy(),keyUsageDeltaDollars:.01,end:{status:'known',usageDollars:1.01},reconciled:false,reason:'key_delta_not_reconciled'}}});await f.flush();
  for(const id of ['researchTradingNet','researchJevExpense','researchAllInNet'])assert.match(f.elements.get(id).textContent,/Unknown/);
  assert.doesNotMatch(f.elements.get('researchTradingNet').textContent,/img|alert/);
  assert.match(f.elements.get('researchBillingStudy').textContent,/\$0\.004000.*requests 4.*\$0\.010000.*unattributed.*Billing is not verified/);
});

test('completed cost studies with pending charges do not present observed zero as a complete current cost',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z');
  const f=await harness({now:at,researchStatus:researchFixture(at),providerStatus:{costStudy:{...completedCostStudy(),chargesMayBePending:true,
    reason:'charges_may_be_pending',reportedCostDeltaDollars:0,keyUsageDeltaDollars:0,requestDelta:null,reconciled:false}}});await f.flush();
  const text=f.elements.get('researchBillingStudy').textContent;
  assert.match(text,/incomplete.*charges may be pending.*Current run cost: Unknown/);
  assert.doesNotMatch(text,/\$0\.000000|requests 0|match.*observed/);
});

test('invalidated key cost study amounts are not displayed as the current key or run',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z');
  const f=await harness({now:at,researchStatus:researchFixture(at),providerStatus:{costStudy:{...completedCostStudy(),state:'invalidated',reason:'key_changed'}}});await f.flush();
  const text=f.elements.get('researchBillingStudy').textContent;
  assert.match(text,/Previous cost study invalidated after a key change.*Current run cost: Unknown/);
  assert.doesNotMatch(text,/\$0\.004000|requests 4|Start \$|end \$/);
});

test('recording, pending baseline and missing end billing evidence keep the current run cost unknown',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z');
  for(const [changes,label]of [
    [{state:'capturing_start',reason:'baseline_pending'},/baseline pending/],
    [{state:'recording',reason:'collecting'},/recording/],
    [{state:'recording',reason:'baseline_unavailable',start:{status:'unknown'}},/baseline unavailable/],
    [{state:'capturing_end',reason:'collecting'},/end comparison pending/],
    [{state:'completed',reason:'billing_delta_unverified',end:{status:'unknown'},keyUsageDeltaObserved:false,keyUsageDeltaDollars:null},/end usage unavailable/],
    [{state:'completed',requestDelta:null},/request totals unavailable/],
  ]){
    const f=await harness({now:at,researchStatus:researchFixture(at),providerStatus:{costStudy:{...completedCostStudy(),...changes}}});await f.flush();
    const text=f.elements.get('researchBillingStudy').textContent;assert.match(text,label);assert.match(text,/Current run cost: Unknown/);
    assert.doesNotMatch(text,/\$0\.004000|requests 4|\$1\.004000/);
  }
});

test('completed cost observations label reconciliation explicitly and clear when provider evidence becomes stale',async()=>{
  const at=Date.parse('2026-11-14T23:34:00Z'),f=await harness({now:at,researchStatus:researchFixture(at),providerStatus:{costStudy:completedCostStudy()}});await f.flush();
  assert.match(f.elements.get('researchBillingStudy').textContent,/matches the observed whole-key change.*attribution remains unverified/);
  f.setNow(at+3001);f.render();assert.match(f.elements.get('researchBillingStudy').textContent,/billing comparison unavailable/);
  assert.doesNotMatch(f.elements.get('researchBillingStudy').textContent,/\$0\.004000|requests 4/);
  assert.equal(f.providerRequests.length,0);assert.equal(f.panelMessages.some(message=>message.event==='PREPARE'||message.event==='COMMIT'),false);
});

test('current entry exit risk and horizon render locally from paired sources without submitting a proposal',async()=>{
  const fixture=candidateFixture('YES');fixture.state.researchPreferences={feeMode:'non_gold_kalshi',settlementFeeCents:0,side:'YES',targetPriceCents:80,stopPriceCents:20};
  fixture.providerStatus.runningCostEstimate={status:'assumed',value:2,roundStart:fixture.state.observation.window.start,asOf:fixture.state.observation.window.start};
  const f=await harness({...fixture,panel:true,researchStatus:researchFixture(fixture.now)});await f.flush();
  assert.match(f.elements.get('researchEntryPlan').textContent,/YES: proposed bid 40¢ × 1.*\$0\.44/);
  assert.match(f.elements.get('researchExitPlan').textContent,/Proposed target 80¢ \(\$0\.33\); stop 20¢ \(-\$0\.27\)/);
  assert.match(f.elements.get('researchRisk').textContent,/Planned stop loss \$0\.27.*Maximum settlement loss \$0\.44/);
  assert.match(f.elements.get('researchInvalidation').textContent,/Plan expires.*changed contract, price, forecast, fee basis or stale source/);
  assert.match(f.elements.get('researchChallenge').textContent,/WAIT remains an option.*not another independent model opinion/);
  assert.equal(f.providerRequests.length,0);assert.equal(f.panelMessages.some(message=>message.event==='PREPARE'||message.event==='COMMIT'),false);
  f.setNow(fixture.now+5000);f.render();await f.flush();assert.match(f.elements.get('researchEntryPlan').textContent,/unavailable/);
});

test('spend-limit completion preserves the Unlimited or finite remaining-cycle label',async()=>{
  for(const [cycleLimit,remainingCycles]of [[0,null],[5,3]]){
    const f=await harness({workflowStatus:{state:'completed',mode:'auto',reason:'spending_limit_reached',cycleLimit,remainingCycles}});await f.flush();
    assert.match(f.elements.get('workflowStatus').textContent,/Spend limit reached/);assert.doesNotMatch(f.elements.get('workflowStatus').textContent,/Countdown complete/);
    assert.match(f.elements.get('workflowRemaining').textContent,cycleLimit===0?/Unlimited 15-minute cycles/:/3 cycles left/);
  }
});

test('a stale status cannot change the mode between the Start label and its click',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  const f=await harness({settings:true,now,state:{workflowPreferences:{mode:'manual',cycleLimit:0}},workflowStatus:{state:'stopped',mode:'auto'}});
  assert.equal(f.elements.get('workflowStart').textContent,'Start Manual');f.setNow(now+3000);
  await f.click('workflowStart');assert.equal(f.panelMessages.find(m=>m.type==='WORKFLOW_START').mode,'manual');
});

test('explicit mode toggles select the mode that Start then uses',async()=>{
  for(const [runtimeMode,chosenMode] of [['manual','auto'],['auto','manual']]){
    const f=await harness({settings:true,workflowStatus:{state:'stopped',mode:runtimeMode}});
    await f.click(chosenMode==='auto'?'workflowAuto':'workflowManual');
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);assert.equal(f.state.workflowPreferences.mode,chosenMode);
    await f.click('workflowStart');if(chosenMode==='auto')await f.click('workflowStart');
    assert.equal(f.panelMessages.find(m=>m.type==='WORKFLOW_START').mode,chosenMode);
  }
});
test('mode buttons are disabled during a run and clicking them never switches or starts it',async()=>{
  const f=await harness({settings:true,workflowStatus:{state:'running',mode:'manual'}});
  assert.equal(f.elements.get('workflowAuto').disabled,true);assert.equal(f.elements.get('workflowManual').disabled,true);
  await f.click('workflowAuto');assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
  assert.equal(f.state.workflowPreferences,undefined);
});
test('Auto confirmation expires after ten seconds and needs a fresh confirmation',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),f=await harness({settings:true,now,state:{workflowPreferences:{mode:'auto',cycleLimit:0}}});
  await f.click('workflowStart');assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
  f.setNow(now+10001);f.render();await f.flush();assert.equal(f.elements.get('workflowStart').textContent,'Start Auto');
  await f.click('workflowStart');assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false,'an expired confirmation does not start');
  await f.click('workflowStart');assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
});
test('Stop revokes pending Auto consent even when its outcome is unconfirmed',async()=>{
  for(const options of [{},{failedWorkflowStop:true},{workflowStopResult:{state:'paused',reason:'stop_unconfirmed',stopPending:true}}]){
    const f=await harness({settings:true,state:{workflowPreferences:{mode:'auto',cycleLimit:2}},...options});
    await f.click('workflowStart');assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
    await f.click('workflowStop');assert.equal(f.elements.get('workflowStart').textContent,'Start Auto');
    await f.click('workflowStart');assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0,'Stop requires a new review before an Auto start request');
    if(!options.failedWorkflowStop&&!options.workflowStopResult){
      await f.click('workflowStart');assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
    }
  }
});

test('Manual first click after a saved countdown uses three even before its storage notification',async()=>{
  const f=await harness({panel:true,delayWorkflowPreferenceNotifications:true,
    state:{workflowPreferences:{mode:'manual',cycleLimit:5,countdownCycles:5}}});
  f.edit('workflowCycles','3');
  await f.elements.get('workflowCycles').handlers.change();
  assert.equal(f.state.workflowPreferences.cycleLimit,3);
  await f.click('workflowStart');
  assert.deepEqual(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').map(m=>[m.mode,m.cycleLimit]),[['manual',3]]);
  f.deliverPreferenceChanges();
  assert.equal(f.elements.get('workflowRemaining').textContent,'3 cycles left');
});

test('Manual first click has a visible reason while a countdown is dirty or saving and Stop wins',async()=>{
  const gate=deferred(),f=await harness({panel:true,delayCyclesStorage:gate,
    state:{workflowPreferences:{mode:'manual',cycleLimit:5,countdownCycles:5}}});
  f.edit('workflowCycles','1');
  assert.equal(f.elements.get('workflowStart').disabled,true);
  assert.match(f.elements.get('workflowControlResult').textContent,/Save.*countdown/);
  const save=f.elements.get('workflowCycles').handlers.change();
  assert.match(f.elements.get('workflowControlResult').textContent,/Saving.*countdown/);
  await f.click('workflowStart');await f.click('workflowStop');
  gate.resolve();await save;f.render();await f.flush();
  assert.match(f.elements.get('workflowControlResult').textContent,/Run stopped/);
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='AUTO_ARM'),false);
  assert.equal(f.elements.get('workflowStart').disabled,false);
  await f.click('workflowStart');
  assert.deepEqual(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').map(m=>[m.mode,m.cycleLimit]),[['manual',1]]);
  assert.equal(f.elements.get('workflowStatus').textContent,'Manual running');
});

test('Manual first click shows the current setup failure until another view starts successfully',async()=>{
  const f=await harness({panel:true,state:{workflowPreferences:{mode:'manual',cycleLimit:3,countdownCycles:3}},
    workflowStartPreflight:{status:'companion_not_ready',dependency:{state:'blocked',code:'PORT_OWNER_UNVERIFIED'}}});
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/PORT_OWNER_UNVERIFIED/);
  await f.setStorage({companionStartup:{state:'ready_preserved',code:'COMPANION_READY'}});
  f.render();await f.flush();
  assert.match(f.elements.get('workflowControlResult').textContent,/PORT_OWNER_UNVERIFIED/);
  f.updateWorkflow({state:'running',cycleLimit:3,remainingCycles:3,reason:null});
  f.render();await f.flush();
  assert.equal(f.elements.get('workflowStatus').textContent,'Manual running');
  assert.doesNotMatch(f.elements.get('workflowControlResult').textContent,/PORT_OWNER_UNVERIFIED/);
  assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'),false);
});

test('Manual first click reports a worker refusal even when the old run had a different countdown',async()=>{
  const f=await harness({panel:true,state:{workflowPreferences:{mode:'manual',cycleLimit:3,countdownCycles:3}},
    workflowStartPreflight:{state:'stopped',mode:'manual',cycleLimit:5,remainingCycles:5,reason:'working_budget_save_pending',
      stopPending:false,recoveryPending:false,limits:require('../extension/workflow-session.js').defaults,
      automatic:{state:'disarmed',recoveryPending:false}}});
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/working_budget_save_pending/);
  assert.equal(f.elements.get('workflowStart').disabled,false);
});

test('dirty invalid and saving countdowns revoke Auto consent until the saved value is freshly reviewed',async()=>{
  for(const surface of [{settings:true},{panel:true}]){
    for(const invalid of ['1.5','']){
      const f=await harness({...surface,state:{workflowPreferences:{mode:'auto',cycleLimit:5,countdownCycles:5}}});
      await f.click('workflowStart');assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
      f.edit('workflowCycles',invalid);assert.equal(f.elements.get('workflowStart').textContent,'Start Auto');
      assert.equal(f.elements.get('workflowStart').disabled,true);await f.click('workflowStart');
      assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
      await f.elements.get('workflowCycles').handlers.change();assert.match(f.elements.get('workflowControlResult').textContent,/Choose 1 to 20/);
      await f.click('workflowStart');assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    }
    const gate=deferred(),f=await harness({...surface,state:{workflowPreferences:{mode:'auto',cycleLimit:5,countdownCycles:5}},delayCyclesStorage:gate});
    await f.click('workflowStart');f.edit('workflowCycles','1');const saving=f.elements.get('workflowCycles').handlers.change();await f.flush();
    await f.click('workflowStart');assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    assert.equal(f.state.workflowPreferences.cycleLimit,5);assert.equal(f.elements.get('workflowStart').disabled,true);
    gate.resolve();await saving;assert.equal(f.state.workflowPreferences.cycleLimit,1);assert.equal(f.elements.get('workflowStart').disabled,false);
    await f.click('workflowStart');assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
    assert.match(f.elements.get('workflowControlResult').textContent,/1 cycles/);assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    await f.click('workflowStart');assert.equal(f.panelMessages.find(m=>m.type==='WORKFLOW_START').cycleLimit,1);
  }
});

test('failed countdown saves and edits newer than a late save after Stop keep Start blocked',async()=>{
  for(const surface of [{settings:true},{panel:true}]){
    const failed=await harness({...surface,state:{workflowPreferences:{mode:'auto',cycleLimit:5,countdownCycles:5}},failCyclesStorage:true});
    await failed.click('workflowStart');failed.edit('workflowCycles','1');await failed.elements.get('workflowCycles').handlers.change();
    assert.match(failed.elements.get('workflowControlResult').textContent,/Countdown not saved/);assert.equal(failed.state.workflowPreferences.cycleLimit,5);
    await failed.click('workflowStart');assert.equal(failed.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    const gate=deferred(),f=await harness({...surface,state:{workflowPreferences:{mode:'auto',cycleLimit:5,countdownCycles:5}},delayCyclesStorage:gate});
    await f.click('workflowStart');f.edit('workflowCycles','1');const saving=f.elements.get('workflowCycles').handlers.change();await f.flush();
    f.edit('workflowCycles','2');await f.click('workflowStop');gate.resolve();await saving;
    assert.match(f.elements.get('workflowControlResult').textContent,/Run stopped/);assert.equal(f.elements.get('workflowStart').disabled,true);
    await f.click('workflowStart');assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    await f.elements.get('workflowCycles').handlers.change();await f.click('workflowStart');
    assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    assert.match(f.elements.get('workflowControlResult').textContent,/2 cycles/);
  }
});

test('a matching countdown saved after Stop still requires fresh Auto confirmation',async()=>{
  for(const surface of [{settings:true},{panel:true}]){
    const gate=deferred(),f=await harness({...surface,state:{workflowPreferences:{mode:'auto',cycleLimit:5,countdownCycles:5}},delayCyclesStorage:gate});
    await f.click('workflowStart');f.edit('workflowCycles','1');const saving=f.elements.get('workflowCycles').handlers.change();await f.flush();
    await f.click('workflowStop');gate.resolve();await saving;f.render();await f.flush();
    assert.match(f.elements.get('workflowControlResult').textContent,/Run stopped/);
    assert.equal(f.elements.get('workflowStart').disabled,false);
    assert.equal(f.elements.get('workflowStart').textContent,'Start Auto');
    await f.click('workflowStart');
    assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
    assert.match(f.elements.get('workflowControlResult').textContent,/1 cycles/);
    assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||m.type==='AUTO_ARM'),false);
    await f.click('workflowStart');
    assert.deepEqual(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').map(m=>[m.mode,m.cycleLimit]),[['auto',1]]);
  }
});

test('an Auto confirmation is invalidated when the limits or countdown change before Confirm',async()=>{
  const f=await harness({settings:true,state:{workflowPreferences:{mode:'auto',cycleLimit:0}}});
  await f.click('workflowStart');assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
  f.edit('autoSessionBudget','9.00');await f.click('saveWorkflowLimits');
  assert.equal(f.elements.get('workflowStart').textContent,'Start Auto','changed limits require a fresh confirmation');
  await f.click('workflowStart');assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
  assert.match(f.elements.get('workflowControlResult').textContent,/spend up to \$9\.00/);
  await f.click('workflowStart');assert.equal(f.panelMessages.find(m=>m.type==='WORKFLOW_START').limits.maxSpendCents,900);
});
test('Start reports an already active run instead of claiming a mismatch',async()=>{
  const f=await harness({settings:true,workflowStartResult:{state:'running',mode:'manual',reason:'run_already_active'}});
  await f.click('workflowStart');assert.match(f.elements.get('workflowControlResult').textContent,/already active/);
  assert.equal(f.panelMessages.find(m=>m.type==='WORKFLOW_START').requireStopped,true);
});
test('unsaved limit edits block Start so the run never uses limits other than those shown',async()=>{
  const f=await harness({settings:true});f.edit('autoSessionBudget','10.00');f.edit('autoSessionContracts','5');
  await f.click('workflowStart');assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
  assert.match(f.elements.get('workflowControlResult').textContent,/unsaved limit edits/);
  await f.click('saveWorkflowLimits');await f.click('workflowStart');
  const start=f.panelMessages.find(m=>m.type==='WORKFLOW_START');
  assert.equal(start.limits.maxSpendCents,1000);assert.equal(start.limits.maxContractsPerCycle,5);
});
test('Apply Jev interval saves only the edited timer in all three views, independently of observations',async()=>{
  for(const view of [{panel:true},{panel:false},{settings:true}]){
    const f=await harness({...view,state:{intervalSeconds:1},providerStatus:{
      settings:{intervalSeconds:30,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5}}});
    const text=id=>f.elements.get(id).textContent;
    f.edit('providerInterval','24');f.blur();
    f.edit('missingScanThreshold','11');f.edit('screenshotEnabled',true,true);
    await f.click('saveInterval');f.render();await f.flush();
    assert.match(text('intervalStatus'),/observations.*1s.*Jev unchanged/i);
    assert.match(text('providerIntervalHint'),/30 seconds.*24 seconds.*unapplied.*Apply Jev interval/i);
    assert.equal(f.providerRequests.length,0);
    await f.click('saveProviderInterval');
    assert.equal(f.providerRequests.length,1);
    assert.ok(f.providerRequests[0].url.endsWith('/provider/settings'));
    assert.deepEqual(f.providerRequests[0].body,{intervalSeconds:24});
    assert.match(text('providerIntervalStatus'),/^Saved.*24 seconds/i);
    assert.doesNotMatch(text('providerIntervalHint'),/unapplied/i);
    assert.equal(f.elements.get('missingScanThreshold').value,'11');
    assert.equal(f.elements.get('screenshotEnabled').checked,true);
    assert.equal(f.state.intervalSeconds,1);
    assert.equal(f.modelTicks(),0);
    assert.ok(!f.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM'].includes(m.type)));
    f.edit('providerInterval','25');
    assert.doesNotMatch(text('providerIntervalStatus'),/saved/i);
    assert.match(text('providerIntervalHint'),/24 seconds.*25 seconds.*unapplied/i);
  }
});
test('Apply Jev interval rejects invalid seconds and separates unconfirmed and in-memory changes',async()=>{
  for(const mismatch of [true,false]){
    const old={settings:{intervalSeconds:30},persistence:{available:true,reason:'saved'}};
    const f=await harness({settings:true,providerStatus:old,readProvider:async()=>mismatch?old:null,
      settingsPersistence:mismatch?old.persistence:{available:false,reason:'save_failed'}});
    const result=()=>f.elements.get('providerIntervalStatus').textContent;
    f.edit('providerInterval','2.5');await f.click('saveProviderInterval');
    assert.match(result(),/whole number.*1 to 60/);assert.equal(f.providerRequests.length,0);
    f.edit('providerInterval','24');await f.click('saveProviderInterval');
    assert.match(result(),mismatch?/unconfirmed.*30 seconds/i:/24 seconds.*memory.*storage unconfirmed/i);
    assert.equal(Number(f.elements.get('providerInterval').value),24);
    assert.equal(f.providerRequests.length,1);
    if(!mismatch){
      f.edit('providerInterval','20');
      assert.match(f.elements.get('providerIntervalHint').textContent,/24 seconds.*storage unconfirmed.*20 seconds.*unapplied/i);
    }
  }
});
test('Apply Jev interval removes an obsolete save confirmation when a later poll reports a change',async()=>{
  const f=await harness({settings:true});
  f.edit('providerInterval','24');await f.click('saveProviderInterval');
  const result=()=>f.elements.get('providerIntervalStatus').textContent;
  assert.match(result(),/^Saved.*24 seconds/);
  f.updateProviderSettings({intervalSeconds:30});await f.click('refreshSettings');
  assert.equal(Number(f.elements.get('providerInterval').value),30);
  assert.match(f.elements.get('providerIntervalHint').textContent,/30 seconds/);
  assert.equal(result(),'');
  assert.equal(f.providerRequests.length,1);
});
test('Apply Jev interval and full settings block competing saves and preserve newer timer edits',async()=>{
  for(const button of ['saveProviderInterval','saveProviderSettings']){
    const readback=deferred();let saving=false;
    const f=await harness({settings:true,readProvider:async()=>{if(saving)await readback.promise;}});
    f.edit('providerInterval','24');saving=true;
    const pending=f.click(button);await f.flush();
    for(const id of ['saveProviderInterval','saveProviderSettings']){
      assert.equal(f.elements.get(id).disabled,true);await f.click(id);
    }
    f.edit('providerInterval','19');readback.resolve();await pending;
    await f.click('refreshSettings');
    assert.equal(f.providerRequests.length,1);
    assert.equal(f.elements.get('saveProviderInterval').disabled,false);
    assert.equal(f.elements.get('saveProviderSettings').disabled,false);
    assert.equal(Number(f.elements.get('providerInterval').value),19);
    assert.match(f.elements.get('providerIntervalHint').textContent,/24 seconds.*19 seconds.*unapplied/i);
  }
});
test('Jev settings verify the active cadence and keep the requested value when readback disagrees',async()=>{
  const old={settings:{intervalSeconds:30,screenshotEnabled:false,missingScanThreshold:2},persistence:{available:true,reason:'saved'}};
  const f=await harness({panel:true,providerStatus:old,readProvider:async()=>old});
  f.edit('providerInterval','24');
  assert.match(f.elements.get('providerIntervalHint').textContent,/30 seconds/);
  await f.click('saveProviderSettings');
  assert.match(f.elements.get('providerSettingsStatus').textContent,/unconfirmed.*30 seconds/i);
  f.render();await f.flush();
  assert.equal(Number(f.elements.get('providerInterval').value),24);
  assert.equal(f.providerRequests.length,1);
});
test('Jev settings explain failed persistence without claiming that 24 seconds was saved',async()=>{
  const f=await harness({panel:true,settingsPersistence:{available:false,reason:'save_failed'}});
  f.edit('providerInterval','24');
  await f.click('saveProviderSettings');
  assert.match(f.elements.get('providerSettingsStatus').textContent,/24 seconds.*(not saved|unconfirmed)/i);
  f.updateProviderSettings({intervalSeconds:30});f.render();await f.flush();
  assert.equal(Number(f.elements.get('providerInterval').value),24);
});
test('Jev settings retain edits made during readback and ignore a late poll from before Save',async()=>{
  const old={settings:{intervalSeconds:30,screenshotEnabled:false,missingScanThreshold:2}};
  const latePoll=deferred(),readback=deferred();
  let stage='initial';
  const f=await harness({settings:true,providerStatus:old,readProvider:async()=>{
    if(stage==='poll'){await latePoll.promise;return old;}
    if(stage==='save')await readback.promise;
    return null;
  }});
  stage='poll';const poll=f.click('refreshSettings');await f.flush();
  stage='save';f.edit('providerInterval','24');const saving=f.click('saveProviderSettings');await f.flush();
  f.edit('missingScanThreshold','4');
  readback.resolve();await saving;
  latePoll.resolve();await poll;
  assert.match(f.elements.get('providerSettingsStatus').textContent,/^Saved\..*24 seconds/);
  assert.equal(Number(f.elements.get('providerInterval').value),24);
  assert.equal(Number(f.elements.get('missingScanThreshold').value),4);
  assert.equal(f.providerRequests.length,1);
});
test('Apply Jev settings validates locally, reports next to the button and never sends the countdown',async()=>{
  const f=await harness({settings:true});
  f.edit('providerInterval','0');await f.click('saveProviderSettings');
  assert.equal(f.providerRequests.some(r=>r.url.endsWith('/settings')),false);
  assert.match(f.elements.get('providerSettingsStatus').textContent,/whole number of seconds from 1 to 60/);
  f.edit('providerInterval','20');f.edit('missingScanThreshold','11');await f.click('saveProviderSettings');
  assert.match(f.elements.get('providerSettingsStatus').textContent,/from 1 to 10/);
  f.edit('missingScanThreshold','3');await f.click('saveProviderSettings');
  const body=f.providerRequests.find(r=>r.url.endsWith('/settings')).body;
  assert.equal('roundLimit' in body,false);assert.equal(body.intervalSeconds,20);assert.equal(body.missingScanThreshold,3);
  assert.match(f.elements.get('providerSettingsStatus').textContent,/^Saved\./);
});
test('Live Sync follows the verified run or saved mode without a third threshold',async()=>{
  const f=await harness({settings:true,state:{liveSyncEnabled:true,strengthThreshold:9,workflowPreferences:{mode:'manual',cycleLimit:0,limits:{minRating:5}}}});
  await f.flush();assert.equal(f.state.strengthThreshold,5,'a stale separate Live Sync threshold is aligned to the run preference');
  assert.equal(f.elements.has('strengthThreshold'),false,'the duplicate threshold input is gone');
  f.edit('manualSessionRating','6');await f.click('saveWorkflowLimits');assert.equal(f.state.strengthThreshold,6);
  await f.click('saveLiveSync');assert.match(f.elements.get('liveSyncSettingsStatus').textContent,/Live Sync needs 6\/10/);
  const active=await harness({settings:true,state:{liveSyncEnabled:true,strengthThreshold:9,
    workflowPreferences:{mode:'auto',autoMinRating:10,limits:{minRating:6}}},
    workflowStatus:{state:'running',mode:'manual',limits:{minRating:7}}});
  await active.flush();
  assert.equal(active.state.strengthThreshold,6);
  assert.equal(active.elements.get('manualSessionRating').value,6);
  assert.equal(active.elements.get('autoSessionRating').value,10);
});

for(const saved of [undefined,9])test('Manual minimum edit retains the effective Auto trigger on restart '+saved,async()=>{
  const workflowPreferences={mode:'manual',limits:{minRating:8},...(saved?{autoMinRating:saved}:{})};
  const f=await harness({settings:true,state:{workflowPreferences}});
  f.edit('manualSessionRating','7');await f.click('saveWorkflowLimits');
  const stored=structuredClone(f.state.workflowPreferences);
  assert.equal(stored.limits.minRating,7);
  assert.equal(stored.autoMinRating,saved??8);
  const next=await harness({panel:true,state:{workflowPreferences:stored}});
  assert.equal(next.elements.get('autoSessionRating').value,saved??8);
  assert.equal(next.elements.get('manualSessionRating').value,7);
  assertPassivePanel(next);
});

test('legacy entry EV persists for both modes until Auto saves its own score',async()=>{
  const state={workflowPreferences:{mode:'manual',limits:{minRating:8}}};
  const f=await harness({settings:true,state});
  assert.equal(f.elements.get('manualSessionRating').value,8);
  assert.equal(f.elements.get('autoSessionRating').value,8);
  f.edit('autoMaxPrice','75');await f.click('saveWorkflowLimits');
  assert.equal(Object.hasOwn(f.state.workflowPreferences,'autoMinRating'),false);
  f.edit('autoSessionRating','11');await f.click('saveWorkflowLimits');
  assert.equal(Object.hasOwn(f.state.workflowPreferences,'autoMinRating'),false);
  f.edit('autoSessionRating','9');await f.click('saveWorkflowLimits');
  assert.equal(f.state.workflowPreferences.limits.minRating,8);
  assert.equal(f.state.workflowPreferences.autoMinRating,9);
  const reopened=await harness({panel:true,state:{workflowPreferences:structuredClone(f.state.workflowPreferences)}});
  assert.equal(reopened.elements.get('manualSessionRating').value,8);
  assert.equal(reopened.elements.get('autoSessionRating').value,9);
  assert.equal(reopened.elements.get('autoMaxPrice').value,75);
});

test('an EV 8 Manual NO passes its saved 7 while confirmed Auto uses its own 9',async()=>{
  const fixture=candidateFixture('NO',{bid:64,ask:66}),snapshot=privateFixture(fixture);
  snapshot.binding.side='NO';
  fixture.providerStatus.lastForecast.probabilityYes=.35;
  fixture.state.workflowPreferences={mode:'manual',limits:{minRating:7},autoMinRating:9};
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,workflowStatus:{state:'stopped'}});
  await f.click('workflowStart');
  const manual=f.panelMessages.find(message=>message.type==='WORKFLOW_START');
  assert.equal(manual.mode,'manual');assert.equal(manual.limits.minRating,7);
  await f.click('checkTicket');
  assert.equal(f.elements.get('noActionStrength').textContent,'8');
  assert.equal(f.elements.get('noSelectBUY').disabled,false);
  await f.click('noSelectBUY');
  const proposal=f.panelMessages.find(message=>message.event==='PREPARE').proposal;

  await f.click('workflowStop');await f.click('workflowAuto');await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/minimum entry EV score 9\/10/);
  assert.equal(f.panelMessages.filter(message=>message.type==='WORKFLOW_START').length,1);
  await f.click('workflowStart');
  const auto=f.panelMessages.filter(message=>message.type==='WORKFLOW_START').at(-1);
  assert.equal(auto.mode,'auto');assert.equal(auto.limits.minRating,9);
  assert.equal(f.state.workflowPreferences.limits.minRating,7);
  const {publicEligible}=require('../extension/auto-policy.js');
  assert.equal(publicEligible(proposal,manual.limits,fixture.now),true);
  assert.equal(publicEligible(proposal,auto.limits,fixture.now),false);
});

test('a changed Auto score invalidates the displayed confirmation',async()=>{
  const f=await harness({settings:true,state:{workflowPreferences:{mode:'auto',limits:{minRating:7},autoMinRating:9}}});
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/minimum entry EV score 9\/10/);
  await f.setStorage({workflowPreferences:{...f.state.workflowPreferences,autoMinRating:8}});
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/minimum entry EV score 8\/10/);
  assert.equal(f.panelMessages.some(message=>message.type==='WORKFLOW_START'),false);
  await f.click('workflowStart');
  assert.equal(f.panelMessages.find(message=>message.type==='WORKFLOW_START').limits.minRating,8);
});

test('Auto confirmation compares persisted limits even before the storage notification arrives',async()=>{
  const f=await harness({settings:true,delayWorkflowPreferenceNotifications:true,
    state:{workflowPreferences:{mode:'auto',limits:{minRating:7},autoMinRating:8}}});
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/minimum entry EV score 8\/10/);
  await f.setStorage({workflowPreferences:{...f.state.workflowPreferences,autoMinRating:9}});
  assert.equal(f.elements.get('autoSessionRating').value,8);
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/Auto limits changed/);
  assert.equal(f.panelMessages.some(message=>message.type==='WORKFLOW_START'),false);
  f.deliverPreferenceChanges();
  await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/minimum entry EV score 9\/10/);
  await f.click('workflowStart');
  assert.equal(f.panelMessages.find(message=>message.type==='WORKFLOW_START').limits.minRating,9);
});

test('a reported Auto score change invalidates confirmation even if the score changes back',async()=>{
  const f=await harness({settings:true,delayWorkflowPreferenceNotifications:true,
    state:{workflowPreferences:{mode:'auto',limits:{minRating:7},autoMinRating:8}}});
  await f.click('workflowStart');
  await f.setStorage({workflowPreferences:{...f.state.workflowPreferences,autoMinRating:9}});
  await f.setStorage({workflowPreferences:{...f.state.workflowPreferences,autoMinRating:8}});
  f.deliverPreferenceChanges();
  assert.equal(f.elements.get('workflowStart').textContent,'Start Auto');
  await f.click('workflowStart');
  assert.equal(f.panelMessages.some(message=>message.type==='WORKFLOW_START'),false);
  assert.equal(f.elements.get('workflowStart').textContent,'Confirm Start Auto');
});

test('a Manual header Start acknowledgement preserves newer Auto settings',async()=>{
  const gate=deferred(),f=await harness({settings:true,workflowStartGate:gate,
    state:{workflowPreferences:{mode:'manual',limits:{minRating:7},autoMinRating:8}}});
  const starting=f.click('workflowStart');
  await f.flush();
  assert.equal(f.panelMessages.find(message=>message.type==='WORKFLOW_START').limits.minRating,7);
  await f.setStorage({workflowPreferences:{...f.state.workflowPreferences,autoMinRating:9}});
  gate.resolve();await starting;
  assert.equal(f.state.workflowPreferences.autoMinRating,9);
  assert.equal(f.state.strengthThreshold,7);
  assert.match(f.elements.get('workflowStatus').textContent,/Manual running/);
});
test('tabs follow the ARIA tabs pattern with arrow, Home and End keys',async()=>{
  const f=await harness({panel:true});
  f.elements.get('overviewTab').handlers.keydown({key:'ArrowRight',preventDefault(){}});
  assert.equal(f.elements.get('observationsPane').hidden,false);assert.equal(f.elements.get('overview').hidden,true);
  assert.equal(f.elements.get('observationsTab').attributes['aria-selected'],'true');assert.equal(f.elements.get('observationsTab').attributes.tabindex,'0');
  assert.equal(f.elements.get('overviewTab').attributes.tabindex,'-1');
  f.elements.get('observationsTab').handlers.keydown({key:'End',preventDefault(){}});assert.equal(f.elements.get('activity').hidden,false);
  f.elements.get('activityTab').handlers.keydown({key:'ArrowRight',preventDefault(){}});assert.equal(f.elements.get('overview').hidden,false);
  assert.match(f.html,/<nav class="tabs" role="tablist"/);assert.match(f.html,/id="settingsPane" class="body" role="tabpanel" aria-labelledby="openSettings"/);
});

test('a resolved but unconfirmed Stop response never claims the run stopped',async()=>{
  for(const state of ['paused','running','starting']){
    const f=await harness({settings:true,workflowStatus:{state:'running',mode:'auto'},workflowStopResult:{state,reason:'stop_unconfirmed'}});
    await f.click('workflowStop');
    assert.match(f.elements.get('workflowControlResult').textContent,/Stop is unconfirmed/);
    assert.doesNotMatch(f.elements.get('workflowControlResult').textContent,/Run stopped/);
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_STOP').length,1);
  }
});

test('direct Jev pause rejects ignored Stop acknowledgments and only confirmed OFF clears the hold',async()=>{
  for(const flag of ['running','requestInFlight','analysisResumePending','forecastRefreshPending']){
    const options={panel:true,state:{enabled:true},providerStatus:{configured:true,running:true,state:'running'},
      providerStopResult:{[flag]:true,...(flag==='running'?{state:'running'}:{})}};
    const f=await harness(options);await f.click('toggleJev');
    assert.match(f.elements.get('jevControlStatus').textContent,/Stop is unconfirmed/,flag);
    assert.equal(f.elements.get('toggleJev').textContent,'Retry Jev pause',flag);
    assert.notEqual(f.elements.get('recommendationTitle').textContent,'BUY YES');
    const before=f.providerRequests.length;await f.click('settingsStartJev');
    assert.equal(f.providerRequests.length,before,'Start cannot overwrite an unconfirmed Stop');
    options.providerStopResult={};f.updateProvider({running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false});
    await f.click('toggleJev');assert.equal(f.providerRequests.at(-1).body.action,'stop');
    assert.doesNotMatch(f.elements.get('jevControlStatus').textContent,/unconfirmed/);assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');
    assert.equal(f.providerRequests.filter(v=>v.body.action==='start').length,0);
  }
});

test('late unconfirmed direct Pause reply cannot overwrite a newer confirmed Stop',async()=>{
  const gate=deferred(),options={panel:true,state:{enabled:true},providerStatus:{configured:true,running:true,state:'running'},
    providerStopGate:gate,providerStopResult:{running:true,state:'running'}};
  const f=await harness(options),first=f.click('toggleJev');await f.flush();
  options.providerStopResult={};options.providerStopGate=null;const second=f.click('settingsStopJev');await second;
  assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');
  gate.resolve();await first;assert.equal(f.elements.get('toggleJev').textContent,'Start Jev recommendations');
  assert.doesNotMatch(f.elements.get('jevControlStatus').textContent,/unconfirmed/);
  assert.equal(f.providerRequests.filter(v=>v.body.action==='stop').length,2);assert.equal(f.providerRequests.filter(v=>v.body.action==='start').length,0);
});

test('inline Jev Start cannot bypass an owned controller Stop awaiting confirmation',async()=>{
  for(const running of [false,true]){
    const f=await harness({panel:true,state:{enabled:true},providerStatus:{configured:true,running,state:running?'running':'configured_stopped'},
      workflowStatus:{state:'paused',mode:'manual',cycleLimit:2,remainingCycles:1,reason:'stop_unconfirmed',stopPending:true,recoveryPending:false}});
    await f.click('settingsStartJev');assert.equal(f.providerRequests.some(v=>v.body.action==='start'),false);
    assert.match(f.elements.get('jevControlStatus').textContent,/Stop is unconfirmed/);
    assert.equal(f.elements.get('workflowStop').disabled,false,'explicit run Stop remains available');
    f.updateWorkflow({state:'stopped',reason:'user_stopped',stopPending:false,recoveryPending:false});f.render();await f.flush();
    await f.click('settingsStartJev');assert.equal(f.panelMessages.filter(v=>v.type==='WORKFLOW_START').at(-1).mode,'manual','standalone analysis starts a bounded Manual run after confirmed Stop');
    assert.equal(f.panelMessages.filter(v=>v.type==='WORKFLOW_START').at(-1).cycleLimit,5);
    assert.equal(f.panelMessages.some(v=>v.type==='AUTO_ARM'),false);
  }
});

test('entry cards expose the gated EV score and close cards identify an independent exit-value score',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture);
  Object.assign(fixture.state.observation.pairs[0],{bid:59,ask:60});
  Object.assign(fixture.providerStatus.lastForecast,{strength:7,probabilityYes:.84});
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,workflowStatus:{limits:{minRating:7}}});
  await f.click('checkTicket');assert.equal(f.elements.get('yesActionStrength').textContent,'7');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);assert.match(f.elements.get('yesActionName').textContent,/entry EV heuristic/);
  assert.match(f.elements.get('yesSignalMath').textContent,/7\/10 is informational only/);
  const closing=candidateFixture('YES'),held=privateFixture(closing);Object.assign(closing.state.observation.pairs[0],{bid:60,ask:61});
  Object.assign(closing.providerStatus.lastForecast,{strength:4,probabilityYes:.3});held.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  const panel=await harness({...closing,panel:true,proposals:true,privateSnapshot:held,workflowStatus:{limits:{minRating:7}}});await panel.click('checkTicket');
  assert.equal(panel.elements.get('heldCLOSEActionStrength').textContent,'10');assert.equal(panel.elements.get('heldCLOSESelect').disabled,false);
  assert.match(panel.elements.get('heldCLOSERating').textContent,/exit-value score/);
  assert.match(panel.elements.get('heldCLOSEStrengthGauge').attributes['aria-valuetext'],/not Jev confidence/);
});


test('VR2 entry cards show independent current-ask EV and leave historical accuracy unrated',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),5);Object.assign(fixture.providerStatus.lastForecast,{strength:1,modelAction:'WAIT',probabilityYes:.8});
  Object.assign(fixture.state.observation.pairs[0],{bid:59,ask:60});Object.assign(fixture.state.observation.pairs[1],{bid:29,ask:30});
  bindCandidateBook(fixture);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});await f.click('checkTicket');
  assert.equal(f.elements.get('yesActionStrength').textContent,'6');assert.equal(f.elements.get('noActionStrength').textContent,'3');
  assert.match(f.elements.get('yesSignalMath').textContent,/\+16\.00% of possible payouts.*current ask.*assumed trading fees/);
  assert.match(f.elements.get('noSignalMath').textContent,/-14\.00% of possible payouts/);
  assert.match(f.elements.get('yesActionName').textContent,/entry EV heuristic/);assert.equal(f.elements.get('yesSelectBUY').disabled,false);
  assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');assert.match(f.elements.get('strengthLabel').textContent,/Accuracy confidence: not established/);
  assert.match(f.elements.get('forecastDetails').textContent,/Jev advisory strength 1\/10.*informational only/);
  const original=JSON.stringify(fixture.providerStatus.lastForecast);
  await f.setStorage({observation:{...fixture.state.observation,pairs:fixture.state.observation.pairs.map(p=>({...p,bid:p.side==='YES'?84:9,ask:p.side==='YES'?85:10}))}});
  assert.equal(f.elements.get('yesActionStrength').textContent,'4');assert.equal(f.elements.get('noActionStrength').textContent,'5');
  assert.equal(f.elements.get('noSelectBUY').disabled,false);assert.equal(JSON.stringify(fixture.providerStatus.lastForecast),original);
  f.setNow(fixture.now+31000);f.render();await f.flush();assert.equal(f.elements.get('yesActionStrength').textContent,'4');
  assert.equal(f.elements.get('noActionStrength').textContent,'5');assert.equal(f.elements.get('noSelectBUY').disabled,true);
  for(const side of ['yes','no']){
    assert.match(f.elements.get(side+'ActionName').textContent,/historical.*forecast expired.*quote 31s old/i);
    assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
    await f.click(side+'SelectBUY');
  }
  assertPassivePanel(f);
});
test('entry cards keep the last rated YES and NO display through same-market refresh only',async()=>{
  for(const boundary of ['Stop','rollover','age','changed forecast identity','missing instrument','changed instrument','different owned run','remote Start']){
    const fixture=candidateFixture('YES'),original=bindCandidateBook(fixture);
    Object.assign(fixture.providerStatus.lastForecast,{modelAction:'WAIT',probabilityYes:.8});
    Object.assign(original.pairs[0],{bid:32,ask:34});Object.assign(original.pairs[1],{bid:29,ask:30});
    const snapshot=privateFixture(fixture),book=boundary==='different owned run'?ownedBookFixture(fixture,snapshot):null;
    if(book)book.activeRun.runId='original-run';
    const workflowStatus=boundary==='remote Start'?{diagnostic:{operation:'start',sequence:1}}:undefined;
    const f=await harness({...fixture,panel:boundary!=='missing instrument',proposals:true,privateSnapshot:snapshot,executionBook:book,workflowStatus});
    await f.click('checkTicket');
    const scores=()=>['yes','no'].map(side=>f.elements.get(side+'ActionStrength').textContent);
    assert.deepEqual(scores(),book?['6','3']:['10','3'],boundary);

    f.setNow(fixture.now+1000);
    if(['age','rollover','missing instrument'].includes(boundary))await f.setStorage({observation:{...original,pairs:original.pairs.map(pair=>({...pair,bid:null,ask:null}))}});
    f.updateProvider({lastForecast:null,state:'waiting_for_current_data'});
    f.render();await f.flush();
    assert.deepEqual(scores(),book?['6','3']:['10','3'],boundary);
    for(const side of ['yes','no']){
      assert.match(f.elements.get(side+'ActionName').textContent,/last rated.*refreshing.*quote [0-9]+s old/i,boundary);
      if(boundary==='age')assert.match(f.elements.get(side+'FillState').textContent,/executable ask unavailable/i);
      assert.match(f.elements.get(side+'StrengthGauge').attributes['aria-valuetext'],/last rated/i,boundary);
      assert.equal(f.elements.get(side+'Recommended').textContent,'—',boundary);
      assert.equal(f.elements.get(side+'SelectBUY').disabled,true,boundary);
      await f.click(side+'SelectBUY');
    }
    assert.equal(f.panelMessages.some(message=>['PREPARE','COMMIT','UPDATE'].includes(message.event)),false,boundary);

    if(boundary==='age'){
      f.setNow(fixture.now+59999);f.render();await f.flush();
      assert.deepEqual(scores(),book?['6','3']:['10','3'],boundary);
      f.setNow(fixture.now+60000);f.render();await f.flush();
    }else if(boundary==='missing instrument'||boundary==='changed instrument'){
      const observation=boundary==='missing instrument'?{...original,pairs:[]}:withVerifiedBook(original,'33333333-3333-4333-8333-333333333333');
      await f.setStorage({observation});f.render();await f.flush();
    }else if(boundary==='rollover'){
      const at='2026-11-14T23:45:01.000Z',title='BTC 15 min · 6:45–7:00 PM EST';
      const about=original.terms.condition.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM')
        .replace(/^If /,'Will the price of Bitcoin be at or above the $63,713.28 target price? If ');
      const terms=Market.parseAbout(about,title,null);
      const next=PublicRecords.sanitizeObservation(withVerifiedBook(pairedObservation({...original,title,terms,window:terms.window,observedAt:at}),
        '33333333-3333-4333-8333-333333333333'));
      f.setNow(Date.parse(at));
      await f.setStorage({observation:next,spot:spotObservation(at),observationBinding:{collectorCommandId:f.state.collectorCommandId,
        eventTabId:f.state.eventTabId,sourceUrl:next.sourceUrl,roundKey:next.roundKey}});
      f.render();await f.flush();
      assert.equal(f.elements.get('yesActionName').textContent,'Waiting for first forecast');
    }else if(boundary==='changed forecast identity'){
      f.updateProvider({lastForecast:{...fixture.providerStatus.lastForecast,contractFingerprint:'other-contract'},state:'running'});
      f.render();await f.flush();
    }else if(book){
      book.activeRun.runId='successor-run';
      await f.click('checkTicket');
    }else if(boundary==='remote Start'){
      f.updateWorkflow({diagnostic:{operation:'start',sequence:3}});f.render();await f.flush();f.render();await f.flush();
    }else{
      f.setNow(fixture.now+2000);
      f.updateProvider({lastForecast:{...fixture.providerStatus.lastForecast,probabilityYes:.2},state:'running'});
      f.render();await f.flush();
      assert.deepEqual(scores(),['3','10']);
      assert.doesNotMatch(f.elements.get('noActionName').textContent,/last rated/i);
      f.updateProvider({lastForecast:null,state:'waiting_for_current_data'});f.render();await f.flush();
      assert.deepEqual(scores(),['3','10']);
      await f.click('workflowStop');
    }
    assert.deepEqual(scores(),['—','—'],boundary);
    for(const side of ['yes','no'])assert.equal(f.elements.get(side+'SelectBUY').disabled,true,boundary);
  }
});
for(const panel of [true,false])test('Auto preflight refusal does not attribute a previous Stop to this attempt '+panel,async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  const state={enabled:true,workflowPreferences:{mode:'auto',cycleLimit:3,countdownCycles:3}};
  const prior={state:'stopped',mode:'manual',reason:'user_stopped',stopPending:false,recoveryPending:false};
  const refused={...prior,mode:'auto',reason:'startup_data_unavailable',setupBlocked:true,cycleLimit:3,remainingCycles:3,deadline:null};
  for(const setupStatus of [undefined,refused]){
    const f=await harness({panel,now,state,workflowStatus:prior,
      workflowStartPreflight:{status:'observations_not_ready',reason:'collector_changed',setupStatus}});
    await f.click('workflowStart');
    await f.click('workflowStart');
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
    f.setNow(now+3000);
    f.updateWorkflow(setupStatus||prior);
    f.render();await f.flush();f.render();
    const text=id=>f.elements.get(id).textContent;
    assert.match(text('workflowStatus'),setupStatus?/Auto Start blocked.*startup_data_unavailable/:/^stopped$/);
    assert.match(text('workflowControlResult'),/Auto did not start/);
    assert.doesNotMatch(text('workflowStatus')+' '+text('workflowControlResult'),/user.stopped/i);
    assert.equal(f.panelMessages.some(m=>['WORKFLOW_STOP','AUTO_DISARM','AUTO_ARM'].includes(m.type)),false);
    if(setupStatus)assert.match(text('workflowHelp'),/Check the BTC event and price/);
    await f.click('workflowStop');
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_STOP').length,1);
    assert.match(text('workflowControlResult'),/Run stopped/);
  }

  const fallback=await harness({panel,now,state,workflowStatus:prior,workflowStartResult:prior});
  await fallback.click('workflowStart');
  await fallback.click('workflowStart');
  assert.match(fallback.elements.get('workflowControlResult').textContent,/Auto Start did not complete.*stopped run/);
  assert.equal(fallback.elements.get('workflowStatus').textContent,'stopped');
  assert.equal(fallback.panelMessages.some(m=>['WORKFLOW_STOP','AUTO_DISARM','AUTO_ARM'].includes(m.type)),false);

  const remote=await harness({panel,now,state,workflowStatus:{...prior,state:'starting',mode:'auto',reason:null,cycleLimit:3,remainingCycles:3}});
  assert.match(remote.elements.get('workflowStatus').textContent,/Auto starting/);
  remote.setNow(now+3000);
  remote.updateWorkflow(refused);remote.render();await remote.flush();remote.render();
  assert.equal(remote.elements.get('workflowStatus').textContent,'Auto Start blocked · startup_data_unavailable');
  assert.equal(remote.panelMessages.some(m=>['WORKFLOW_STOP','AUTO_DISARM','AUTO_ARM'].includes(m.type)),false);
});

for(const [panel,cycleLimit] of [[true,4],[false,4],[true,0]])test('Confirmed Auto stays armed while waiting for entry admission '+panel+' '+cycleLimit,async()=>{
  const base=candidateFixture('YES');
  const now=base.now, deadline=cycleLimit===0?null:new Date(Math.floor(now/900000)*900000+cycleLimit*900000).toISOString();
  const pending={state:'starting',mode:'auto',autoStartPending:true,setupPending:true,reason:'startup_waiting_for_sources',
    stopPending:false,recoveryPending:false,cycleLimit,remainingCycles:cycleLimit||null,deadline};
  const state={...base.state,workflowPreferences:{mode:'auto',cycleLimit,countdownCycles:4,autoMaxLossCents:127}};
  const f=await harness({...base,state,panel,proposals:true,workflowStartResult:pending,
    workflowStopResult:{autoStartPending:false,setupPending:false},automaticStatus:{state:'disarmed',recoveryPending:false}});
  const text=id=>f.elements.get(id).textContent;
  await f.click('workflowStart');assert.match(text('workflowControlResult'),/Confirm Start Auto/);
  await f.click('workflowStart');
  const starts=f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
  assert.equal(starts.length,1);assert.equal(starts[0].limits.maxLossCents,127);
  assert.equal(text('workflowStatus'),'Auto armed · waiting for entry checks');
  assert.match(text('automaticStatus'),/orders blocked/i);
  assert.equal(f.elements.get('workflowStart').disabled,true);assert.equal(f.elements.get('workflowStop').disabled,false);
  for(const side of ['yes','no'])assert.equal(f.elements.get(side+'SelectBUY').disabled,true);
  const polled=f.panelMessages.filter(m=>m.type==='WORKFLOW_STATUS').length;
  f.updateWorkflow({remainingCycles:cycleLimit?cycleLimit-1:null});f.setNow(now+3000);f.render();await f.flush();f.render();
  assert.ok(f.panelMessages.filter(m=>m.type==='WORKFLOW_STATUS').length>polled);
  assert.match(text('workflowRemaining'),cycleLimit?/3 cycles left/:/Unlimited/);
  assert.equal(text('workflowStatus'),'Auto armed · waiting for entry checks');
  await f.click('workflowStart');
  assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
  const remote=await harness({...base,state,panel:!panel,proposals:true,workflowStatus:{...pending,limits:starts[0].limits},
    automaticStatus:{state:'disarmed',recoveryPending:false}});
  assert.match(remote.elements.get('workflowStatus').textContent,/Auto armed · waiting/);
  assert.equal(remote.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM','WORKFLOW_STOP'].includes(m.type)),false);
  remote.setNow(now+3000);remote.updateWorkflow({state:'stopped',reason:'not_started',autoStartPending:false,setupPending:false});
  remote.render();await remote.flush();remote.render();
  assert.doesNotMatch(remote.elements.get('workflowStatus').textContent,/Auto armed/);
  assert.equal(remote.panelMessages.some(m=>['WORKFLOW_START','AUTO_ARM','WORKFLOW_STOP'].includes(m.type)),false);
  if(panel&&cycleLimit){
    await f.click('workflowStop');
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_STOP').length,1);
    assert.match(text('workflowControlResult'),/Run stopped/);
  }else if(cycleLimit){
    f.updateWorkflow({state:'completed',reason:'countdown_complete',remainingCycles:0,autoStartPending:false,setupPending:false});
    f.setNow(Date.parse(deadline));f.render();await f.flush();f.render();
    assert.match(text('workflowStatus'),/Countdown complete/);
    assert.doesNotMatch(text('workflowControlResult'),/armed/i);
  }else{
    f.updateWorkflow({state:'running',reason:null,autoStartPending:false,setupPending:false});
    f.updateAutomatic({state:'armed',limits:starts[0].limits,recoveryPending:false});
    f.setNow(now+6000);f.render();await f.flush();f.render();
    assert.match(text('workflowStatus'),/Auto running/);
    assert.match(text('automaticStatus'),/Automatic submission: ARMED/);
    assert.doesNotMatch(text('workflowControlResult'),/waiting/i);
  }
  assert.equal(f.panelMessages.some(m=>['AUTO_ARM','AUTO_DISARM'].includes(m.type)||['PREPARE','COMMIT'].includes(m.event)),false);
});

test('Malformed Auto waiting status cannot acknowledge a confirmed Start',async()=>{
  const base=candidateFixture('YES'),deadline=new Date(Math.floor(base.now/900000)*900000+4*900000).toISOString();
  const state={...base.state,workflowPreferences:{mode:'auto',cycleLimit:4,countdownCycles:4,autoMaxLossCents:127}};
  const pending={state:'starting',mode:'auto',autoStartPending:true,setupPending:true,reason:'startup_waiting_for_sources',
    stopPending:false,recoveryPending:false,cycleLimit:4,remainingCycles:4,deadline};
  for(const change of [{mode:'manual'},{deadline:null},{stopPending:true},{setupPending:false},{limits:{maxSpendCents:300,maxLossCents:300}}]){
    const f=await harness({...base,state:structuredClone(state),panel:true,workflowStartResult:{...pending,...change}});
    await f.click('workflowStart');await f.click('workflowStart');
    assert.match(f.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/);
    assert.doesNotMatch(f.elements.get('workflowStatus').textContent,/Auto armed/);
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
    assert.equal(f.panelMessages.some(m=>['AUTO_ARM','AUTO_DISARM','WORKFLOW_STOP'].includes(m.type)),false);
  }
});

test('VR2 startup blockers show safe concrete reasons and never promise automatic recovery for a stopped attempt',async()=>{
  for(const [code,phrase]of [['private_state_unverified','position and orders'],['execution_uncertain','uncertain'],['forecast_unavailable_or_changed','forecast'],['automatic_context_unavailable','transport'],['limits_required','limits'],
    ['declared_pool_required','Settings'],['own_ledger_unavailable','repair'],['own_fees_unknown','fees'],['own_contract_conflict','identity'],['own_opposite_positions','opposing'],['declared_cap_exceeded','working budget'],['run_cap_exceeded','spend limit'],['PRIVATE_CANARY','unknown']]){
    const f=await harness({panel:true,workflowStatus:{state:'paused',mode:'auto',reason:'automatic_not_ready',startBlocker:code,recoveryPending:false,stopPending:false}});
    assert.match(f.elements.get('workflowStatus').textContent,new RegExp(phrase,'i'));assert.match(f.elements.get('workflowHelp').textContent,/Start Auto again/);
    assert.doesNotMatch(f.elements.get('workflowStatus').textContent,/PRIVATE_CANARY|resumes automatically/);
  }
});
test('Manual refusal replaces the previous Stop in the panel and identifies an earlier order without claiming a countdown',async()=>{
  const setupStatus={state:'stopped',mode:'manual',cycleLimit:3,remainingCycles:3,deadline:null,reason:'execution_uncertain',
    setupBlocked:true,entryDiagnosticReason:'prior_order_proof_refused',stopPending:false,recoveryPending:false,automatic:{state:'disarmed'}};
  const f=await harness({panel:true,state:{enabled:true,workflowPreferences:{mode:'manual',cycleLimit:3,countdownCycles:3}},
    workflowStatus:{state:'stopped',mode:'manual',reason:'user_stopped',cycleLimit:5,remainingCycles:5},
    workflowStartPreflight:{status:'app_entry_blocked',reason:'execution_uncertain',observations:'active',setupStatus}});
  await f.click('workflowStart');
  const status=()=>f.elements.get('workflowStatus').textContent;
  assert.match(status(),/Manual Start blocked.*execution_uncertain/);
  assert.match(f.elements.get('workflowControlResult').textContent,/earlier order.*different market/i);
  f.updateWorkflow(setupStatus);f.render();await f.flush();
  assert.match(status(),/Manual Start blocked/);
  assert.match(f.elements.get('workflowHelp').textContent,/Do not (repeat|resubmit)/i);
  assert.match(f.elements.get('workflowRemaining').textContent,/3 cycles selected/i);
  f.updateWorkflow({entryDiagnosticReason:'promotion_scope_market'});f.render();await f.flush();
  assert.match(f.elements.get('workflowHelp').textContent,/current market.*earlier.order check/i);
  assert.doesNotMatch(f.elements.get('workflowControlResult').textContent,/different market/i);
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_STOP'),false);
  assert.equal(f.state.workflowPreferences.cycleLimit,3);
  await f.click('workflowStop');
  assert.equal(status(),'stopped');
  assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_STOP').length,1);
});
test('typed app-entry preflight rejection gives an actionable reason without accepting Start or overwriting mode preferences',async()=>{
  for(const [code,phrase]of [['declared_pool_required','Settings'],['own_ledger_unavailable','repair'],['own_fees_unknown','fees'],['own_contract_conflict','identity'],
    ['own_opposite_positions','opposing'],['declared_cap_exceeded','working budget'],['run_cap_exceeded','spend limit'],['execution_uncertain','Reconcile'],['PRIVATE_CANARY','unknown']]){
    const f=await harness({settings:true,state:{enabled:true,workflowPreferences:{mode:'auto',cycleLimit:0}},providerStatus:{configured:true,running:false},
      workflowStartPreflight:{status:'app_entry_blocked',reason:code}});
    await f.click('startJev');assert.match(f.elements.get('workflowControlResult').textContent,new RegExp(phrase,'i'));
    assert.doesNotMatch(f.elements.get('workflowControlResult').textContent,/PRIVATE_CANARY|started:/);assert.equal(f.state.workflowPreferences.mode,'auto');
    assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'||m.event==='PREPARE'||m.event==='COMMIT'),false);assert.equal(f.providerRequests.length,0);
    if(code==='PRIVATE_CANARY')continue;
    const setupStatus={state:'stopped',mode:'manual',setupBlocked:true,cycleLimit:3,remainingCycles:3,deadline:null,
      reason:code,stopPending:false,recoveryPending:false,automatic:{state:'disarmed'}};
    const panel=await harness({panel:true,state:{enabled:true,workflowPreferences:{mode:'manual',cycleLimit:3,countdownCycles:3}},
      workflowStatus:{state:'stopped',reason:'user_stopped'},workflowStartPreflight:{status:'app_entry_blocked',reason:code,setupStatus}});
    await panel.click('workflowStart');
    assert.equal(panel.elements.get('workflowStatus').textContent,'Manual Start blocked · '+code);
    assert.match(panel.elements.get('workflowHelp').textContent,new RegExp(phrase,'i'));
    assert.equal(panel.elements.get('workflowRemaining').textContent,'3 cycles selected');
  }
});


for(const view of [{panel:true},{panel:false},{settings:true}])test('Auto loss limit persists only on deliberate Save '+JSON.stringify(view),async()=>{
  const state={enabled:true,workflowPreferences:{mode:'auto',cycleLimit:3,countdownCycles:3,limits:{maxSpendCents:325},autoMaxLossCents:55}};
  for(const [typed,amount,shown] of [['',undefined,'$3.25'],['1.27',127,'$1.27'],['90071992547409.91',Number.MAX_SAFE_INTEGER,'$90071992547409.91']]){
    const first=await harness({...view,state:structuredClone(state)});
    assert.match(first.html,/<label for="autoRunLoss">Auto net loss limit per run/);
    assert.equal(first.elements.get('autoRunLoss').value,'0.55');
    first.edit('autoRunLoss',typed);
    await first.click('workflowStart');
    assert.equal(first.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    assert.equal(first.state.workflowPreferences.autoMaxLossCents,55);
    await first.click('saveWorkflowLimits');
    assert.equal(Object.hasOwn(first.state.workflowPreferences,'autoMaxLossCents'),amount!==undefined);
    assert.equal(first.state.workflowPreferences.autoMaxLossCents,amount);
    assert.equal(first.state.workflowPreferences.limits.maxSpendCents,325);
    assert.equal(first.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    const f=await harness({...view,state:structuredClone(first.state)}),before=structuredClone(first.state.workflowPreferences);
    assert.equal(f.elements.get('autoRunLoss').value,typed);
    await f.click('workflowStart');
    assert.ok(f.elements.get('workflowControlResult').textContent.includes('net loss limit '+shown));
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    await f.click('workflowStart');
    const starts=f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
    assert.equal(starts.length,1);assert.equal(starts[0].mode,'auto');
    assert.equal(starts[0].limits.maxLossCents,amount);assert.equal(starts[0].limits.maxSpendCents,325);
    assert.deepEqual(f.state.workflowPreferences,before);
    assert.equal(f.panelMessages.some(m=>['AUTO_ARM','AUTO_DISARM','WORKFLOW_STOP'].includes(m.type)||['PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('Editing an Auto loss limit requires confirmation and Manual ignores the field',async()=>{
  const state={enabled:true,workflowPreferences:{mode:'auto',cycleLimit:3,countdownCycles:3,autoMaxLossCents:125}};
  const f=await harness({panel:true,state});
  await f.click('workflowStart');
  f.edit('autoRunLoss','1.50');await f.click('saveWorkflowLimits');await f.click('workflowStart');
  assert.match(f.elements.get('workflowControlResult').textContent,/net loss limit [$]1[.]50/);
  assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
  for(const bad of ['0','-3','1.001','2e1','90071992547409.92','text']){
    f.edit('autoRunLoss',bad);await f.click('saveWorkflowLimits');
    assert.match(f.elements.get('automaticControlResult').textContent,/positive Auto net loss limit/);
    assert.equal(f.state.workflowPreferences.autoMaxLossCents,150);
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
  }
  await f.click('workflowManual');await f.click('workflowStart');
  const start=f.panelMessages.find(m=>m.type==='WORKFLOW_START');
  assert.equal(start.mode,'manual');assert.equal(Object.hasOwn(start.limits,'maxLossCents'),false);
  assert.equal(f.state.workflowPreferences.autoMaxLossCents,150);
});

test('Malformed saved Auto loss limit fails closed until explicitly corrected',async()=>{
  for(const bad of [null,'100',0,Number.MAX_SAFE_INTEGER+1]){
    const state={enabled:true,workflowPreferences:{mode:'auto',cycleLimit:3,countdownCycles:3,autoMaxLossCents:bad}};
    const f=await harness({panel:true,state});
    await f.click('workflowStart');
    assert.match(f.elements.get('workflowControlResult').textContent,/positive Auto net loss limit/);
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);
    assert.equal(f.state.workflowPreferences.autoMaxLossCents,bad);
    f.edit('autoRunLoss','');await f.click('saveWorkflowLimits');
    assert.equal(Object.hasOwn(f.state.workflowPreferences,'autoMaxLossCents'),false);
  }
});

test('A completed Auto run reports its net loss limit and keeps explicit Stop available',async()=>{
  const f=await harness({panel:true,workflowStatus:{mode:'auto',state:'completed',reason:'loss_limit_reached',cycleLimit:3,remainingCycles:2},
    automaticStatus:{state:'completed',reason:'loss_limit_reached'}});
  assert.match(f.elements.get('workflowStatus').textContent,/Net loss limit reached/);
  assert.doesNotMatch(f.elements.get('workflowStatus').textContent,/countdown complete|spend limit/i);
  assert.match(f.elements.get('automaticStatus').textContent,/net loss limit reached/i);
  assert.equal(f.elements.get('workflowStop').disabled,false);
  assert.equal(f.panelMessages.some(m=>['WORKFLOW_START','WORKFLOW_STOP','AUTO_ARM','AUTO_DISARM'].includes(m.type)),false);
});

test('all settings views label both entry EV scores for their mode',async()=>{
  for(const surface of [{},{panel:true},{settings:true}]){
    const f=await harness(surface);
    assert.match(f.html,/<label for="manualSessionRating">Manual minimum entry EV score<\/label>/);
    assert.match(f.html,/<label for="autoSessionRating">Auto minimum entry EV score<\/label>/);
    assert.match(f.html,/Scores 6, 7, 8, 9 and 10 start at [+]10%, [+]20%, [+]25%, [+]30% and [+]35% of possible payouts after fees/);
    assert.match(f.html,/Auto checks this minimum again at Review using the displayed fees/);
    assert.match(f.html,/Jev strength is informational/);
  }
});


test('SM2 standalone Jev start uses bounded Manual five and never implicitly arms Auto',async()=>{
  for(const [settings,id]of [[false,'toggleJev'],[true,'startJev'],[false,'settingsStartJev']]){
    const f=await harness({settings,panel:!settings,state:{enabled:true,workflowPreferences:{mode:'auto',cycleLimit:0}},providerStatus:{configured:true,running:false}});
    await f.click(id);const starts=f.panelMessages.filter(m=>m.type==='WORKFLOW_START');assert.equal(starts.length,1);
    assert.equal(starts[0].mode,'manual');assert.equal(starts[0].cycleLimit,5);assert.equal(starts[0].requireStopped,true);
    assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'),false);assert.equal(f.providerRequests.some(r=>r.body.action==='start'),false);
  }
});
test('SM2 owned runs preserve mode countdown limits and identity on Jev resume and use workflow Stop for pause',async()=>{
  for(const mode of ['manual','auto']){
    const status={state:'running',mode,cycleLimit:3,remainingCycles:2,deadline:'2026-11-15T00:00:00Z',spentCents:45,limits:{minRating:7}};
    const f=await harness({panel:true,now:Date.parse('2026-11-14T23:34:00Z'),state:{enabled:true},providerStatus:{configured:true,running:false},workflowStatus:status});
    await f.click('toggleJev');assert.equal(f.providerRequests.at(-1).body.action,'start');assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'),false);
    assert.equal(f.state.workflowPreferences,undefined);assert.equal(f.elements.get('workflowRemaining').textContent,'2 cycles left');
    await f.click('toggleJev');assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_STOP').length,1);
  }
});
test('SM2 startup cannot bypass unknown workflow exhausted countdown or execution uncertainty',async()=>{
  for(const workflowStatus of [{state:'unknown',mode:null},{state:'running',mode:'auto',cycleLimit:3,remainingCycles:0},
    {state:'paused',mode:'auto',reason:'automatic_not_ready',startBlocker:'execution_uncertain',recoveryPending:false}]){
    const f=await harness({panel:true,state:{enabled:true},providerStatus:{configured:true,running:false},workflowStatus});await f.click('toggleJev');
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,0);assert.equal(f.providerRequests.some(r=>r.body.action==='start'),false);
  }
});


test('SM2 Stop wins over an in-flight standalone Manual five start without automatic activation',async()=>{
  const gate=deferred(),f=await harness({panel:true,state:{enabled:true},providerStatus:{configured:true,running:false},workflowStartGate:gate});
  const starting=f.click('toggleJev');await f.flush();assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
  await f.click('workflowStop');gate.resolve();await starting;assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_STOP').length,1);
  assert.equal(f.elements.get('workflowStatus').textContent,'stopped');assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'),false);
  assert.equal(f.providerRequests.some(r=>r.body.action==='start'),false);
});

test('P1 acknowledged explicit header Start supersedes an earlier Jev Stop for Manual and Auto',async()=>{
  for(const mode of ['manual','auto']){
    const fixture=candidateFixture('YES');fixture.state.workflowPreferences={mode,cycleLimit:5,countdownCycles:5};
    Object.assign(fixture.providerStatus.lastForecast,{strength:1,modelAction:'WAIT',probabilityYes:.84});
    Object.assign(fixture.state.observation.pairs[0],{bid:59,ask:60});Object.assign(fixture.state.observation.pairs[1],{bid:29,ask:30});
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStatus:{mode}});
    await f.click('toggleJev');assert.match(f.elements.get('workflowStatus').textContent,/stopped/);
    assert.equal(f.elements.get('yesActionStrength').textContent,'—');assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    await f.click('workflowStart');if(mode==='auto')await f.click('workflowStart');f.render();await f.flush();
    assert.match(f.elements.get('workflowStatus').textContent,new RegExp(mode==='auto'?'Auto running':'Manual running'));
    assert.equal(f.elements.get('recommendationTitle').textContent,'BUY YES');
    assert.equal(f.elements.get('yesActionStrength').textContent,'7');assert.equal(f.elements.get('noActionStrength').textContent,'3');
    assert.match(f.elements.get('yesSignalMath').textContent,/\+20\.00% of possible payouts.*Jev advisory strength 1\/10/);
    assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
    assert.equal(f.elements.get('yesSelectBUY').disabled,mode==='auto');
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
    assert.equal(f.panelMessages.some(m=>m.type==='AUTO_ARM'||['PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('P1 provider and workflow status alone cannot supersede local Stop intent',async()=>{
  const fixture=candidateFixture('YES'),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
  await f.click('toggleJev');
  f.updateProvider({running:true,state:'running'});f.updateWorkflow({state:'running',stopPending:false,recoveryPending:false});f.render();await f.flush();
  assert.match(f.elements.get('workflowStatus').textContent,/Manual running/);
  assert.equal(f.elements.get('recommendationTitle').textContent,'Stop not confirmed');assert.equal(f.elements.get('yesActionStrength').textContent,'—');
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  f.setNow(fixture.now+3000);f.render();await f.flush();
  assert.equal(f.elements.get('recommendationTitle').textContent,'Stop not confirmed');assert.equal(f.elements.get('yesSelectBUY').disabled,true);
  assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_START'||['PREPARE','COMMIT'].includes(m.event)),false);
});

test('P1 failed malformed pending and already-active Start acknowledgements preserve Stop intent',async()=>{
  const cases=[{failedWorkflowStart:true},{failedWorkflowBindingSave:true},{failedWorkflowStop:true},
    {workflowStartResult:{status:'companion_not_ready'}},{workflowStartResult:{mode:null}},{workflowStartResult:{mode:'auto'}},{workflowStartResult:{cycleLimit:1}},
    {workflowStartResult:{limits:{minRating:1}}},{workflowStartResult:{state:'starting'}},{workflowStartResult:{state:'paused'}},
    {workflowStartResult:{reason:'run_already_active'}},{workflowStartResult:{stopPending:true}},{workflowStartResult:{recoveryPending:true}},
    {workflowStartResult:{stopPending:undefined}},{workflowStartResult:{recoveryPending:undefined}},{workflowStartResult:{stopPending:'false'}}];
  for(const variant of cases){
    const fixture=candidateFixture('YES'),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),...variant});
    await f.click('toggleJev');await f.click('workflowStart');
    f.updateProvider({running:true,state:'running'});f.render();await f.flush();
    assert.equal(f.elements.get('recommendationTitle').textContent,'Stop not confirmed',JSON.stringify(variant));
    assert.equal(f.elements.get('yesActionStrength').textContent,'—');assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
    assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('P1 pending explicit Start does not supersede Stop before its acknowledged response',async()=>{
  const fixture=candidateFixture('YES',{bid:35,ask:36}),gate=deferred(),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStartGate:gate});
  await f.click('toggleJev');const starting=f.click('workflowStart');await f.flush();
  f.updateProvider({running:true,state:'running'});f.render();await f.flush();
  assert.equal(f.elements.get('recommendationTitle').textContent,'Stop not confirmed');assert.equal(f.elements.get('yesActionStrength').textContent,'—');
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
  gate.resolve();await starting;f.render();await f.flush();
  assert.equal(f.elements.get('recommendationTitle').textContent,'BUY YES');assert.equal(f.elements.get('yesActionStrength').textContent,'7');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);
});

test('P1 new Stop or disconnect during either Start await wins over the late acknowledgement',async()=>{
  for(const wait of ['acknowledgement','threshold binding'])for(const stop of ['workflowStop','settingsStopJev','disconnectJev']){
    const fixture=candidateFixture('YES'),gate=deferred(),options={...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)};
    const f=await harness(options);await f.click('toggleJev');
    options[wait==='acknowledgement'?'workflowStartGate':'workflowBindingSaveGate']=gate;
    const starting=f.click('workflowStart');await f.flush();
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);assert.equal(f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length,1);
    await f.click(stop);gate.resolve();await starting;
    f.updateProvider({configured:true,running:true,state:'running'});f.render();await f.flush();
    assert.equal(f.elements.get('recommendationTitle').textContent,'Stop not confirmed',wait+' '+stop);
    assert.equal(f.elements.get('yesActionStrength').textContent,'—');assert.equal(f.elements.get('yesSelectBUY').disabled,true);
    assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  }
});

test('P1 successful header Start preserves private unknown stale source and pending order guards',async()=>{
  for(const kind of ['private','source','native']){
    const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture);
    const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot};
    const f=await harness(options);await f.click('toggleJev');
    if(kind==='private')f.updatePrivate({...snapshot,position:{state:'unknown'},orders:{state:'unknown'}});
    if(kind==='source')await f.setStorage({spot:{...fixture.state.spot,sourceStatus:'stale'}});
    if(kind==='native')f.updatePrivate({...snapshot,orders:{...snapshot.orders,submissionPendingQuantity:1,pendingEntryQuantity:1}});
    await f.click('workflowStart');f.render();await f.flush();await f.click('checkTicket');
    assert.match(f.elements.get('workflowStatus').textContent,/Manual running/);
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');
    assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
    if(kind==='private')assert.equal(f.elements.get('yesActionStrength').textContent,'6');
  }
});

test('P1-R1 contradictory or malformed running acknowledgements cannot become Start authority',async()=>{
  const cases=[{reason:'stop_unconfirmed'},{reason:'execution_uncertain'},{startBlocker:'execution_uncertain'},
    ...[undefined,'',false,0,{}].map(reason=>({reason})),...[undefined,'',false,0,{}].map(startBlocker=>({startBlocker})),
    ...[undefined,null,'false',0,true].map(stopPending=>({stopPending})),...[undefined,null,'false',0,true].map(recoveryPending=>({recoveryPending}))];
  for(const acknowledgement of cases){
    const fixture=candidateFixture('YES'),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStartResult:acknowledgement});
    await f.click('toggleJev');const previousPreferences=JSON.stringify(f.state.workflowPreferences),before=f.changes.length;
    await f.click('workflowStart');
    assert.equal(f.elements.get('workflowStatus').textContent,'Run status unverified',JSON.stringify(acknowledgement));
    assert.match(f.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/);
    assert.equal(JSON.stringify(f.state.workflowPreferences),previousPreferences);
    assert.equal(f.changes.slice(before).some(change=>Object.hasOwn(change,'workflowPreferences')),false);
    f.render();await f.flush();
    assert.equal(f.elements.get('recommendationTitle').textContent,'Stop not confirmed');assert.equal(f.elements.get('yesActionStrength').textContent,'—');
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');await f.click('submitManualOrder');
    assert.equal(f.panelMessages.some(m=>['PREPARE','COMMIT'].includes(m.event)),false);
  }
  const fixture=candidateFixture('YES',{bid:35,ask:36}),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture)});
  await f.click('toggleJev');await f.click('workflowStart');f.render();await f.flush();
  assert.equal(f.elements.get('workflowStatus').textContent,'Manual running');assert.equal(f.elements.get('recommendationTitle').textContent,'BUY YES');
  assert.equal(f.elements.get('yesActionStrength').textContent,'7');assert.equal(f.elements.get('strengthNumber').textContent,'Unrated');
  assert.equal(f.elements.get('yesSelectBUY').disabled,false);await f.click('yesSelectBUY');
  assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
});

test('S3 a real pending Stop reply preserves prior Auto identity and the selected Manual countdown',async()=>{
  const {create,defaults}=require('../extension/workflow-session.js');
  const fixture=candidateFixture('YES'),controls=[];let pauseReady=false;
  const provider={configured:true,running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,
    state:'configured_stopped',settings:{intervalSeconds:30},safety:{ready:true},
    analysisSession:{phase:'active',anchorStart:'2026-11-14T23:30:00.000Z',deadline:'2026-11-15T00:45:00.000Z',limit:5}};
  const workflow=create({now:()=>fixture.now,ensureObservations:async()=>{},pauseActions:async()=>pauseReady,
    readProvider:async()=>structuredClone(provider),configureProvider:async settings=>{provider.settings=settings;},
    controlProvider:async command=>{controls.push(command);provider.running=command.action==='start';return structuredClone(provider);},
    automatic:{status:()=>({state:'disarmed',recoveryPending:false}),disarm:()=>{}}});
  assert.equal((await workflow.start({mode:'auto',cycleLimit:5,limits:{...defaults}})).stopPending,true);
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowSession:workflow,
    state:{...fixture.state,workflowPreferences:{mode:'auto',cycleLimit:5,countdownCycles:5}}});
  await f.click('workflowManual');await f.click('workflowCountdown');
  const preferences=JSON.stringify(f.state.workflowPreferences),before=f.changes.length;
  assert.equal(f.elements.get('workflowStart').textContent,'Start Manual');await f.click('workflowStart');
  assert.equal(f.elements.get('workflowControlResult').textContent,'Stop acknowledgement pending. Use Stop to retry. [stop_unconfirmed] Last Start check #1: native pause [native_pause_unconfirmed]. Stop replies: provider off, native native pause unconfirmed.');
  assert.equal(f.elements.get('workflowStatus').textContent,'paused · stop unconfirmed');
  assert.equal(workflow.status().mode,'auto');assert.equal(workflow.status().stopPending,true);assert.equal(workflow.status().deadline,null);
  assert.equal(JSON.stringify(f.state.workflowPreferences),preferences);assert.equal(f.changes.slice(before).some(v=>v.workflowPreferences),false);
  const request=f.panelMessages.find(v=>v.type==='WORKFLOW_START');assert.equal(request.mode,'manual');assert.equal(request.cycleLimit,5);
  assert.equal(f.elements.get('workflowStart').textContent,'Start Manual');assert.equal(f.elements.get('workflowStop').disabled,false);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');await f.click('submitManualOrder');
  assert.equal(f.panelMessages.some(v=>['PREPARE','COMMIT'].includes(v.event)||v.type==='AUTO_ARM'),false);
  assert.equal(controls.filter(v=>v.action==='start').length,0);
  pauseReady=true;await f.click('workflowStop');
  assert.equal(f.elements.get('workflowControlResult').textContent,'Run stopped. Already submitted orders still need reconciliation.');
  assert.equal(controls.filter(v=>v.action==='start').length,0);await f.click('workflowStart');
  assert.equal(f.elements.get('workflowStatus').textContent,'Manual running');assert.equal(workflow.status().mode,'manual');
  assert.equal(controls.filter(v=>v.action==='start').length,1);assert.equal(workflow.status().automatic.state,'disarmed');
});

test('S3 a same-mode pending Stop retains prior countdown without saving or granting entry authority',async()=>{
  const fixture=candidateFixture('YES'),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),
    workflowStatus:{state:'stopped'},state:{...fixture.state,workflowPreferences:{mode:'manual',cycleLimit:5,countdownCycles:5}},
    workflowStartResult:{state:'paused',mode:'manual',reason:'stop_unconfirmed',stopPending:true,recoveryPending:false,cycleLimit:2,remainingCycles:1}});
  const preferences=JSON.stringify(f.state.workflowPreferences),before=f.changes.length;await f.click('workflowStart');
  assert.equal(f.elements.get('workflowControlResult').textContent,'Stop acknowledgement pending. Use Stop to retry. [stop_unconfirmed]');
  assert.equal(f.elements.get('workflowStatus').textContent,'paused · stop unconfirmed');assert.equal(f.elements.get('workflowRemaining').textContent,'1 cycle left');
  assert.equal(JSON.stringify(f.state.workflowPreferences),preferences);assert.equal(f.changes.slice(before).some(v=>v.workflowPreferences),false);
  assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');await f.click('submitManualOrder');
  assert.equal(f.panelMessages.some(v=>['PREPARE','COMMIT'].includes(v.event)||v.type==='AUTO_ARM'),false);
});

test('S3 malformed or contradictory pending Stop receipts stay unconfirmed and cannot enable actions',async()=>{
  const invalid=[{state:'running'},{state:'stopped'},...[undefined,null,'false',false].map(stopPending=>({stopPending})),
    ...[undefined,null,'false',true].map(recoveryPending=>({recoveryPending})),
    ...[undefined,null,'workflow_start_failed'].map(reason=>({reason})),{mode:null},{mode:'AUTO'},
    {cycleLimit:'5'},{cycleLimit:21},{cycleLimit:-1},{cycleLimit:0,remainingCycles:0},{remainingCycles:'1'},{remainingCycles:6},{remainingCycles:-1}];
  for(const acknowledgement of invalid){
    const fixture=candidateFixture('YES'),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStatus:{state:'stopped'},
      state:{...fixture.state,workflowPreferences:{mode:'manual',cycleLimit:5,countdownCycles:5}},
      workflowStartResult:{state:'paused',mode:'manual',cycleLimit:5,remainingCycles:5,reason:'stop_unconfirmed',stopPending:true,recoveryPending:false,...acknowledgement}});
    const before=f.changes.length;await f.click('workflowStart');
    assert.equal(f.elements.get('workflowControlResult').textContent,'Start outcome unconfirmed. Use Stop to verify the run before trying again.',JSON.stringify(acknowledgement));
    assert.equal(f.elements.get('workflowStart').disabled,true);
    assert.equal(f.elements.get('workflowStatus').textContent,'Run status unverified');assert.equal(f.changes.slice(before).some(v=>v.workflowPreferences),false);
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);await f.click('yesSelectBUY');await f.click('submitManualOrder');
    assert.equal(f.panelMessages.some(v=>['PREPARE','COMMIT'].includes(v.event)||v.type==='AUTO_ARM'),false);
  }
  for(const automaticStatus of [{state:'armed'},{state:'submitting'},{state:undefined},{state:'disarmed',recoveryPending:true},{state:'disarmed',recoveryPending:'false'}]){
    const f=await harness({panel:true,automaticStatus,workflowStartResult:{state:'paused',reason:'stop_unconfirmed',stopPending:true,recoveryPending:false}});
    await f.click('workflowStart');assert.equal(f.elements.get('workflowControlResult').textContent,'Start outcome unconfirmed. Use Stop to verify the run before trying again.');
    assert.equal(f.elements.get('workflowStart').disabled,true);
    assert.equal(f.elements.get('workflowStatus').textContent,'Run status unverified');assert.equal(f.changes.some(v=>v.workflowPreferences),false);
  }
});

test('S3 a newer Stop or disconnect wins over a late pending Stop Start reply',async()=>{
  for(const control of ['workflowStop','disconnectJev']){
    const fixture=candidateFixture('YES'),gate=deferred(),f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:privateFixture(fixture),workflowStatus:{state:'stopped'},
      workflowStartGate:gate,workflowStartResult:{state:'paused',mode:'auto',reason:'stop_unconfirmed',stopPending:true,recoveryPending:false}});
    const starting=f.click('workflowStart');await f.flush();await f.click(control);
    const result=f.elements.get('workflowControlResult').textContent;gate.resolve();await starting;
    assert.equal(f.elements.get('workflowControlResult').textContent,result);assert.doesNotMatch(result,/Stop acknowledgement pending/);
    assert.equal(f.elements.get('yesSelectBUY').disabled,true);assert.equal(f.panelMessages.filter(v=>v.type==='WORKFLOW_START').length,1);
    assert.equal(f.panelMessages.some(v=>['PREPARE','COMMIT'].includes(v.event)||v.type==='AUTO_ARM'),false);
  }
});

function tradeHistoryBook(now,wins,losses,pending=0){
  const settled=wins+losses,actualRate=settled?wins/settled:null;
  return {schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',state:'ready',reason:null,
    ledgerId:'trade-history-fixture',revision:1,validatedAt:now,
    budget:{kind:'user-declared',declaredCapCents:500,reservedCents:0,debitedCents:0,availableDeclaredCents:500},
    appReceiptsPending:2,evHistory:{wins,losses,settled,pending,actualRate,evRate:settled?Math.min(.5,actualRate):null,checkedAt:now,complete:false}};
}

for(const panel of [true,false]){
  const surface=panel?'Activity sidebar':'popup',now=Date.parse('2026-12-16T08:01:00Z');
  test('Rolling 100 shows one estimate in '+surface,async()=>{
    for(const [wins,losses,modeled] of [[0,0,50],[0,1,49],[1,1,50],[0,4,48],[1,2,49],[3,10,46],[60,40,60],[42,58,42],[99,1,99],[1,99,1]]){
      const book=tradeHistoryBook(now,wins,losses,3),original=structuredClone(book);
      const f=await harness({panel,now,executionBook:book}),text=id=>f.elements.get(id).textContent;
      const card=f.html.match(/<section id="tradeHistory"[\s\S]*?<\/section>/)[0];
      assert.match(card,/Robinhood BTC 15 min · Rolling 100/);
      assert.match(card,/id="evActual"/);
      assert.match(card,/id="evCap"/);
      assert.equal((card.match(/<strong/g)||[]).length,1);
      assert.equal(text('evSample'),modeled+(modeled===1?' win':' wins')+' · '+(100-modeled)+(modeled===99?' loss':' losses'));
      assert.equal(text('rollingRate'),'Estimated win rate '+modeled+'%');
      assert.equal(text('evCap'),'Historical EV cap '+Math.min(modeled,50)+'%');
      if(wins+losses===0)assert.match(text('evActual'),/^No verified outcomes/);
      else assert.ok(text('evActual').includes('of '+(wins+losses)+' settled account payouts'));
      if(wins===3&&losses===10)assert.match(text('evActual'),/^3 wins · 10 losses · 23\.1% of 13 settled account payouts/);
      assert.equal(text('appHistoryActual'),'Verified app outcomes unavailable.');
      assert.match(text('appReceiptStatus'),/2 app orders await receipt verification/);
      assert.deepEqual(book,original);
      assert.equal(f.panelMessages.some(m=>['OWN_POOL_UPDATE','OWN_POOL_ENROLL','OWN_HISTORY_READ','AUTO_ARM'].includes(m.type)||m.event==='COMMIT'),false);
    }
  });
  test('Rolling 100 keeps the baseline for unread or excluded outcomes in '+surface,async()=>{
    const book=tradeHistoryBook(now,0,0);
    for(const checkedAt of [null,now]){
      Object.assign(book.evHistory,{checkedAt,unmatchedPayouts:3,unmatchedSells:2,ambiguous:4,unverified:7,pairedSells:6});
      const f=await harness({panel,now,executionBook:book});
      assert.equal(f.elements.get('evSample').textContent,'50 wins · 50 losses');
      assert.equal(f.elements.get('rollingRate').textContent,'Estimated win rate 50%');
    }
  });
  test('Rolling 100 hides missing, stale, future or inconsistent evidence in '+surface,async()=>{
    const book=tradeHistoryBook(now,60,40);
    for(const value of [null,{...book,validatedAt:now-60000},{...book,validatedAt:now+1},{...book,schema:'unknown'},
      {...book,evHistory:{...book.evHistory,evRate:.6}},{...book,evHistory:undefined},tradeHistoryBook(now,61,40)]){
      const f=await harness({panel,now,executionBook:value});
      f.setNow(now+500);f.render();await f.flush();
      assert.equal(f.elements.get('evSample').textContent,'—');
      assert.match(f.elements.get('rollingRate').textContent,/unavailable|refreshing/);
    }
  });
  test('Rolling 100 replaces the oldest result on a visible stopped refresh in '+surface,async()=>{
    let at=now,reads=0;
    const f=await harness({panel,now,readBudget:()=>{
      const book=++reads===1?tradeHistoryBook(at,60,40):tradeHistoryBook(at,59,41);
      book.evHistory.older=reads-1;
      return book;
    }});
    const tick=async()=>{f.setNow(at+=1000);f.render();await f.flush();};
    await f.click('activityTab');
    for(let i=0;i<29;i++)await tick();
    assert.equal(reads,1);assert.equal(f.elements.get('evSample').textContent,'60 wins · 40 losses');
    f.setVisibility('hidden');await tick();assert.equal(reads,1);
    f.setVisibility('visible');await tick();assert.equal(reads,2);
    assert.equal(f.elements.get('evSample').textContent,'59 wins · 41 losses');
    assert.equal(f.elements.get('rollingRate').textContent,'Estimated win rate 59%');
    assert.equal(f.panelMessages.some(m=>['WORKFLOW_START','OWN_HISTORY_READ','AUTO_ARM'].includes(m.type)||m.event==='COMMIT'),false);
  });
}

test('working budget settings save reads back the cap and keeps verified values on failure',async()=>{
  const budget={kind:'user-declared',declaredCapCents:500,reservedCents:42,debitedCents:50,availableDeclaredCents:408};
  const book={scope:'app-owned-entry',state:'ready',reason:null,budget};
  const f=await harness({settings:true,executionBook:book,updateBudget:({declaredCapCents})=>
    declaredCapCents===100?{saved:true,book:{...book,budget:{...budget,declaredCapCents,availableDeclaredCents:8}}}
      :{saved:false,reason:'own_ledger_unavailable'}});
  await f.flush();
  const save=f.elements.get('ownPoolSave'),status=f.elements.get('ownPoolStatus'),result=f.elements.get('ownPoolSaveStatus');
  assert.equal(save.hidden,false);
  assert.equal(save.disabled,false);
  assert.equal(f.elements.get('ownPoolBudget').value,'5.00');
  f.edit('ownPoolBudget','1.00');
  await f.click('ownPoolSave');
  assert.match(result.textContent,/Working budget saved/);
  assert.match(status.textContent,/pool \$1\.00 · committed \$0\.92 · available \$0\.08/);
  f.edit('ownPoolBudget','2.00');
  await f.click('ownPoolSave');
  f.render();
  assert.match(result.textContent,/Failed to verify/);
  assert.match(status.textContent,/Last verified: App working pool \$1\.00/);
  assert.deepEqual(f.panelMessages.filter(m=>m.type==='OWN_POOL_UPDATE').map(m=>m.declaredCapCents),[100,200]);
  assert.equal(f.panelMessages.some(m=>m.type==='OWN_POOL_ENROLL'||m.event==='PREPARE'||m.event==='COMMIT'),false);
});

for(const page of ['settings','panel','popup'])test('working budget recovers on '+page+' and preserves a typed draft until the stopped save',async()=>{
  let now=Date.parse('2026-12-10T09:00:00Z'),reads=0;
  const replies=[],initial={kind:'user-declared',declaredCapCents:500,reservedCents:42,debitedCents:50,availableDeclaredCents:408};
  let current={scope:'app-owned-entry',ledgerId:'test-pool',revision:2,budget:initial};
  const options={settings:page==='settings',panel:page==='panel',now,
    readBudget:()=>++reads===1?{scope:'app-owned-entry',state:'blocked',reason:'own_ledger_unavailable'}:structuredClone(current),
    updateBudget:({declaredCapCents})=>{
      replies.push(declaredCapCents);current={...current,revision:3,budget:{...initial,declaredCapCents,availableDeclaredCents:declaredCapCents-92}};
      return {saved:true,book:structuredClone(current)};
    }};
  const f=await harness(options),save=f.elements.get('ownPoolSave'),field=f.elements.get('ownPoolBudget');
  const tick=async delta=>{f.setNow(now+=delta);f.render();await f.flush();};
  await f.flush();assert.equal(save.hidden,true);f.edit('ownPoolBudget','3.57');
  for(let i=0;i<4;i++)await tick(1000);
  assert.equal(reads,1);await tick(1000);assert.equal(reads,2);assert.equal(save.hidden,false);
  assert.equal(save.disabled,false);assert.equal(field.value,'3.57');
  f.updateWorkflow({state:'running'});await tick(1000);assert.equal(save.disabled,true);
  f.updateWorkflow({state:'stopped',stopPending:true});await tick(1000);assert.equal(save.disabled,true);
  f.updateWorkflow({state:'stopped',stopPending:false});await tick(1000);assert.equal(save.disabled,false);
  await f.click('ownPoolSave');assert.deepEqual(replies,[357]);assert.equal(field.value,'3.57');
  assert.match(f.elements.get('ownPoolStatus').textContent,/pool \$3\.57 · committed \$0\.92 · available \$2\.65/);
  const reopened=await harness({...options,now});await reopened.flush();
  assert.equal(reopened.elements.get('ownPoolBudget').value,'3.57');assert.match(reopened.elements.get('ownPoolStatus').textContent,/committed \$0\.92/);
  assert.equal(reopened.elements.get('ownPoolSave').disabled,false);
  for(const view of [f,reopened])assert.equal(view.panelMessages.some(m=>m.type==='OWN_POOL_ENROLL'||['PREPARE','COMMIT'].includes(m.event)),false);
});
test('working budget ignores a stale read after Save and preserves edits made while waiting for its response',async()=>{
  const now=Date.parse('2026-12-10T09:00:00Z'),before={scope:'app-owned-entry',ledgerId:'test-pool',revision:1,
    budget:{kind:'user-declared',declaredCapCents:500,reservedCents:42,debitedCents:50,availableDeclaredCents:408}};
  const stale=deferred(),saving=deferred();let reads=0,saves=0;
  const f=await harness({settings:true,now,readBudget:()=>++reads===1?before:stale.promise,updateBudget:()=>{saves++;return saving.promise;}});await f.flush();
  await f.setStorage({appOwnedEntryJournal:{revision:2}});f.render();await f.flush();assert.equal(reads,2);
  f.edit('ownPoolBudget','3.00');assert.equal(f.elements.get('ownPoolSave').disabled,false);
  const result=f.click('ownPoolSave');await f.flush();assert.equal(saves,1);
  f.edit('ownPoolBudget','4.00');
  saving.resolve({saved:true,book:{...before,revision:2,budget:{...before.budget,declaredCapCents:300,availableDeclaredCents:208}}});
  await result;stale.resolve(before);await f.flush();
  assert.equal(f.elements.get('ownPoolBudget').value,'4.00');assert.match(f.elements.get('ownPoolStatus').textContent,/pool \$3\.00 · committed \$0\.92 · available \$2\.08/);
  assert.match(f.elements.get('ownPoolSaveStatus').textContent,/current edit is unsaved/);
  assert.equal(f.panelMessages.filter(m=>m.type==='OWN_POOL_UPDATE').length,1);
});
test('working budget rereads the latest storage revision when another page saves during a read',async()=>{
  const now=Date.parse('2026-12-10T09:00:00Z');
  const before={scope:'app-owned-entry',ledgerId:'test-pool',revision:1,
    budget:{kind:'user-declared',declaredCapCents:500,reservedCents:42,debitedCents:50,availableDeclaredCents:408}};
  const latest={...before,revision:3,budget:{...before.budget,declaredCapCents:400,availableDeclaredCents:308}};
  const pending=deferred();let reads=0;
  const f=await harness({settings:true,now,readBudget:()=>[before,pending.promise,latest][reads++]});
  await f.flush();f.edit('ownPoolBudget','2.50');
  await f.setStorage({appOwnedEntryJournal:{revision:2}});f.render();await f.flush();
  await f.setStorage({appOwnedEntryJournal:{revision:3}});pending.resolve(before);await f.flush();
  f.setNow(now+1000);f.render();await f.flush();
  assert.equal(reads,3);assert.equal(f.elements.get('ownPoolBudget').value,'2.50');
  assert.match(f.elements.get('ownPoolStatus').textContent,/pool \$4\.00 · committed \$0\.92 · available \$3\.08/);
  assert.equal(f.panelMessages.some(m=>m.type==='OWN_POOL_UPDATE'),false);
});
test('working budget reports an in-flight submission and recovers a lost save reply by reading the cap once',async()=>{
  let now=Date.parse('2026-12-10T09:00:00Z'),n=0;
  let current={scope:'app-owned-entry',ledgerId:'test-pool',revision:1,budget:{kind:'user-declared',declaredCapCents:500,reservedCents:91,debitedCents:1,availableDeclaredCents:408}};
  const f=await harness({settings:true,now,readBudget:()=>current,updateBudget:({declaredCapCents})=>{
    if(++n===1)return {saved:false,reason:'working_budget_submission_pending'};
    current={...current,revision:2,budget:{...current.budget,declaredCapCents,availableDeclaredCents:declaredCapCents-92}};
    throw Error('synthetic response lost');
  }});await f.flush();f.edit('ownPoolBudget','3.00');await f.click('ownPoolSave');
  assert.match(f.elements.get('ownPoolSaveStatus').textContent,/submission is still in flight/);assert.equal(f.elements.get('ownPoolBudget').value,'3.00');
  assert.equal(f.elements.get('ownPoolSave').disabled,false);await f.click('ownPoolSave');
  assert.equal(f.elements.get('ownPoolSave').disabled,true);assert.match(f.elements.get('ownPoolSaveStatus').textContent,/Failed to verify/);
  f.setNow(now+5000);f.render();await f.flush();assert.equal(f.elements.get('ownPoolSave').disabled,false);
  assert.match(f.elements.get('ownPoolSaveStatus').textContent,/Working budget verified/);
  assert.match(f.elements.get('ownPoolStatus').textContent,/pool \$3\.00 · committed \$0\.92/);
  assert.equal(f.panelMessages.filter(m=>m.type==='OWN_POOL_UPDATE').length,2);
});

test('working budget retains the stored cap and commitments after an invalid save reply and reopening Settings',async()=>{
  const persisted={scope:'app-owned-entry',ledgerId:'test-pool',revision:1,
    budget:{kind:'user-declared',declaredCapCents:500,reservedCents:60,debitedCents:32,availableDeclaredCents:408}};
  const now=Date.parse('2026-12-10T09:00:00Z');
  const options={settings:true,now,readBudget:()=>structuredClone(persisted),updateBudget:({declaredCapCents})=>
    ({saved:true,book:{...persisted,budget:{kind:'user-declared',declaredCapCents}}})};
  const f=await harness(options);await f.flush();f.edit('ownPoolBudget','2.50');await f.click('ownPoolSave');
  assert.match(f.elements.get('ownPoolSaveStatus').textContent,/Failed to verify/);
  assert.match(f.elements.get('ownPoolStatus').textContent,/Last verified: App working pool \$5\.00/);
  f.setNow(now+5000);f.render();await f.flush();
  assert.match(f.elements.get('ownPoolSaveStatus').textContent,/requested change was not confirmed/);
  assert.equal(f.elements.get('ownPoolBudget').value,'2.50');
  assert.equal(f.elements.get('ownPoolSave').disabled,false);
  const reopened=await harness(options);await reopened.flush();
  assert.equal(reopened.elements.get('ownPoolBudget').value,'5.00');
  assert.match(reopened.elements.get('ownPoolStatus').textContent,/committed \$0\.92 · available \$4\.08/);
  assert.equal(reopened.panelMessages.some(m=>['OWN_POOL_ENROLL','OWN_POOL_UPDATE'].includes(m.type)||['PREPARE','COMMIT'].includes(m.event)),false);
});

for(const side of ['YES','NO']){
  const prefix=side.toLowerCase();
  test('Manual Review blocks a new Buy on either side until resolved '+side,async()=>{
    const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot=privateFixture(fixture),review=separateBuyReview(fixture,snapshot,side);
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,privateOrder:{kind:'REVIEW_READY',review}});
    await f.click('checkTicket');
    for(const id of ['yesSelectBUY','noSelectBUY']){
      assert.equal(f.elements.get(id).disabled,true);
      await f.click(id);
    }
    assert.equal(f.elements.get('submitManualOrder').disabled,false);
    assert.equal(f.panelMessages.some(m=>['PAUSE','PREPARE','COMMIT'].includes(m.event)),false);
  });
  for(const change of ['aged before click','expired during read','document','run']){
    test('Manual Review pins original evidence on '+side+' despite '+change,async()=>{
      const fixture=qualifyingCandidate(side),snapshot=privateFixture(fixture);
      if(change.includes('aged')||change.includes('expired'))snapshot.observedAt=new Date(fixture.now-4950).toISOString();
      const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,
        executionBook:ownedBookFixture(fixture,snapshot),workflowStatus:{limits:{minRating:1}}};
      options.executionBook.activeRun.runId='original-run';
      const f=await harness(options);await f.click('checkTicket');await f.flush();
      const gate=deferred();options.readGate=gate;
      assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
      const later=fixture.now+100;
      options.privateSnapshot={...snapshot,observedAt:new Date(later).toISOString()};
      if(change==='document')options.privateSnapshot.binding={...snapshot.binding,documentId:'replacement'};
      if(change==='run')options.executionBook={...options.executionBook,activeRun:{...options.executionBook.activeRun,runId:'different'}};
      if(change==='aged before click')f.setNow(later);
      const selected=f.click(prefix+'SelectBUY');await f.flush();
      f.setNow(later);gate.resolve();await selected;await f.flush();
      assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'||m.event==='COMMIT'),false);
    });
  }
  test('Manual Review pins the clicked price before the first ticket read '+side,async()=>{
    const fixture=qualifyingCandidate(side),snapshot=privateFixture(fixture);
    const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,
      executionBook:ownedBookFixture(fixture,snapshot),workflowStatus:{limits:{minRating:1}}};
    const f=await harness(options);await f.click('checkTicket');await f.flush();
    const gate=deferred();options.readGate=gate;
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
    assert.equal(f.elements.get(prefix+'Recommended').textContent,'34¢');
    const selected=f.click(prefix+'SelectBUY');await f.flush();
    const o=fixture.state.observation,at=new Date(fixture.now+100).toISOString();
    const next=PublicRecords.sanitizeObservation(pairedObservation({...o,observedAt:at,pairs:o.pairs.map(p=>{
      const move=p.side===side?1:-1;
      return {...p,observedAt:at,bid:p.bid+move,ask:p.ask+move};
    })}));
    f.setNow(fixture.now+100);
    await f.setStorage({observation:next,spot:spotObservation(at),collectorCommandId:1,collectorReadyCommandId:1,
      observationBinding:{collectorCommandId:1,eventTabId:f.state.eventTabId,sourceUrl:next.sourceUrl,roundKey:next.roundKey}});
    f.render();await f.flush();gate.resolve();await selected;await f.flush();
    assert.equal(f.panelMessages.some(m=>m.event==='PREPARE'||m.event==='COMMIT'),false);
  });
  test('Manual Review vetoes a changed quote while preparing '+side,async()=>{
    const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot=privateFixture(fixture),prepareGate=deferred();
    const f=await harness({...fixture,panel:true,proposals:true,diagnostics:true,privateSnapshot:snapshot,prepareGate});
    await f.click('checkTicket');assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
    const selected=f.click(prefix+'SelectBUY');await f.flush();
    assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);
    await advancePublicCandidate(f,fixture,new Date(fixture.now+100).toISOString(),{bid:41});
    prepareGate.resolve();await selected;await f.flush();f.render();await f.flush();
    assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'),false);
    assert.match(f.elements.get(prefix+'FillState').textContent,/quoted price changed during Review/);
    assert.deepEqual(f.diagnosticRequests.at(-1).manualUiDiagnostic.lastBuy,{side,stage:'review',reason:'quote_changed'});
  });
  for(const reason of ['review_fields_unverified','proposal_changed','reviewed_edge_not_positive','proposal_expired']){
    test('Manual Review retains safe failure '+side+' '+reason,async()=>{
      const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot=privateFixture(fixture),review=separateBuyReview(fixture,snapshot,side);
      if(reason==='proposal_changed')review.proposalId='PRIVATE_CANARY';
      if(reason==='reviewed_edge_not_positive')review.feesCents=90;
      const order=['review_fields_unverified','proposal_expired'].includes(reason)?{kind:'PAUSED',reason}:{kind:'REVIEW_READY',review};
      const options={...fixture,panel:true,proposals:true,diagnostics:true,privateSnapshot:snapshot,
        privateReplies:{PREPARE:{snapshot,status:{kind:'PAUSED'},order}}};
      const f=await harness(options);
      await f.click('checkTicket');assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
      await f.click(prefix+'SelectBUY');
      assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);
      assert.equal(f.panelMessages.some(m=>m.event==='COMMIT'),false);
      options.readReply={snapshot,status:{kind:'PAUSED'},order:{kind:'PAUSED'}};
      await f.click('checkTicket');f.render();await f.flush();
      const message=f.elements.get(prefix+'FillState').textContent;
      assert.match(message,new RegExp('Last Buy '+side+' stopped during Review verification'));
      assert.doesNotMatch(message,/PRIVATE_CANARY/);
      const report=f.diagnosticRequests.at(-1).manualUiDiagnostic;
      assert.deepEqual(report.lastBuy,{side,stage:'review',reason});
      assert.doesNotMatch(JSON.stringify(report),/PRIVATE_CANARY/);
      for(const bad of [{...report.lastBuy,reason:'PRIVATE_CANARY'},{...report.lastBuy,raw:'PRIVATE_CANARY'}])
        assert.throws(()=>PublicRecords.sanitizeManualUiDiagnostic({...report,lastBuy:bad}));
      f.setNow(fixture.now+30000);f.render();await f.flush();
      assert.equal(f.diagnosticRequests.at(-1).manualUiDiagnostic.lastBuy,undefined);
    });
  }
  test('Manual Review waits for broker receipt without another action '+side,async()=>{
    const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot=privateFixture(fixture),review=separateBuyReview(fixture,snapshot,side);
    review.id='fixture-review';
    const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,diagnostics:true,
      commitOutcome:{kind:'AWAITING_RECEIPT',reason:'awaiting_receipt',scope:'app-owned-entry',observeUntil:fixture.now+1000,review}};
    const f=await harness(options);
    await f.click('checkTicket');assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
    await f.click(prefix+'SelectBUY');
    options.executionBook={...ownedBookFixture(fixture,snapshot),state:'held',reason:'own_submission_unresolved'};
    await f.click('checkTicket');
    assert.match(f.elements.get(prefix+'FillState').textContent,/Waiting for broker receipt/);
    assert.match(f.elements.get('manualOrderStatus').textContent,/Waiting for broker receipt/);
    for(const id of ['yesSelectBUY','noSelectBUY','submitManualOrder']){
      assert.equal(f.elements.get(id).disabled,true);await f.click(id);
    }
    assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
    assert.equal(f.panelMessages.filter(m=>m.event==='PREPARE').length,1);
    assert.equal(f.providerRequests.some(r=>r.url.endsWith('/safety/issue')),false);
    f.setNow(fixture.now+1000);
    await f.click('checkTicket');await f.flush();
    assert.match(f.elements.get('manualOrderStatus').textContent,/UNKNOWN/);
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,true);
    assert.deepEqual(f.providerRequests.filter(r=>r.url.endsWith('/safety/issue')).map(r=>r.body.active),[true]);
  });
  test('Manual Review blocks an unverified native summary after a passive read '+side,async()=>{
    const fixture=candidateFixture(side),snapshot=privateFixture(fixture);
    snapshot.ticket={verified:false,stage:'REVIEW',reason:'review_mapping_unavailable'};
    const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot});
    await f.click('checkTicket');
    assert.equal(f.elements.get(prefix+'SelectBUY').disabled,true);
    assert.match(f.elements.get(prefix+'FillState').textContent,/Review is still open/);
    await f.click(prefix+'SelectBUY');
    assert.equal(f.panelMessages.some(m=>['PAUSE','PREPARE','COMMIT'].includes(m.event)),false);
  });
  for(const outcome of ['PENDING','FILLED','missing deadline','Stop']){
    test('Manual Review receipt watch '+side+' '+outcome,async()=>{
      const fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot=privateFixture(fixture),review=separateBuyReview(fixture,snapshot,side);
      review.id='fixture-review';
      const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,
        commitOutcome:{kind:'AWAITING_RECEIPT',reason:'awaiting_receipt',scope:'app-owned-entry',observeUntil:fixture.now+1000,review}};
      if(outcome==='missing deadline')delete options.commitOutcome.observeUntil;
      const f=await harness(options);
      await f.click('checkTicket');assert.equal(f.elements.get(prefix+'SelectBUY').disabled,false);
      await f.click(prefix+'SelectBUY');await f.flush();
      const reports=()=>f.providerRequests.filter(r=>r.url.endsWith('/safety/issue')).map(r=>r.body.active);
      if(outcome==='missing deadline'){
        assert.match(f.elements.get('manualOrderStatus').textContent,/UNKNOWN/);
        assert.deepEqual(reports(),[true]);
      }else{
        assert.match(f.elements.get('manualOrderStatus').textContent,/Waiting for broker receipt/);
        assert.deepEqual(reports(),[]);
        if(outcome==='Stop'){
          await f.click('workflowStop');
          assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_STOP'),true);
          assert.equal(f.elements.get(prefix+'SelectBUY').disabled,true);
        }else{
          options.readReply={snapshot,status:{kind:'PAUSED'},order:{kind:outcome,review}};
          await f.click('checkTicket');await f.flush();
          assert.match(f.elements.get('manualOrderStatus').textContent,new RegExp(outcome));
          assert.deepEqual(reports(),[false]);
        }
      }
      assert.equal(f.panelMessages.filter(m=>m.event==='COMMIT').length,1);
    });
  }
}
function separateBuyReview(fixture, snapshot, side='YES') {
  const o=PublicRecords.sanitizeObservation(fixture.state.observation);
  const proposal=require('../extension/proposals.js').build({forecast:fixture.providerStatus.lastForecast,
    observation:o, spot:PublicRecords.sanitizeSpot(fixture.state.spot), running:true, jevRunning:true, privateContext:snapshot, tabId:1,
    collectorCommandId:1, threshold:7, orderSizing:fixture.state.orderSizing, entry:{state:'none',hold:false,roundKey:o.roundKey},
    runningCostEstimate:fixture.providerStatus.runningCostEstimate, settlementFeeCents:fixture.providerStatus.settings?.decisionCosts?.settlementFeeCents},fixture.now).sides[side].find(p=>p.action==='BUY');
  assert.ok(proposal.limits,JSON.stringify({reasons:proposal.reasons,limits:proposal.limits,quote:proposal.askCents}));
  return {id:'separate-synthetic-review',verified:true,proposalId:proposal.id,fingerprint:'original-native-fingerprint',
    action:'BUY',side,quantity:proposal.quantity,limitCents:proposal.limits.recommendedCents,feesCents:2,timeInForce:'Good till date',
    expiration:'Synthetic cutoff',preparedAt:new Date(fixture.now).toISOString(),binding:{...snapshot.binding,side}};
}
for (const fault of ['valid YES','valid NO','no proposal ID','different proposal','stale snapshot','wrong binding','changed limit',
  'changed fee','cost consumed by fees','changed quantity','changed side','changed forecast limits','different run','stopped','unknown submit','review expires','read unavailable']) {
  test('DEC10 secondary Manual Buy reacquires the current review: '+fault, async()=>{
    const side=fault==='valid NO'?'NO':'YES',fixture=withManualMinimum(candidateFixture(side),side==='YES'?6:8),snapshot=privateFixture(fixture);
    snapshot.binding.side=side;
    const review=separateBuyReview(fixture,snapshot,side), options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,privateOrder:{kind:'REVIEW_READY',review}};
    // Make the native review's lifetime the tightest bound on this synthetic opportunity.
    review.preparedAt=new Date(fixture.now-4500).toISOString();
    if(fault==='no proposal ID')delete review.proposalId;
    if(fault==='different proposal')review.proposalId='another forecast';
    if(fault==='cost consumed by fees')review.feesCents=50;
    const f=await harness(options);await f.click('checkTicket');
    const next=structuredClone(review), fresh=structuredClone(snapshot);
    if(fault==='stale snapshot')fresh.observedAt=new Date(fixture.now-5000).toISOString();
    if(fault==='wrong binding')fresh.binding.documentId='replacement-document';
    if(fault==='changed limit')next.limitCents++;
    if(fault==='changed fee')next.feesCents++;
    if(fault==='changed quantity')next.quantity++;
    if(fault==='changed side')next.side=side==='YES'?'NO':'YES';
    if(fault==='changed forecast limits'){
      const softer={...fixture.providerStatus.lastForecast,probabilityYes:.52};
      f.updateProvider({lastForecast:softer});f.render();await f.flush();
      f.updateWorkflow({limits:{minRating:10}});
    }
    if(fault==='different run')f.updateWorkflow({cycleLimit:5,remainingCycles:5,deadline:new Date(fixture.now+300000).toISOString()});
    if(fault==='stopped')f.updateWorkflow({state:'stopped',reason:'user_stopped'});
    if(fault==='review expires')f.setNow(fixture.now+500);
    options.readReply={snapshot:fault==='read unavailable'?null:fresh,status:{kind:'OFF'},order:{kind:fault==='unknown submit'?'UNKNOWN':'REVIEW_READY',review:next}};
    const before=f.panelMessages.length;
    await f.click('submitManualOrder'); const sent=f.panelMessages.slice(before);
    const commits=sent.filter(m=>m.event==='COMMIT');
    assert.equal(commits.length,fault.startsWith('valid')?1:0,fault);
    assert.equal(sent.some(m=>m.event==='PREPARE'),false);
    if(commits.length){
      assert.equal(sent.some(m=>m.event==='READ'),true);
      assert.equal(sent.some(m=>m.type==='WORKFLOW_STATUS'),true);
      assert.equal(commits[0].reviewId,review.id);
      assert.equal(commits[0].expiresAt,fixture.now+500);
      // A late READ may still show the old review. It cannot replay a submitted review.
      await f.click('checkTicket');await f.click('submitManualOrder');
      assert.equal(f.panelMessages.slice(before).filter(m=>m.event==='COMMIT').length,1);
    }
  });
}

test('DEC10 secondary Manual Buy keeps an uncertain dispatch blocked through fresh-looking later reads',async()=>{
  const fixture=withManualMinimum(candidateFixture('YES'),6),snapshot=privateFixture(fixture),review=separateBuyReview(fixture,snapshot);
  const options={...fixture,panel:true,proposals:true,privateSnapshot:snapshot,privateOrder:{kind:'REVIEW_READY',review},
    commitOutcome:{kind:'UNKNOWN',reason:'request_outcome_unconfirmed'}};
  const f=await harness(options);await f.click('checkTicket');await f.click('submitManualOrder');
  const sent=()=>f.panelMessages.filter(m=>m.event==='COMMIT');
  assert.equal(sent().length,1);
  assert.match(f.elements.get('manualOrderStatus').textContent,/UNKNOWN/);
  for(const id of [review.id,'later-review-in-same-contract']){
    options.readReply={snapshot,status:{kind:'OFF'},order:{kind:'REVIEW_READY',review:{...review,id}}};
    await f.click('checkTicket');assert.equal(f.elements.get('submitManualOrder').disabled,true);
    await f.click('submitManualOrder');assert.equal(sent().length,1);
  }
});

test('History displays redacted check results and separates read time from unknown row freshness',async()=>{
  for(const panel of [true,false]){
    const now=Date.parse('2026-12-03T04:00:00Z');
    const f=await harness({now,panel,historyStatus:{checkedAt:now,readAt:now-1000,reason:'fill_matched',id:'PRIVATE_CANARY'}});
    const line=f.elements.get('predictHistoryStatus').textContent;
    assert.match(line,/matching fill.*ownership remains unconfirmed.*Last read .*Row update unknown/);
    assert.doesNotMatch(line,/PRIVATE_CANARY/);
  }
});

test('Executions keeps current native orders separate from prior exposure and unverified reads',async()=>{
  for(const panel of [true,false]){
    for(const [status,filled,remaining,expected] of [['PENDING',0,3,/No open position.*3 pending/],
      ['PARTIALLY_FILLED',1,2,/Open 1 YES.*2 pending/],['FILLED',3,0,/Open 3 YES/],
      ['CANCELED',0,0,/No open position.*No fill/],['EXPIRED',0,0,/No open position.*No fill/],['CLOSE',3,0,/Closed/]]){
      const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture),closed=status==='CLOSE';
      if(filled&&!closed)snapshot.position={state:'held',side:'YES',quantity:filled};
      snapshot.orders.pendingEntryQuantity=remaining;
      snapshot.orders.filledCloseQuantity=closed?3:0;
      snapshot.orders.items=[{roundKey:snapshot.binding.roundKey,status:closed?'FILLED':status,action:closed?'CLOSE':'BUY',side:'YES',
        quantity:3,filledQuantity:filled,remainingQuantity:remaining}];
      const f=await harness({...fixture,panel,proposals:true,privateSnapshot:snapshot,orderList:true});
      await f.click('checkTicket');
      assert.match(f.elements.get('previousRoundOrders').textContent,expected);
      assert.equal(f.elements.get('openOrderList').children.length,1);
      await f.setStorage({collectorCommandId:2,collectorReadyCommandId:2});
      assert.equal(f.elements.get('openOrderList').children.length,0);
      assert.match(f.elements.get('previousRoundOrders').textContent,/Awaiting/);
    }
  }
});

test('verified cycle net uses actual fees independently of capped projection',async()=>{
  for(const panel of [true,false]){
    const now=Date.parse('2026-12-16T08:01:00Z'),executionBook=tradeHistoryBook(now,80,20);
    executionBook.realizedCycles=[{start:'2026-12-16T07:30:00Z',netCents:124}];
    const f=await harness({panel,now,executionBook});
    assert.match(f.elements.get('appHistoryNet').textContent,/^Latest verified app cycle net after fees .*[$]1\.24\.$/);
    assert.equal(f.elements.get('appReceiptStatus').textContent,'2 app orders await receipt verification.');
    assert.equal(f.elements.get('evSample').textContent,'80 wins · 20 losses');
    assert.equal(f.elements.get('rollingRate').textContent,'Estimated win rate 80%');
    assert.equal(f.elements.get('evCap').textContent,'Historical EV cap 50%');
  }
});

test('market cutoff clears the retained position and order list before the next event arrives',async()=>{
  const fixture=candidateFixture('YES'),snapshot=privateFixture(fixture);
  snapshot.position={state:'held',side:'YES',quantity:1};
  snapshot.orders.items=[{roundKey:snapshot.binding.roundKey,status:'FILLED',quantity:1,side:'YES',action:'BUY'}];
  const f=await harness({...fixture,panel:true,proposals:true,privateSnapshot:snapshot,orderList:true});
  await f.click('checkTicket');
  assert.equal(f.elements.get('positionChoices').hidden,false);
  assert.equal(f.elements.get('openOrderList').children.length,1);
  f.setNow(Date.parse(fixture.state.observation.window.end));f.render();await f.flush();
  assert.equal(f.elements.get('positionChoices').hidden,true);
  assert.equal(f.elements.get('openOrderList').children.length,0);
});

for(const mode of ['manual','auto']){
  test(mode+' one click shows waiting beyond the usual panel timeout and accepts only the original start',async()=>{
    const gate=deferred(),now=Date.parse('2026-11-14T23:34:00Z');
    const f=await harness({panel:true,now,workflowStartGate:gate,state:{enabled:false,
      workflowPreferences:{mode,cycleLimit:3,countdownCycles:3}}});
    const starts=()=>f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
    if(mode==='auto'){
      await f.click('workflowStart');
      assert.equal(starts().length,0);
    }
    const start=f.click('workflowStart');await f.flush();
    f.setNow(now+31000);f.render();await f.flush();
    assert.match(f.elements.get('workflowStatus').textContent,/starting.*waiting for fresh BTC/);
    assert.equal(f.elements.get('workflowStart').disabled,true);
    assert.equal(f.elements.get('workflowStop').disabled,false);
    await f.click('workflowStart');await f.click('toggleJev');
    assert.deepEqual(starts().map(m=>[m.mode,m.cycleLimit]),[[mode,3]]);
    gate.resolve();await start;await f.flush();
    assert.match(f.elements.get('workflowStatus').textContent,/running/);
    assert.equal(f.panelMessages.some(m=>['OBSERVER_START','AUTO_ARM','COMMIT'].includes(m.type)),false);
  });
}

for(const panel of [false,true])for(const mode of ['manual','auto']){
  const surface=panel?'side panel':'popup';
  const prefs={mode,cycleLimit:5,countdownCycles:5,limits:{minRating:7},autoMinRating:10};
  const press=async f=>{
    await f.click('workflowStart');
    if(mode==='auto')await f.click('workflowStart');
  };
  test('START LOCK '+surface+' '+mode+' missing Start reply preserves a confirmed Stop recovery path',async()=>{
    const gate=deferred(),options={panel,state:{enabled:true,workflowPreferences:prefs},workflowStartGate:gate};
    const f=await harness(options);
    const start=()=>f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
    const pending=press(f);await f.flush();await f.flush();
    try{
      assert.equal(start().length,1);
      assert.equal(f.elements.get('workflowStart').disabled,true);
      assert.equal(f.fireTimeout(180000),true,'the UI must stop waiting indefinitely for a missing workflow reply');
      await pending;await f.flush();
      assert.match(f.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/i);
      assert.equal(f.elements.get('workflowStart').disabled,true,'an unknown Start cannot authorize another');
      const before=f.panelMessages.filter(m=>m.type==='WORKFLOW_STATUS').length;
      f.render();await f.flush();
      assert.ok(f.panelMessages.filter(m=>m.type==='WORKFLOW_STATUS').length>before,'passive status readback resumes');
      await press(f);
      assert.equal(start().length,1);
      options.failedWorkflowStop=true;
      await f.click('workflowStop');await f.flush();assert.equal(f.elements.get('workflowStart').disabled,true);
      options.failedWorkflowStop=false;
      await f.click('workflowStop');
      assert.equal(f.elements.get('workflowStart').disabled,false,'confirmed Stop clears the local hold');
      options.workflowStartGate=null;
      await press(f);
      assert.equal(start().length,2,'only a fresh explicit action after Stop starts again');
      gate.resolve();await f.flush();
      assert.equal(start().length,2);
      assert.match(f.elements.get('workflowStatus').textContent,/running/);
    }finally{gate.resolve();await pending;}
  });
  test('START LOCK '+surface+' '+mode+' verified unchanged threshold does not suppress countdown refresh',async()=>{
    const gate=deferred(),options={panel,state:{enabled:true,workflowPreferences:prefs,strengthThreshold:mode==='auto'?10:7},
      workflowBindingSaveGate:gate};
    const f=await harness(options),start=()=>f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
    const pending=press(f);await f.flush();await f.flush();
    try{
      assert.equal(start().length,1);
      f.updateWorkflow({state:'completed',mode,reason:'countdown_complete',cycleLimit:5,remainingCycles:0,
        stopPending:false,recoveryPending:false});
      f.updateProvider({running:false,state:'configured_stopped'});
      f.render();await f.flush();await f.flush();
      assert.match(f.elements.get('workflowStatus').textContent,/Countdown complete/);
      assert.equal(f.elements.get('workflowStart').disabled,false);
      await press(f);
      assert.deepEqual(structuredClone(start()[0]),structuredClone(start()[1]));
    }finally{gate.resolve();await pending;}
  });
}

for(const mode of ['manual','auto']){
  const state={enabled:true,workflowPreferences:{mode,cycleLimit:5,countdownCycles:5}};
  const press=async f=>{
    await f.click('workflowStart');
    if(mode==='auto')await f.click('workflowStart');
  };
  const countStarts=f=>f.panelMessages.filter(m=>m.type==='WORKFLOW_START').length;
  test('START RECEIPT '+mode+' blocks a fresh view after the first reply is lost',async()=>{
    const sharedStart={value:null,listeners:[]};
    const original=await harness({state,sharedStart,failedWorkflowStart:true});
    await press(original);
    assert.equal(countStarts(original),1);
    assert.match(original.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/i);
    const reopened=await harness({state,sharedStart,panel:true,failedWorkflowStop:true,
      workflowStatus:{state:'stopped',reason:'not_started'}});
    await press(reopened);
    assert.equal(countStarts(reopened),0,'another panel must not dispatch without a verified Stop');
    const reload=await harness({state,sharedStart,workflowStatus:{state:'stopped',reason:'not_started'}});
    await press(reload);
    assert.equal(countStarts(reload),0,'a reopened popup must not dispatch either');
    await reopened.click('workflowStop');await reopened.flush();
    assert.equal(reopened.elements.get('workflowStart').disabled,true);
    await reload.click('workflowStop');await reload.flush();await reopened.flush();
    assert.equal(reopened.elements.get('workflowStart').disabled,false);
    assert.equal(countStarts(reopened),0,'confirmed Stop alone does not dispatch');
    await press(reopened);
    assert.equal(countStarts(reopened),1,'only a new explicit Start dispatches after Stop');
  });
  test('START RECEIPT '+mode+' serializes simultaneous views and ignores a late pre-Stop reply',async()=>{
    const sharedStart={value:null,listeners:[]},oldReply=deferred(),newReply=deferred();
    const original=await harness({state,sharedStart,workflowStartGate:oldReply});
    const panelOptions={state,sharedStart,panel:true};
    const panel=await harness(panelOptions);
    let followup=null;
    const first=press(original);
    try{
      await original.flush();
      await press(panel);
      assert.equal(countStarts(original),1);
      assert.equal(countStarts(panel),0,'a pending request also excludes another view');
      await panel.click('workflowStop');await panel.flush();
      panelOptions.workflowStartGate=newReply;
      followup=press(panel);await panel.flush();
      assert.equal(countStarts(panel),1);
      oldReply.resolve();await first;
      assert.doesNotMatch(original.elements.get('workflowStatus').textContent,/running/i,
        'a late reply cannot apply a Start that another view stopped');
      const fresh=await harness({state,sharedStart,workflowStatus:{state:'stopped',reason:'not_started'}});
      await press(fresh);
      assert.equal(countStarts(fresh),0,'the old reply cannot clear a newer reservation');
    }finally{
      oldReply.resolve();newReply.resolve();await first;await followup;
    }
  });
  test('START RECEIPT '+mode+' permits only one dispatch before cross-view notifications arrive',async()=>{
    const sharedStart={value:null,listeners:[],suppressNotifications:true},gate=deferred();
    const popup=await harness({state,sharedStart,workflowStartGate:gate});
    const panel=await harness({state,sharedStart,panel:true,workflowStartGate:gate});
    const attempts=Promise.all([press(popup),press(panel)]);
    try{
      await popup.flush();await panel.flush();
      assert.equal(countStarts(popup)+countStarts(panel),1);
    }finally{gate.resolve();await attempts;}
  });
  test('START RECEIPT '+mode+' treats a contradictory refusal as unknown',async()=>{
    const refusal={status:'observations_not_ready',reason:'collector_changed'};
    for(const extra of [{state:'running',stopPending:true}, {automatic:{state:'armed'}},
      {setupStatus:{state:'stopped',mode:mode==='auto'?'manual':'auto',cycleLimit:5}}]){
      const f=await harness({state,workflowStartPreflight:{...refusal,...extra}});
      await press(f);
      assert.match(f.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/i);
      await press(f);
      assert.equal(countStarts(f),1,'a contradictory refusal cannot release the outstanding Start');
    }
    const verified=await harness({state,workflowStartPreflight:refusal});
    await press(verified);await press(verified);
    assert.equal(countStarts(verified),2,'a truthful refusal permits a fresh explicit Start without a Stop');
  });
}

test('START RECEIPT Stop still dispatches when the browser Start lock is unavailable',async()=>{
  const f=await harness({noWorkflowLocks:true});
  await f.click('workflowStart');
  assert.equal(f.panelMessages.some(message=>message.type==='WORKFLOW_START'),false);
  await f.click('workflowStop');
  assert.equal(f.panelMessages.filter(message=>message.type==='WORKFLOW_STOP').length,1);
  assert.match(f.elements.get('workflowControlResult').textContent,/Run stopped/);
});

for(const mode of ['manual','auto']){
  const state={enabled:true,workflowPreferences:{mode,cycleLimit:5,countdownCycles:5}};
  const press=async f=>{
    await f.click('workflowStart');
    if(mode==='auto')await f.click('workflowStart');
  };
  const starts=f=>f.panelMessages.filter(m=>m.type==='WORKFLOW_START');
  for(const reason of ['run_already_active','working_budget_save_pending','invalid_workflow_limits','observations_not_ready']){
    test('START RECEIPT CHECK '+mode+' rejects an incomplete '+reason+' refusal',async()=>{
      const {defaults}=require('../extension/workflow-session.js');
      const result=reason==='observations_not_ready'?{status:reason}:{reason};
      const contradiction={...result,state:'running',mode,cycleLimit:5,remainingCycles:5,stopPending:true,
        recoveryPending:false,limits:defaults,automatic:{state:'disarmed',recoveryPending:false}};
      for(const preflight of [result,contradiction]){
        const f=await harness({state,workflowStartPreflight:preflight});
        await press(f);await press(f);
        assert.equal(starts(f).length,1,'an unverified refusal must leave the first Start reserved');
        assert.match(f.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/);
      }
    });
  }
  test('START RECEIPT CHECK '+mode+' accepts verified refusals without holding the next click',async()=>{
    const {defaults}=require('../extension/workflow-session.js');
    for(const reason of ['run_already_active','working_budget_save_pending','invalid_workflow_limits']){
      const preflight={state:'stopped',mode,cycleLimit:3,remainingCycles:3,stopPending:false,recoveryPending:false,
        limits:{...defaults,roundLimit:3},automatic:{state:'disarmed',recoveryPending:false},reason};
      const f=await harness({state,workflowStartPreflight:preflight});
      await press(f);await press(f);
      assert.equal(starts(f).length,2,'a complete refusal permits another explicit Start');
      assert.equal(f.panelMessages.some(m=>m.type==='WORKFLOW_STOP'),false);
    }
  });
  test('START RECEIPT CHECK '+mode+' verified peer Stop unlocks the originating view before its reply',async()=>{
    const sharedStart={value:null,listeners:[]},oldReply=deferred(),newReply=deferred();
    const originOptions={state,sharedStart,workflowStartGate:oldReply};
    const peerOptions={state,sharedStart,panel:true,failedWorkflowStop:true};
    const origin=await harness(originOptions),peer=await harness(peerOptions);
    const first=press(origin);let next;
    try{
      await origin.flush();assert.equal(starts(origin).length,1);
      origin.updateWorkflow({state:'stopped',reason:'not_started'});origin.render();await origin.flush();
      assert.equal(origin.elements.get('workflowStart').disabled,true,'generic stopped status cannot release the first click');
      await peer.click('workflowStop');await origin.flush();
      assert.equal(origin.elements.get('workflowStart').disabled,true,'an unconfirmed peer Stop cannot release the first click');
      peerOptions.failedWorkflowStop=false;
      await peer.click('workflowStop');await origin.flush();
      assert.equal(origin.elements.get('workflowStart').disabled,false,'verified peer Stop releases the first click before its reply or watchdog');
      assert.equal(starts(origin).length,1,'peer Stop never resubmits Start');
      originOptions.workflowStartGate=newReply;
      next=press(origin);await origin.flush();
      assert.equal(starts(origin).length,2);
      oldReply.resolve();await first;
      assert.equal(origin.elements.get('workflowStart').disabled,true,'a late earlier reply cannot clear the new attempt');
      assert.match(origin.elements.get('workflowStatus').textContent,/starting/i);
      newReply.resolve();await next;
      assert.match(origin.elements.get('workflowStatus').textContent,/running/i);
    }finally{oldReply.resolve();newReply.resolve();await first;await next;}
  });
}

for(const mode of ['manual','auto']){
  const state={enabled:true,workflowPreferences:{mode,cycleLimit:5,countdownCycles:5}};
  const press=async f=>{
    await f.click('workflowStart');
    if(mode==='auto')await f.click('workflowStart');
  };
  const refusal={status:'observations_not_ready',reason:'collector_changed'};
  const starts=f=>f.panelMessages.filter(message=>message.type==='WORKFLOW_START').length;

  for(const [field,extra] of [['setupPending',{setupPending:'true'}],
    ['automatic.recoveryPending',{automatic:{state:'disarmed',recoveryPending:'true'}}]]){
    test('START RECEIPT TYPE '+mode+' retains the receipt for malformed '+field,async()=>{
      const f=await harness({state,workflowStartPreflight:{...refusal,...extra}});
      await press(f);await press(f);
      assert.equal(starts(f),1,'a malformed refusal must not permit a second dispatch');
      assert.match(f.elements.get('workflowControlResult').textContent,/Start outcome unconfirmed/);
    });
  }

  test('START RECEIPT SHAPE '+mode+' requires typed refusal fields and a valid optional automatic state',async()=>{
    const malformed=[...[null,[],{},{state:'not-a-worker-state'}].map(automatic=>({automatic})),
      {setupPending:null},{stopPending:'false'},{recoveryPending:0},{autoStartPending:'false'},{setupBlocked:'true'}];
    for(const extra of malformed){
      const f=await harness({state,workflowStartPreflight:{...refusal,...extra}});
      await press(f);await press(f);
      assert.equal(starts(f),1);
    }
    const automatic={state:'disarmed',recoveryPending:false},f=await harness({state,
      workflowStartPreflight:{...refusal,stopPending:false,recoveryPending:false,autoStartPending:false,setupPending:false,automatic}});
    await press(f);await press(f);
    assert.equal(starts(f),2,'typed false flags and a genuine disarmed state allow a new explicit click');
  });

  test('START RECEIPT SHAPE '+mode+' requires a typed setup flag on a reason-only refusal',async()=>{
    const {defaults}=require('../extension/workflow-session.js');
    const workflowStartPreflight={state:'stopped',mode,cycleLimit:5,remainingCycles:5,stopPending:false,recoveryPending:false,
      limits:defaults,automatic:{state:'disarmed',recoveryPending:false},reason:'working_budget_save_pending',setupPending:'false'};
    const verifiedPreflight={...workflowStartPreflight,setupPending:false};
    for(const preflight of [workflowStartPreflight,{...verifiedPreflight,setupBlocked:'true'}]){
      const f=await harness({state,workflowStartPreflight:preflight});
      await press(f);await press(f);
      assert.equal(starts(f),1);
    }
    const verified=await harness({state,workflowStartPreflight:verifiedPreflight});
    await press(verified);await press(verified);
    assert.equal(starts(verified),2);
  });
}
