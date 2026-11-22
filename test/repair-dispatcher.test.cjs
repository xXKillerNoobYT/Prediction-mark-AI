'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {createRepairDispatcher,admission,validControl,repairPrompt}=require('../companion/repair-dispatcher.cjs');
const BASE=Date.parse('2026-11-16T01:00:00.000Z');
function fixture(t){
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-repair-'));t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  let now=BASE,calls=0,usageCalls=0,stops=0,dirty=false,usageHook=null,gitHook=null,deliveryHook=null,stopHook=null;const children=[],timers=[],gitCalls=[];
  const control={version:1,enabled:true,maintenance:false,repoRoot:path.resolve(__dirname,'..'),release:'0.0.6',command:path.join(folder,'codex.exe'),
    grant:{id:'test-grant',scope:'PMAI-006-READINESS-20261115',accountId:'test-account',limitId:'codex',resetAt:Math.floor(BASE/1000)+259200,
      expiresAt:new Date(BASE+3600000).toISOString(),maxUsedPercent:40,maxJobs:3,maxRuntimeMs:900000,requiredWindows:['primary']}};
  const bucket={limitId:'codex',primary:{usedPercent:33,windowDurationMins:10080,resetsAt:control.grant.resetAt},secondary:null,individualLimit:null,spendControlReached:false};
  const usage={observedAt:new Date(now).toISOString(),accountId:'test-account',authType:'chatgpt',ordinaryUsageAllowed:true,rateLimitsByLimitId:{codex:bucket}};
  const incident={id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',firstSeenAt:new Date(now).toISOString(),reasonCodes:['quotes_stale'],window:null,resolvedAt:null,
    delivery:{state:'queued',attempts:0,nextAttemptAt:null}};let incidents=[incident];
  const supervisor={queued:()=>incidents.filter(i=>i.resolvedAt===null&&['queued','blocked','failed','maintenance'].includes(i.delivery.state)),
    incidents:()=>incidents,status:()=>({persistence:'durable'}),updateDelivery:(id,data)=>{const i=incidents.find(i=>i.id===id);if(!i)return false;Object.assign(i.delivery,data);deliveryHook?.(data);return true;}};
  const dispatcher=createRepairDispatcher({supervisor,repoRoot:control.repoRoot,release:control.release,controlStore:{folder,load:()=>control},
    now:()=>now,readUsage:async()=>{usageCalls++;if(usageHook)await usageHook();usage.observedAt=new Date(now).toISOString();return structuredClone(usage);},
    execFileSync:(command,args,options)=>{
      gitCalls.push({command,args,options});gitHook?.(args,options);
      if(args[0]==='status')return dirty?' M source.js':'';
      if(args[0]==='rev-parse')return 'a'.repeat(40);
      if(args[0]==='worktree')return '';
      throw Error('Unexpected Git command');
    },
    schedule:(fn,ms)=>{const timer={fn,ms};timers.push(timer);return timer;},cancelSchedule:timer=>{if(timer)timer.cancelled=true;},
    stopProcess:child=>{stops++;if(stopHook)return stopHook(child);child.emit('exit',1);},spawn:(command,args,options)=>{
      calls++;const child=new EventEmitter();child.pid=100;child.exitCode=null;child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
      child.command=command;child.args=args;child.options=options;child.prompt='';child.stdin.on('data',v=>child.prompt+=v);children.push(child);return child;
    }});
  t.after(()=>dispatcher.close());
  return {folder,control,usage,bucket,incident,dispatcher,children,timers,gitCalls,calls:()=>calls,usageCalls:()=>usageCalls,stops:()=>stops,
    onUsage:fn=>usageHook=fn,onGit:fn=>gitHook=fn,onDelivery:fn=>deliveryHook=fn,onStop:fn=>stopHook=fn,
    advance:ms=>now+=ms,setDirty:()=>dirty=true,replaceIncident:()=>{incidents=[{...incident,id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',delivery:{state:'queued',attempts:0,nextAttemptAt:null}}];}};
}
test('capacity admission binds included account, pool, reset, required windows and checkpoint',t=>{
  const f=fixture(t);assert.equal(validControl(f.control),true);assert.equal(admission(f.usage,f.control,BASE),null);
  for(const [mutate,reason]of [
    [u=>u.accountId='other','usage_account_changed'],[u=>u.ordinaryUsageAllowed=false,'included_usage_unavailable'],
    [u=>u.rateLimitsByLimitId.codex.primary.usedPercent=39,'usage_checkpoint_required'],
    [u=>u.rateLimitsByLimitId.codex.primary=null,'usage_window_missing'],
    [u=>u.rateLimitsByLimitId.codex.secondary={usedPercent:1},'usage_contract_changed'],
    [u=>u.observedAt=new Date(BASE-60000).toISOString(),'usage_observation_stale'],
    [u=>u.rateLimitsByLimitId.codex.primary.resetsAt++,'usage_contract_changed']]){
    const copy=structuredClone(f.usage);mutate(copy);assert.equal(admission(copy,f.control,BASE),reason);
  }
});
test('maintenance and changed source block every launch without consuming a grant',async t=>{
  const f=fixture(t);f.control.maintenance=true;await f.dispatcher.drain();assert.equal(f.calls(),0);assert.equal(f.usageCalls(),0);
  f.control.maintenance=false;f.advance(60000);f.setDirty();await f.dispatcher.drain();assert.equal(f.calls(),0);
  assert.equal(f.dispatcher.status().reason,'source_has_pending_changes');
  assert.equal(fs.readdirSync(f.folder).length,0);
});

test('an explicit higher grant preserves its checkpoint and the included-usage gate',t=>{
  const f=fixture(t);f.control.grant.maxUsedPercent=50;f.bucket.primary.usedPercent=44;
  assert.equal(validControl(f.control),true);assert.equal(admission(f.usage,f.control,BASE),null);
  f.bucket.primary.usedPercent=49;assert.equal(admission(f.usage,f.control,BASE),'usage_checkpoint_required');
  f.bucket.primary.usedPercent=44;f.usage.ordinaryUsageAllowed=false;
  assert.equal(admission(f.usage,f.control,BASE),'included_usage_unavailable');
  for(const ceiling of [0,1,90.1,100,Infinity,NaN]){
    f.control.grant.maxUsedPercent=ceiling;assert.equal(validControl(f.control),false);
  }
  f.control.grant.maxUsedPercent=90;assert.equal(validControl(f.control),true);
});
test('fresh isolated launch is singular, bounded, sanitized and finishes awaiting independent review',async t=>{
  const f=fixture(t);await Promise.all([f.dispatcher.drain(),f.dispatcher.drain()]);assert.equal(f.calls(),1);
  const child=f.children[0];assert.equal(child.options.shell,false);assert.equal(child.options.windowsHide,true);
  const staged=f.gitCalls.filter(call=>call.args[0]==='worktree');assert.equal(staged.length,1);
  const worktree=staged[0].args[3];
  assert.deepEqual(staged[0],{command:'git',args:['worktree','add','--detach',worktree,'a'.repeat(40)],options:{cwd:f.control.repoRoot,encoding:'utf8',windowsHide:true}});
  assert.equal(path.dirname(worktree),path.join(fs.realpathSync(f.folder),'repair-worktrees'));
  assert.equal(path.basename(worktree),f.incident.delivery.jobId);assert.ok(path.isAbsolute(worktree));assert.ok(fs.statSync(worktree).isDirectory());
  assert.equal(child.options.cwd,worktree);assert.notEqual(child.options.cwd,f.control.repoRoot);
  const output=path.join(f.folder,'repair-result-'+f.incident.delivery.jobId+'.json');
  assert.deepEqual(child.args,['-c','forced_login_method="chatgpt"','-c','model_provider="openai"','-c','model_reasoning_effort="high"',
    'exec','--ignore-user-config','--sandbox','workspace-write','--json','--color','never',
    '--output-schema',path.resolve(__dirname,'../companion/repair-result.schema.json'),'--output-last-message',output,'-C',worktree,'-']);
  assert.doesNotMatch(JSON.stringify(child.options.env),/OPENAI_API_KEY|CODEX_API_KEY/);assert.ok(child.prompt.split('\n').length<40);
  assert.equal(f.incident.delivery.attempts,1);assert.ok(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')));
  child.stdout.write(JSON.stringify({type:'thread.started',thread_id:'cccccccc-cccc-cccc-cccc-cccccccccccc'})+'\n');
  assert.equal(f.dispatcher.status().state,'running');
  fs.writeFileSync(output,JSON.stringify({result:'checks_passed',checksPassed:true,sourceHead:'a'.repeat(40)}));
  child.emit('exit',0);assert.equal(f.dispatcher.status().state,'awaiting_review');assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),false);
  assert.ok(fs.statSync(worktree).isDirectory(),'completed candidate remains available for review');
  assert.ok(f.timers.every(timer=>timer.cancelled));await f.dispatcher.drain();assert.equal(f.calls(),1);
});
test('durable grant consumption survives resolved incident retention and dispatcher recreation',async t=>{
  const f=fixture(t);f.control.grant.maxJobs=1;await f.dispatcher.drain();f.children[0].emit('exit',1);
  f.replaceIncident();f.advance(300001);await f.dispatcher.drain();assert.equal(f.calls(),1);
  assert.equal(f.dispatcher.status().reason,'authorized_job_limit');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.folder,'repair-grant-test-grant.json'))).usedJobs,1);
});
test('capacity checkpoint cancels owned process and cannot be overwritten by its exit event',async t=>{
  const f=fixture(t);await f.dispatcher.drain();f.bucket.primary.usedPercent=39;f.advance(60000);
  await f.timers.find(timer=>timer.ms===60000).fn();assert.equal(f.stops(),1);
  assert.equal(f.dispatcher.status().reason,'usage_checkpoint_required');assert.equal(f.incident.delivery.state,'blocked');
  assert.equal(f.incident.delivery.nextAttemptAt,null);
});
test('existing lease prevents a second job and arbitrary incident text never enters the prompt',async t=>{
  const f=fixture(t);fs.writeFileSync(path.join(f.folder,'repair-dispatch.lock'),'existing');await f.dispatcher.drain();assert.equal(f.calls(),0);
  assert.equal(f.dispatcher.status().reason,'dispatcher_lease_exists');
  assert.doesNotMatch(repairPrompt({...f.incident,raw:'PRIVATE_CANARY',holdings:'PRIVATE_CANARY'},'0.0.6','a'.repeat(40)),/PRIVATE_CANARY/);
});
test('maintenance, disable and changed grants during deferred usage prevent launch and grant consumption',async t=>{
  for(const revoke of [f=>f.control.maintenance=true,f=>f.control.enabled=false,f=>f.control.grant.id='changed-grant',f=>f.control.grant.maxJobs=2]){
    const f=fixture(t);let release;f.onUsage(()=>new Promise(resolve=>release=resolve));
    const draining=f.dispatcher.drain();assert.equal(typeof release,'function');revoke(f);release();await draining;
    assert.equal(f.calls(),0);assert.equal(f.incident.delivery.attempts,0);
    assert.ok(['maintenance','repair_authorization_changed'].includes(f.dispatcher.status().reason));
    assert.equal(fs.readdirSync(f.folder).length,0);
  }
});
test('unchanged authorization survives deferred usage and launches exactly once',async t=>{
  const f=fixture(t);let release;f.onUsage(()=>new Promise(resolve=>release=resolve));
  const draining=f.dispatcher.drain();release();await draining;assert.equal(f.calls(),1);assert.equal(f.incident.delivery.attempts,1);
});
test('authorization is checked again after source preflight and immediately before spawn',async t=>{
  const beforeGrant=fixture(t);beforeGrant.onGit(()=>beforeGrant.control.maintenance=true);await beforeGrant.dispatcher.drain();
  assert.equal(beforeGrant.calls(),0);assert.equal(fs.readdirSync(beforeGrant.folder).length,0);
  const beforeSpawn=fixture(t);beforeSpawn.onDelivery(data=>{if(data.state==='launching')beforeSpawn.control.enabled=false;});await beforeSpawn.dispatcher.drain();
  assert.equal(beforeSpawn.calls(),0);assert.equal(beforeSpawn.dispatcher.status().reason,'maintenance');
  assert.equal(fs.existsSync(path.join(beforeSpawn.folder,'repair-dispatch.lock')),false);
  assert.equal(beforeSpawn.gitCalls.some(call=>call.args[0]==='worktree'),false);
});

