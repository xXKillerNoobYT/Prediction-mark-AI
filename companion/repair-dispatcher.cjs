'use strict';
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const crypto=require('node:crypto');
const childProcess=require('node:child_process');
const {readCodexUsage,codexEnvironment}=require('./codex-usage.cjs');
const validTime=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v,names)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===names.split(',').sort().join(',');
function validControl(v){
  return exact(v,'version,enabled,maintenance,repoRoot,release,command,grant')&&v.version===1
    &&typeof v.enabled==='boolean'&&typeof v.maintenance==='boolean'&&path.isAbsolute(v.repoRoot||'')
    &&/^\d+\.\d+\.\d+$/.test(v.release||'')&&path.isAbsolute(v.command||'')&&/codex\.exe$/i.test(v.command)
    &&exact(v.grant,'id,scope,accountId,limitId,resetAt,expiresAt,maxUsedPercent,maxJobs,maxRuntimeMs,requiredWindows')
    &&/^[a-zA-Z0-9_-]{1,100}$/.test(v.grant.id)&&v.grant.scope==='PMAI-006-READINESS-20261115'
    &&typeof v.grant.accountId==='string'&&v.grant.accountId.length>0&&v.grant.accountId.length<=100
    &&v.grant.limitId==='codex'&&Number.isSafeInteger(v.grant.resetAt)&&validTime(v.grant.expiresAt)
    &&Number.isFinite(v.grant.maxUsedPercent)&&v.grant.maxUsedPercent>1&&v.grant.maxUsedPercent<=90
    &&Number.isInteger(v.grant.maxJobs)&&v.grant.maxJobs>=1&&v.grant.maxJobs<=3
    &&Number.isInteger(v.grant.maxRuntimeMs)&&v.grant.maxRuntimeMs>=1000&&v.grant.maxRuntimeMs<=900000
    &&Array.isArray(v.grant.requiredWindows)&&v.grant.requiredWindows.includes('primary')
    &&v.grant.requiredWindows.every(w=>['primary','secondary'].includes(w))
    &&new Set(v.grant.requiredWindows).size===v.grant.requiredWindows.length;
}
function createRepairControl({directory=process.env.LOCALAPPDATA}={}){
  const folder=directory&&path.isAbsolute(directory)?path.join(directory,'PredictionMarketAI'):null;
  const file=folder&&path.join(folder,'repair-control.json');
  return {folder,
    load(){if(!file)return null;let text;try{text=fs.readFileSync(file,'utf8');}catch(e){if(e.code==='ENOENT')return null;throw Error('repair_control_unavailable');}
      if(Buffer.byteLength(text)>4096)throw Error('repair_control_invalid');const value=JSON.parse(text);if(!validControl(value))throw Error('repair_control_invalid');return value;},
    save(value){if(!file||!validControl(value))throw Error('repair_control_invalid');fs.mkdirSync(folder,{recursive:true});
      const tmp=path.join(folder,'repair-control-'+crypto.randomUUID()+'.tmp');try{fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx'});fs.renameSync(tmp,file);}finally{try{fs.unlinkSync(tmp);}catch{}}},
  };
}
function admission(usage,control,now){
  const g=control.grant,readAt=Date.parse(usage?.observedAt);
  if(now>=Date.parse(g.expiresAt))return 'authorization_expired';
  if(!Number.isFinite(readAt)||now<readAt||now-readAt>=60000)return 'usage_observation_stale';
  if(usage.authType!=='chatgpt'||usage.ordinaryUsageAllowed!==true)return 'included_usage_unavailable';
  if(usage.accountId!==g.accountId)return 'usage_account_changed';
  const buckets=usage.rateLimitsByLimitId||{},ids=Object.keys(buckets);
  if(ids.length!==1||ids[0]!==g.limitId)return 'usage_contract_changed';
  const b=buckets[g.limitId];if(b.limitId!==g.limitId||b.spendControlReached!==false||b.individualLimit!==null)return 'usage_contract_changed';
  for(const name of ['primary','secondary']){
    const w=b[name],required=g.requiredWindows.includes(name);
    if(!w){if(required)return 'usage_window_missing';continue;}
    if(!required)return 'usage_contract_changed';
    if(!Number.isFinite(w.usedPercent)||w.usedPercent<0||w.usedPercent>=100||!Number.isSafeInteger(w.resetsAt)
      ||!Number.isInteger(w.windowDurationMins)||w.windowDurationMins<=0||now>=w.resetsAt*1000
      ||now<(w.resetsAt-w.windowDurationMins*60)*1000)return 'usage_window_invalid';
    if(name==='primary'&&(w.windowDurationMins!==10080||w.resetsAt!==g.resetAt))return 'usage_contract_changed';
    if(name==='primary'&&w.usedPercent>=g.maxUsedPercent-1)return 'usage_checkpoint_required';
  }
  return null;
}
function repairPrompt(incident,release,head){
  return [
    `Run ID PMAI-006-REPAIR-${incident.id}.`,
    `Repair only Prediction-mark-AI release ${release} from source head ${head}.`,
    'Read AGENTS.md and applicable skills. Preserve all ownership and approval gates.',
    'This is a fresh isolated worktree. Do not resume old chats or edit the installed checkout.',
    'The supervisor paused Jev. Keep Jev and all financial actions paused.',
    `Sanitized issue codes: ${incident.reasonCodes.join(', ')}.`,
    `First observed UTC: ${incident.firstSeenAt}.`,
    `Public round window: ${incident.window?incident.window.start+' to '+incident.window.end:'unavailable'}.`,
    'Reproduce the issue with synthetic tests, make a scoped repair, and run deterministic checks.',
    'Do not inspect auth files, balances, holdings, private transcripts, or live financial forms.',
    'Do not call paid providers, spend money, submit orders, change accounts, or use API-key fallback.',
    'Use included Codex usage only. Stop on capacity limits and preserve the checkpoint.',
    'No merges, releases, deployments, runtime restart, Jev resume, or live trades from this job.',
    'At most three attempts. Return a checked candidate for independent review.',
    'Return the required JSON result. Do not include secrets, private data, or raw page content.',
  ].join('\n');
}
// A grant's consumed jobs survive incident retention, restart, and acknowledgement.
// Call only while holding the exclusive dispatcher lease; fail closed on corruption.
function consumeGrant(folder,grant){
  const file=path.join(folder,'repair-grant-'+grant.id+'.json');
  let saved={version:1,grantId:grant.id,accountId:grant.accountId,resetAt:grant.resetAt,usedJobs:0};
  try{const raw=fs.readFileSync(file,'utf8');if(raw.length>2048)throw Error();saved=JSON.parse(raw);}
  catch(e){if(e.code!=='ENOENT')throw Error('authorization_ledger_unavailable');}
  if(!exact(saved,'version,grantId,accountId,resetAt,usedJobs')||saved.version!==1||saved.grantId!==grant.id
    ||saved.accountId!==grant.accountId||saved.resetAt!==grant.resetAt||!Number.isInteger(saved.usedJobs)
    ||saved.usedJobs<0||saved.usedJobs>3)throw Error('authorization_ledger_unavailable');
  if(saved.usedJobs>=grant.maxJobs)return false;
  saved.usedJobs++;
  const tmp=file+'.'+crypto.randomUUID()+'.tmp';
  try{fs.writeFileSync(tmp,JSON.stringify(saved),{flag:'wx'});fs.renameSync(tmp,file);}
  finally{try{fs.unlinkSync(tmp);}catch{}}
  return true;
}
function createRepairDispatcher({supervisor,repoRoot,release='0.0.6',controlStore=createRepairControl(),
  readUsage=readCodexUsage,spawn=childProcess.spawn,execFileSync=childProcess.execFileSync,now=Date.now,
  schedule=setTimeout,cancelSchedule=clearTimeout,stopProcess=null}={}){
  let checking=false,running=null,closed=false,nextCheckAt=0,lastStatus={state:'maintenance',reason:'repair_not_configured',activeJobId:null};
  const stopOwned=stopProcess||((child)=>{
    if(process.platform==='win32'&&Number.isInteger(child.pid)&&child.exitCode===null){
      childProcess.execFile('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true},()=>{});
    }else child.kill();
  });
  function setStatus(state,reason=null,activeJobId=null){lastStatus={state,reason,activeJobId};return lastStatus;}
  async function drain(){
    if(closed||checking||running||now()<nextCheckAt)return lastStatus;
    const incident=supervisor.queued().find(i=>!i.delivery.nextAttemptAt||now()>=Date.parse(i.delivery.nextAttemptAt));
    if(!incident)return setStatus('idle');checking=true;nextCheckAt=now()+60000;
    let control;
    function authorizationProblem(){
      if(closed)return 'dispatcher_stopped';
      let current;try{current=controlStore.load();}catch{return 'repair_authorization_changed';}
      if(!current||!current.enabled||current.maintenance)return 'maintenance';
      return !validControl(current)||JSON.stringify(current)!==JSON.stringify(control)?'repair_authorization_changed':null;
    }
    const blocked=reason=>{supervisor.updateDelivery(incident.id,{state:'blocked',reason});return setStatus('blocked',reason);};
    try{
      control=controlStore.load();
      if(!control||!control.enabled||control.maintenance){supervisor.updateDelivery(incident.id,{state:'maintenance',reason:'maintenance'});return setStatus('maintenance','maintenance');}
      if(!validControl(control)||path.resolve(control.repoRoot)!==path.resolve(repoRoot)||control.release!==release)return blocked('repair_scope_mismatch');
      // Freeze the admitted grant; a mutable store value cannot silently change it across an await.
      control=JSON.parse(JSON.stringify(control));
      if(supervisor.status().persistence==='unavailable')return blocked('incident_store_unavailable');
      const totalAttempts=supervisor.incidents().reduce((n,i)=>n+i.delivery.attempts,0);
      if(totalAttempts>=control.grant.maxJobs)return blocked('authorized_job_limit');
      const usage=await readUsage({command:control.command});const reason=authorizationProblem()||admission(usage,control,now());if(reason)return blocked(reason);
      if(supervisor.queued().find(i=>i.id===incident.id)?.resolvedAt!==null)return blocked('incident_changed');
      if(!controlStore.folder||!path.isAbsolute(controlStore.folder))return blocked('repair_storage_unavailable');
      const dirty=execFileSync('git',['status','--porcelain'],{cwd:repoRoot,encoding:'utf8',windowsHide:true});
      if(dirty.trim())return blocked('source_has_pending_changes');
      const head=execFileSync('git',['rev-parse','HEAD'],{cwd:repoRoot,encoding:'utf8',windowsHide:true}).trim();
      if(!/^[a-f0-9]{40}$/.test(head))return blocked('source_head_unavailable');
      const jobId=crypto.randomUUID(),folder=controlStore.folder,lock=path.join(folder,'repair-dispatch.lock');fs.mkdirSync(folder,{recursive:true});
      try{fs.writeFileSync(lock,JSON.stringify({pid:process.pid,jobId}),{flag:'wx'});}catch{return blocked('dispatcher_lease_exists');}
      const revoked=authorizationProblem()||admission(usage,control,now());
      if(revoked){fs.unlinkSync(lock);return blocked(revoked);}
      try{if(!consumeGrant(folder,control.grant)){fs.unlinkSync(lock);return blocked('authorized_job_limit');}}
      catch{fs.unlinkSync(lock);return blocked('authorization_ledger_unavailable');}
      const output=path.join(folder,'repair-result-'+jobId+'.json');
      const attempt=incident.delivery.attempts+1;
      if(!supervisor.updateDelivery(incident.id,{state:'launching',attempts:attempt,lastAttemptAt:new Date(now()).toISOString(),nextAttemptAt:null,jobId,reason:null})){
        fs.unlinkSync(lock);return blocked('incident_store_unavailable');}
      let child,deadline,monitor,done=false,stopping=null,buffer='',bytes=0;
      const finish=(state,reason)=>{
        if(done)return;done=true;cancelSchedule(deadline);cancelSchedule(monitor);running=null;
        supervisor.updateDelivery(incident.id,{state,reason,nextAttemptAt:state==='failed'&&attempt<3?new Date(now()+300000).toISOString():null});
        try{const lease=JSON.parse(fs.readFileSync(lock,'utf8'));if(lease.jobId===jobId)fs.unlinkSync(lock);}catch{}
        setStatus(state,reason,null);
      };
      const requestStop=(state,reason)=>{
        if(done||stopping)return;
        stopping={state,reason};cancelSchedule(deadline);cancelSchedule(monitor);
        supervisor.updateDelivery(incident.id,{state:'blocked',reason,nextAttemptAt:null});
        setStatus('blocked',reason,jobId);
        // The process, not a kill request, owns lease release. If termination fails,
        // keep the lease and running slot held for explicit maintenance recovery.
        try{stopOwned(child);}catch{
          supervisor.updateDelivery(incident.id,{state:'blocked',reason:'repair_termination_unconfirmed'});
          setStatus('blocked','repair_termination_unconfirmed',jobId);
        }
      };
      const launchRevoked=authorizationProblem()||admission(usage,control,now());
      if(launchRevoked){finish('blocked',launchRevoked);return lastStatus;}
      let worktree;
      try{
        const ownedFolder=fs.realpathSync(folder),parent=path.join(ownedFolder,'repair-worktrees');
        try{fs.mkdirSync(parent);}catch(error){if(error.code!=='EEXIST')throw error;}
        if(!fs.lstatSync(parent).isDirectory()||fs.realpathSync(parent)!==parent)throw Error('Invalid worktree parent');
        worktree=path.join(parent,jobId);
        // Reserve a new directory atomically. Git accepts our empty directory;
        // an existing candidate is never reused or removed, even after failure.
        fs.mkdirSync(worktree);
        execFileSync('git',['worktree','add','--detach',worktree,head],{cwd:repoRoot,encoding:'utf8',windowsHide:true});
        if(fs.realpathSync(worktree)!==worktree)throw Error('Invalid worktree path');
      }catch{finish('blocked','repair_worktree_failed');return lastStatus;}
      // Worktree creation may take time or trigger a maintenance revocation.
      const stagedRevoked=authorizationProblem()||admission(usage,control,now());
      if(stagedRevoked){finish('blocked',stagedRevoked);return lastStatus;}
      const args=['-c','forced_login_method="chatgpt"','-c','model_provider="openai"','-c','model_reasoning_effort="high"',
        'exec','--ignore-user-config','--sandbox','workspace-write','--json','--color','never',
        '--output-schema',path.join(__dirname,'repair-result.schema.json'),'--output-last-message',output,'-C',worktree,'-'];
      try{child=spawn(control.command,args,{cwd:worktree,stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false,env:codexEnvironment()});}
      catch{finish('failed','repair_launch_failed');return lastStatus;}
      running={child,jobId,incidentId:incident.id,requestStop};setStatus('launching',null,jobId);
      child.on('error',()=>{
        if(Number.isInteger(child.pid))requestStop('blocked','repair_process_error');
        else finish('failed','repair_launch_failed');
      });child.stdin.on('error',()=>{});child.stderr.on('data',()=>{});
      child.stdout.on('data',chunk=>{
        if(done||stopping)return;
        bytes+=chunk.length;if(bytes>10485760){requestStop('blocked','repair_output_limit');return;}
        buffer+=chunk.toString();let end;
        while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);let event;try{event=JSON.parse(line);}catch{continue;}
          if(event.type==='thread.started'){const threadId=/^[a-f0-9-]{36}$/.test(event.thread_id||'')?event.thread_id:null;
            supervisor.updateDelivery(incident.id,{state:'running',threadId});setStatus('running',null,jobId);}}
      });
      child.on('exit',code=>{
        if(done)return;
        if(stopping){finish(stopping.state,stopping.reason);return;}
        if(code!==0){finish('failed','repair_process_failed');return;}
        try{const text=fs.readFileSync(output,'utf8');if(text.length>1024)throw Error();const result=JSON.parse(text);
          if(!exact(result,'result,checksPassed,sourceHead')||!['diagnosed','checks_passed','blocked'].includes(result.result)
            ||typeof result.checksPassed!=='boolean'||! /^[a-f0-9]{40}$/.test(result.sourceHead))throw Error();
          if(result.result==='checks_passed'&&!result.checksPassed)throw Error();
          finish(result.result==='checks_passed'?'awaiting_review':'blocked',result.result==='checks_passed'?null:'repair_reported_blocked');
        }catch{finish('failed','repair_result_invalid');}
      });
      deadline=schedule(()=>{if(done||stopping)return;requestStop('blocked','repair_time_limit');},control.grant.maxRuntimeMs);deadline.unref?.();
      const monitorUsage=async()=>{
        if(done||stopping)return;
        try{const usage=await readUsage({command:control.command});
          if(done||stopping)return;
          const reason=authorizationProblem()||admission(usage,control,now());
          if(reason){requestStop('blocked',reason);return;}}
        catch{if(done||stopping)return;requestStop('blocked','usage_unavailable');return;}
        monitor=schedule(monitorUsage,60000);monitor.unref?.();
      };
      monitor=schedule(monitorUsage,60000);monitor.unref?.();
      child.stdin.end(repairPrompt(incident,release,head));
      return lastStatus;
    }catch{return blocked('repair_preflight_unavailable');}
    finally{checking=false;}
  }
  function close(){closed=true;if(running)running.requestStop('blocked','dispatcher_stopped');}
  return {drain,status:()=>({...lastStatus}),close};
}

const watchCodes=['manual_start_mismatch','stale_data','incomplete_data','recovery_fault','transport_fault','log_unavailable'];
const watchLimit=32;
function validLogWatchEvent(event){
  return !!exact(event,'version,id,at,code,state')&&event.version===1
    &&typeof event.id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(event.id)
    &&validTime(event.at)&&event.at.length===24&&watchCodes.includes(event.code)&&['opened','recovered'].includes(event.state);
}
function validLogWatchState(value){
  return !!exact(value,'version,active,recent')&&value.version===1
    &&Array.isArray(value.active)&&value.active.length<=watchCodes.length&&value.active.every(code=>watchCodes.includes(code))
    &&new Set(value.active).size===value.active.length&&Array.isArray(value.recent)&&value.recent.length<=watchLimit
    &&value.recent.every(row=>exact(row,'event,delivery,attempts,nextAt')&&validLogWatchEvent(row.event)
      &&['pending','sent','disabled','failed'].includes(row.delivery)
      &&Number.isInteger(row.attempts)&&row.attempts>=0&&row.attempts<=3
      &&Number.isSafeInteger(row.nextAt)&&(row.attempts===0?row.nextAt===0:row.nextAt>0)
      &&(row.delivery!=='sent'||row.attempts>0)&&(row.delivery!=='failed'||row.attempts===3))
    &&new Set(value.recent.map(row=>row.event.id)).size===value.recent.length;
}

// Missing evidence leaves an open incident unchanged. Stop and a lost heartbeat never prove recovery.
function watchEvidence({stopped,phase,logStatus,connection,snapshot,safety},time){
  const evidence={};
  if(['restore_unavailable','unavailable'].includes(logStatus))evidence.log_unavailable=true;
  else if(logStatus==='recording')evidence.log_unavailable=false;
  if(stopped||safety.state==='stopped')return evidence;
  const receipt=connection.lastReceipt,age=time-Date.parse(receipt?.at);
  if(!connection.connected||!receipt||!(age>=0&&age<5000)){
    if(connection.disconnectSequence>0||receipt||phase==='observing')evidence.transport_fault=true;
    return evidence;
  }
  if(receipt.status==='inactive')return evidence;
  evidence.transport_fault=false;
  const d=receipt.diagnostics,w=d?.workflow;
  // Countdown expiry invalidates workflow evidence even while the worker sends fresh captures.
  const workflowFresh=connection.lastReceiptStale===false&&connection.receiptCountdownExpired!==true;
  if(!workflowFresh&&!(connection.receiptCountdownExpired===true&&Date.parse(w?.deadline)<=time))return evidence;
  const paired=snapshot.liveUsable===true&&d?.pairStatus==='paired';
  if(workflowFresh&&paired&&w?.mode==='manual'&&w.stopPending===false&&w.recoveryPending===false){
    if(w.state==='stopped'&&w.reason==='execution_uncertain'&&w.remainingCycles>0&&w.deadline===null
      &&w.entry?.phase==='held'&&w.entry.reason==='own_submission_unresolved'&&d.automaticState==='disarmed'
      &&safety.ratingsOnlyReady===true)evidence.manual_start_mismatch=true;
    if(w.state==='running'&&Date.parse(w.deadline)>time)evidence.manual_start_mismatch=false;
  }
  if(['recovery_failed','clock_uncertain'].includes(phase)||receipt.status==='recovery_failed')evidence.recovery_fault=true;
  else if(paired&&['observing','burst'].includes(phase))evidence.recovery_fault=false;
  if(safety.boundaryGrace||safety.acquisitionGrace||phase==='boundary_wait')return evidence;
  if(paired){
    evidence.stale_data=false;
    evidence.incomplete_data=false;
  }else if([snapshot.status,snapshot.spotStatus,d?.pairStatus,d?.eventSource,d?.spotSource,receipt.status].includes('stale')){
    evidence.stale_data=true;
  }else if(snapshot.liveUsable===false||['incomplete','skewed','unavailable'].includes(d?.pairStatus)){
    evidence.incomplete_data=true;
  }
  return evidence;
}

function watchFile(file,limit){
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size>limit)throw Error('invalid_watch_file');
  return fs.readFileSync(file,'utf8');
}
function webhookEnabled(folder){
  try{return watchFile(path.join(folder,'observer-alerts.enabled'),16)==='pmai-loopback-v1';}
  catch{return false;}
}

