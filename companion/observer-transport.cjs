'use strict';
const {randomUUID} = require('node:crypto');
const {WebSocketServer, WebSocket} = require('ws');
const acknowledgementMs=5000;
const acknowledgementBytes=1536;
const chartEventBytes=8192;
const {sanitizePauseRoute,sanitizeEntryDiagnostics,sanitizePromotionRefusal,sanitizeTransitionReason,sanitizeRolloverMarkers,observationFreshnessMs}=require('../extension/public-records.js');

function workflowDiagnostic(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const stages=['observations','native_pause','provider_read','provider_configure','provider_start','session_validation','stop_confirmation','source_wait','forecast_wait','automatic_arm'];
  const codes=['unavailable','timeout','http_error','malformed_reply','native_pause_unconfirmed','invalid_pause_ack','order_pause_unconfirmed',
    'owned_event_tab_unavailable','owned_event_tab_changed','observer_tab_changed','request_timeout','ticket_timeout_stop_unconfirmed',
    'provider_not_running','provider_not_connected','provider_safety_paused','countdown_unverified','session_changed','clock_changed','source_unavailable','forecast_unavailable','stop_unconfirmed'];
  const provider=['not_requested','pending','off','not_off','unavailable','timeout','http_error','malformed_reply'];
  const native=['not_requested','pending','acknowledged','unavailable','timeout','native_pause_unconfirmed','invalid_pause_ack','order_pause_unconfirmed',
    'owned_event_tab_unavailable','owned_event_tab_changed','observer_tab_changed','request_timeout','ticket_timeout_stop_unconfirmed'];
  const elapsed=n=>n===null||Number.isSafeInteger(n)&&n>=0&&n<=60000;
  if(!['start','stop'].includes(value.operation)||!Number.isSafeInteger(value.sequence)||value.sequence<1||!stages.includes(value.stage)
    ||value.code!==null&&!codes.includes(value.code)||!elapsed(value.elapsedMs)||!elapsed(value.pauseElapsedMs)
    ||!provider.includes(value.providerStop)||!native.includes(value.nativePause)||!['valid','reversed','unknown'].includes(value.clock))return null;
  const diagnostic=Object.fromEntries(['operation','sequence','stage','code','elapsedMs','providerStop','nativePause','pauseElapsedMs','clock'].map(key=>[key,value[key]]));
  const route=sanitizePauseRoute(value.pauseRoute);
  if(route)diagnostic.pauseRoute=route;
  const transition=sanitizeTransitionReason(value.transitionReason);
  if(transition)diagnostic.transitionReason=transition;
  const refusal=sanitizePromotionRefusal(value.entryRefusal);
  if(value.operation==='stop'&&refusal)diagnostic.entryRefusal=refusal;
  return diagnostic;
}
function workflowHealth(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const count=key=>Number.isInteger(value[key])&&value[key]>=0&&value[key]<=20?value[key]:null;
  const flag=key=>typeof value[key]==='boolean'?value[key]:null;
  const reasons=['not_started','source_recovery_wait','workflow_status_unavailable','stop_unconfirmed','countdown_complete',
    'jev_or_safety_paused','current_market_unverified','observation_session_changed',
    'observer_tab_changed','observer_disconnected','settings_or_session_changed',
    'pending_next_cycle','user_stopped','clock_changed','session_changed','spending_limit_reached','source_or_safety_paused',
    'automatic_paused','jev_paused','jev_not_connected','countdown_unverified','startup_waiting_for_sources','startup_waiting_for_forecast',
    'startup_data_unavailable','startup_forecast_unavailable','workflow_start_failed','automatic_not_ready','execution_uncertain','blocked'];
  if(value.mode==='auto')reasons.push('loss_limit_reached');
  if(value.mode==='manual'&&value.state==='stopped'&&value.stopPending===false&&value.recoveryPending===false&&value.deadline===null)
    reasons.push('declared_pool_required','own_ledger_unavailable','own_fees_unknown','own_contract_conflict',
      'own_opposite_positions','declared_cap_exceeded','run_cap_exceeded');
  const deadline=typeof value.deadline==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.deadline)
    &&Number.isFinite(Date.parse(value.deadline))?value.deadline:null;
  const diagnostic=workflowDiagnostic(value.diagnostic),entry=sanitizeEntryDiagnostics(value.entry),rollover=sanitizeRolloverMarkers(value.rollover);
  return {state:['starting','running','paused','stopped','completed'].includes(value.state)?value.state:null,
    mode:['manual','auto'].includes(value.mode)?value.mode:null,reason:value.reason===null?null:reasons.includes(value.reason)?value.reason:'blocked',
    recoveryPending:flag('recoveryPending'),stopPending:flag('stopPending'),cycleLimit:count('cycleLimit'),remainingCycles:count('remainingCycles'),deadline,
    ...(diagnostic?{diagnostic}:{}),...(entry?{entry}:{}),...(rollover?{rollover}:{})};
}
function captureDiagnostics(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null;
  const results=['missing','pending','wrong_tab','discarded','frozen','document_changed','captured','incomplete',
    'coalesced','inactive','context_invalidated','unavailable','timeout'];
  const sources=['fresh','stale','missing','unknown'],pairs=['paired','incomplete','stale','skewed','unavailable'];
  const bounded=(key,max)=>Number.isInteger(value[key])&&value[key]>=0&&value[key]<=max?value[key]:null;
  return {...Object.fromEntries(Object.entries({eventResult:results,spotResult:results,eventSource:sources,spotSource:sources,pairStatus:pairs})
    .map(([key,allowed])=>[key,allowed.includes(value[key])?value[key]:key.endsWith('Source')?'unknown':'unavailable'])),
    ...Object.fromEntries(['networkMs','refreshMs','eventCaptureMs','spotCaptureMs'].map(key=>[key,bounded(key,60000)])),
    ...Object.fromEntries(['eventAttempts','spotAttempts'].map(key=>[key,bounded(key,3)])),
    ...Object.fromEntries(['retryRole','rereadRole'].map(key=>[key,['none','event','spot'].includes(value[key])?value[key]:null])),
    automaticState:['disarmed','armed','submitting','paused','completed'].includes(value.automaticState)?value.automaticState:null,
    workflow:workflowHealth(value.workflow)};
}