test('worktree staging failure releases the launch lease without launching or deleting its candidate',async t=>{
  const f=fixture(t);let candidate;
  f.onGit(args=>{if(args[0]==='worktree'){candidate=args[3];throw Error('Git worktree failed');}});
  await f.dispatcher.drain();assert.equal(f.calls(),0);assert.equal(f.dispatcher.status().reason,'repair_worktree_failed');
  assert.equal(f.incident.delivery.attempts,1);assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),false);
  assert.ok(fs.statSync(candidate).isDirectory());
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.folder,'repair-grant-test-grant.json'))).usedJobs,1);
});

test('worktree parent resolving outside its owned path is rejected before Git staging',async t=>{
  const f=fixture(t),elsewhere=path.join(f.folder,'unmanaged'),parent=path.join(fs.realpathSync(f.folder),'repair-worktrees');fs.mkdirSync(elsewhere);
  const realpath=fs.realpathSync;
  // Model a redirected directory without requiring junction privileges in CI.
  t.mock.method(fs,'realpathSync',value=>value===parent?elsewhere:realpath(value));
  await f.dispatcher.drain();assert.equal(f.calls(),0);assert.equal(f.dispatcher.status().reason,'repair_worktree_failed');
  assert.equal(f.gitCalls.some(call=>call.args[0]==='worktree'),false);assert.deepEqual(fs.readdirSync(elsewhere),[]);
  assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),false);
});