function postLogWatchEvent(event,signal){
  return new Promise(resolve=>{
    const body=JSON.stringify(event);
    const request=http.request({host:'127.0.0.1',port:18765,path:'/pmai/v1/incident',method:'POST',agent:false,
      signal:AbortSignal.any([signal,AbortSignal.timeout(1500)]),maxHeaderSize:4096,
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},response=>{
      resolve(response.statusCode===204);
      response.destroy();
    });
    request.on('error',()=>resolve(false));
    request.on('close',()=>resolve(false));
    request.end(body);
  });
}

function createLogWatch({folder,now=Date.now}={}){
  const file=folder&&path.join(folder,'observer-alerts.json');
  let state={version:1,active:[],recent:[]},persistence=file?'durable':'memory',enabled=false,busy=false;
  const candidates=new Map(),controller=new AbortController();
  if(file){
    try{
      const restored=JSON.parse(watchFile(file,16384));
      if(!validLogWatchState(restored))throw Error('invalid_watch_state');
      state=restored;
    }catch(error){if(error.code!=='ENOENT')persistence='unavailable';}
  }
  function save(){
    if(persistence!=='durable')return false;
    const tmp=file+'.'+crypto.randomUUID()+'.tmp';
    try{
      fs.writeFileSync(tmp,JSON.stringify(state),{flag:'wx',mode:0o600,flush:true});
      fs.renameSync(tmp,file);
      return true;
    }catch{
      persistence='unavailable';enabled=false;
      try{fs.unlinkSync(tmp);}catch{}
      return false;
    }
  }
  function observe(input,time){
    const evidence=watchEvidence(input,time);
    let changed=false;
    for(const code of watchCodes){
      const fault=evidence[code];
      if(fault===undefined||fault===state.active.includes(code)){candidates.delete(code);continue;}
      const since=candidates.get(code);
      if(since===undefined||time<since){candidates.set(code,time);continue;}
      if(time-since<3000)continue;
      candidates.delete(code);
      if(fault)state.active.push(code);
      else state.active=state.active.filter(value=>value!==code);
      const event={version:1,id:crypto.randomUUID(),at:new Date(time).toISOString(),code,state:fault?'opened':'recovered'};
      state.recent.push({event,delivery:enabled?'pending':'disabled',attempts:0,nextAt:0});
      if(state.recent.length>watchLimit)state.recent.shift();
      changed=true;
    }
    return changed;
  }
  async function tick(input){
    if(busy||controller.signal.aborted)return;
    busy=true;
    try{
      const time=now();
      enabled=persistence==='durable'&&webhookEnabled(folder);
      let changed=observe(input,time);
      for(const row of state.recent){
        if(row.delivery==='pending'&&(!enabled||row.attempts===3)){
          row.delivery=enabled?'failed':'disabled';
          changed=true;
        }
      }
      const row=state.recent.find(item=>item.delivery==='pending');
      if(!row||row.nextAt>time){if(changed)save();return;}
      // Reserve each attempt before sending, including the last one, so restart cannot reset the budget.
      row.attempts++;
      row.nextAt=time+(row.attempts===1?10000:60000);
      if(!save())return;
      const accepted=await postLogWatchEvent(row.event,controller.signal).catch(()=>false);
      if(controller.signal.aborted)return;
      if(accepted||row.attempts===3){
        row.delivery=accepted?'sent':'failed';
        save();
      }
    }finally{busy=false;}
  }
  function status(){
    return {version:1,webhookEnabled:enabled,persistence,active:[...state.active],
      pending:state.recent.filter(row=>row.delivery==='pending').length,
      recent:state.recent.map(({event,delivery,attempts})=>({code:event.code,state:event.state,at:event.at,delivery,attempts}))};
  }
  return {tick,status,close:()=>controller.abort()};
}
module.exports={createRepairDispatcher,createRepairControl,validControl,admission,repairPrompt,
  createLogWatch,validLogWatchEvent,validLogWatchState};