function attachObserver(server, {origin, providerRunning, getSafety=()=>null, onChartEvent=null, now=Date.now, intervalMs=1000}) {
  const sockets = new WebSocketServer({noServer:true, maxPayload:chartEventBytes, perMessageDeflate:false});
  const canReceiveChart=typeof onChartEvent==='function';
  let client=null, generation=null, instanceId=null, cycleId=0, pending=null, timer=null, lastReceipt=null;
  let samplingMs=intervalMs,ackTimer=null,samplingResumedAt=null;
  let lastDisconnectReason=null,lastDisconnectedAt=null,disconnectSequence=0,hardDisconnectSequence=0;
  const issued=new Map(),closeReasons=new WeakMap();
  function recordDisconnect(connection,reason){
    if(['invalid_message','server_closed'].includes(closeReasons.get(connection)))return;
    closeReasons.set(connection,reason);
    if(connection===client){
      lastDisconnectReason=reason;lastDisconnectedAt=new Date(now()).toISOString();disconnectSequence++;
      if(['invalid_message','server_closed'].includes(reason))hardDisconnectSequence++;
    }
  }
  function disconnect(connection,reason){
    recordDisconnect(connection,reason);
    connection.terminate();
  }
  function sendCycle() {
    if (!client || client.readyState!==WebSocket.OPEN) return;
    if (pending) {
      if (now()-pending.at>=acknowledgementMs) disconnect(client,'capture_ack_timeout');
      return;
    }
    const id=++cycleId;
    const safety=getSafety(),jevRunning=providerRunning();
    pending={id,at:now()};
    issued.set(cycleId,pending.at);
    for(const [id,at]of issued)if(issued.size>64||pending.at-at>=30000)issued.delete(id);
    client.send(JSON.stringify({type:'collect',generation,cycleId,at:new Date(pending.at).toISOString(),jevRunning,safety,
      ...(canReceiveChart&&instanceId?{chartEvent:true}:{})}));
  }
  function setSampling(period){
    clearInterval(timer);clearInterval(ackTimer);
    samplingMs=period;
    timer=period===null?null:setInterval(sendCycle,period);
    timer?.unref?.();
    // A deliberate wait between observations cannot extend delivery's ACK window.
    ackTimer=period===null||period>intervalMs?setInterval(()=>{
      if(client?.readyState===WebSocket.OPEN&&pending&&now()-pending.at>=acknowledgementMs)
        disconnect(client,'capture_ack_timeout');
    },intervalMs):null;
    ackTimer?.unref?.();
  }
  server.on('upgrade', (request, socket, head) => {
    const header=request.headers['sec-websocket-protocol'];
    const protocols=typeof header==='string'?header.split(',').map(value=>value.trim()):[];
    const tagged=protocols.length===2&&protocols[0]==='pmai-observer-v1'
      &&/^instance-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(protocols[1]);
    if (request.url!=='/observer' || request.headers.origin!==origin
      || request.headers.host!==`127.0.0.1:${server.address()?.port}`
      || !['127.0.0.1','::ffff:127.0.0.1','::1'].includes(request.socket.remoteAddress)
      ||header!==undefined&&!tagged) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    sockets.handleUpgrade(request,socket,head,connection=>sockets.emit('connection',connection,tagged?protocols[1].slice(9):null));
  });
  sockets.on('connection', (connection,workerInstanceId=null) => {
    if(client)disconnect(client,'superseded');
    // Keep an intervening worker change visible even between two safety polls.
    if(instanceId!==null&&workerInstanceId!==instanceId)hardDisconnectSequence++;
    client=connection;instanceId=workerInstanceId;generation=randomUUID(); cycleId=0; pending=null;lastReceipt=null;issued.clear();
    samplingResumedAt=null;
    setSampling(intervalMs);
    connection.on('message', bytes => {
      if (connection!==client||connection.readyState!==WebSocket.OPEN) return;
      const receivedAt=now();
      if(pending&&receivedAt-pending.at>=acknowledgementMs)return disconnect(connection,'capture_ack_timeout');
      try {
        const value=JSON.parse(bytes.toString());
        if (value?.type==='chart_event') {
          if (!canReceiveChart || !workerInstanceId || !pending || pending.chartAccepted || value.generation!==generation
            || value.cycleId!==pending.id || issued.get(value.cycleId)!==pending.at) return;
          if (Object.keys(value).length!==6 ||
            !['eventReadAt','observation','eventIndex'].every(key=>Object.hasOwn(value,key)) ||
            typeof value.eventReadAt!=='string') return;
          const read=Date.parse(value.eventReadAt);
          if (!(read>=pending.at && read<=receivedAt && receivedAt-read<acknowledgementMs)) return;
          if (onChartEvent(value,read,receivedAt,pending.at)) pending.chartAccepted=true;
          return;
        }
        if (bytes.length>acknowledgementBytes) {
          recordDisconnect(connection,'socket_error');
          connection.close(1009,'Observer message too large');
          return;
        }
        if(value.type==='sampling_interval'){
          if(!workerInstanceId||Object.keys(value).length!==3||!Number.isSafeInteger(value.revision)||value.revision<1
            ||value.intervalSeconds!==null&&observationFreshnessMs(value.intervalSeconds)===null)return;
          const period=value.intervalSeconds===null?null:value.intervalSeconds*1000;
          if(samplingMs===null&&period!==null)samplingResumedAt=now();
          if(period!==samplingMs)setSampling(period);
          connection.send(JSON.stringify({type:'sampling_interval',generation,revision:value.revision,intervalSeconds:value.intervalSeconds}));
          return;
        }
        if (value.type!=='cycle'||value.generation!==generation||value.cycleId!==pending?.id
          ||typeof value.status!=='string'||! /^[a-z_]{1,40}$/.test(value.status)) return;
        const diagnostics=captureDiagnostics(value.diagnostics);
        lastReceipt={at:new Date(receivedAt).toISOString(),cycleId:value.cycleId,status:value.status,...(diagnostics?{diagnostics}:{})}; pending=null;
      } catch {recordDisconnect(connection,'invalid_message');connection.close(1008,'Invalid observer message');}
    });
    connection.on('error',()=>{if(connection===client&&!closeReasons.has(connection))recordDisconnect(connection,'socket_error');});
    connection.on('close',()=>{
      if (connection!==client) return;
      if(!closeReasons.has(connection))recordDisconnect(connection,'socket_closed');
      client=null;pending=null;generation=null;issued.clear();
      clearInterval(timer);clearInterval(ackTimer);timer=null;ackTimer=null;
    });
    sendCycle();
  });
  server.on('close',()=>{clearInterval(timer);clearInterval(ackTimer);if(client)disconnect(client,'server_closed');sockets.close();});
  function status(){
    const connected=client?.readyState===WebSocket.OPEN,at=now(),age=at-Date.parse(lastReceipt?.at);
    const deadline=Date.parse(lastReceipt?.diagnostics?.workflow?.deadline);
    const receiptCountdownExpired=Number.isFinite(deadline)?at>=deadline:null;
    const lastReceiptStale=lastReceipt?!connected||!(age>=0&&age<acknowledgementMs)||receiptCountdownExpired===true:null;
    return {connected,generation:connected?generation:null,instanceId,lastDisconnectReason,lastDisconnectedAt,disconnectSequence,hardDisconnectSequence,
      intervalSeconds:connected&&samplingMs!==null?samplingMs/1000:null,samplingResumedAt,
      lastReceipt,lastReceiptStale,receiptCountdownExpired,pendingCycle:pending?.id||null,latestCycle:cycleId};
  }
  return {
    status,
    accepts:acquisition=>client?.readyState===WebSocket.OPEN && acquisition?.generation===generation
      && Number.isSafeInteger(acquisition.cycleId) && acquisition.cycleId>0 && acquisition.cycleId===cycleId,
    acceptsRecord:acquisition=>{
      if(client?.readyState!==WebSocket.OPEN||acquisition?.generation!==generation
        ||!Number.isSafeInteger(acquisition?.cycleId)||!issued.has(acquisition.cycleId))return false;
      const at=now(),started=issued.get(acquisition.cycleId),captured=Date.parse(acquisition.capturedAt);
      const reads=[acquisition.eventReadAt,acquisition.spotReadAt].map(Date.parse);
      return at>=started&&at-started<30000&&Number.isFinite(captured)&&captured>=started&&captured<=at
        &&reads.every(time=>Number.isFinite(time)&&time>=started&&time<=captured&&at-time<30000);
    },
  };
}
module.exports={attachObserver,workflowHealth};