test('maintenance, changed grant and stale usage after worktree creation prevent model launch',async t=>{
  for(const [revoke,reason]of [
    [f=>f.control.maintenance=true,'maintenance'],
    [f=>f.control.grant.id='revoked-after-staging','repair_authorization_changed'],
    [f=>f.advance(60000),'usage_observation_stale']]){
    const f=fixture(t);let candidate;f.onGit(args=>{if(args[0]==='worktree'){candidate=args[3];revoke(f);}});
    await f.dispatcher.drain();assert.equal(f.calls(),0);assert.equal(f.dispatcher.status().reason,reason);
    assert.ok(fs.statSync(candidate).isDirectory());assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),false);
  }
});
test('closing while usage preflight is pending prevents a delayed launch',async t=>{
  const f=fixture(t);let release;f.onUsage(()=>new Promise(resolve=>release=resolve));const draining=f.dispatcher.drain();
  f.dispatcher.close();release();await draining;assert.equal(f.calls(),0);assert.equal(f.dispatcher.status().reason,'dispatcher_stopped');
});
test('forced stop retains exclusive lease and slot through missing exit and late errors',async t=>{
  const f=fixture(t);f.onStop(()=>{});await f.dispatcher.drain();const child=f.children[0];
  f.bucket.primary.usedPercent=39;f.advance(60000);await f.timers.find(timer=>timer.ms===60000).fn();
  assert.equal(f.stops(),1);assert.equal(f.dispatcher.status().state,'blocked');assert.ok(f.dispatcher.status().activeJobId);
  assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),true);
  child.emit('error',Error('late process error'));f.bucket.primary.usedPercent=33;f.advance(300001);await f.dispatcher.drain();
  assert.equal(f.calls(),1);assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),true);
  child.emit('exit',1);assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),false);assert.equal(f.dispatcher.status().activeJobId,null);
});
test('failed kill keeps its lease until observed exit while a genuine no-PID spawn failure can release it',async t=>{
  const f=fixture(t);f.onStop(()=>{throw Error('kill failed');});await f.dispatcher.drain();f.children[0].emit('error',Error('process fault'));
  assert.equal(f.dispatcher.status().reason,'repair_termination_unconfirmed');assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),true);
  f.advance(300001);await f.dispatcher.drain();assert.equal(f.calls(),1);f.children[0].emit('exit',1);
  assert.equal(fs.existsSync(path.join(f.folder,'repair-dispatch.lock')),false);
  const spawnFailure=fixture(t);await spawnFailure.dispatcher.drain();delete spawnFailure.children[0].pid;spawnFailure.children[0].emit('error',Error('spawn failed'));
  assert.equal(spawnFailure.dispatcher.status().reason,'repair_launch_failed');assert.equal(fs.existsSync(path.join(spawnFailure.folder,'repair-dispatch.lock')),false);
});
