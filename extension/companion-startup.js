(function(root){
  'use strict';
  const HOST='com.predictionmarketai.companion',KEY='companionStartupIncident',BUDGET_MS=30000,REQUEST_MS=20000,MAX_ATTEMPTS=3;
  const READY=new Set(['ready_preserved','ready_started']);
  const CODES=new Set(['HOST_NOT_INSTALLED','HOST_PERMISSION_REQUIRED','HOST_ORIGIN_REJECTED','HOST_PROTOCOL_REJECTED','HOST_CONFIG_UNVERIFIED',
    'SOURCE_MISMATCH','NODE_MISMATCH','WINDOWS_USER_MISMATCH','PORT_OWNER_UNVERIFIED','MULTIPLE_COMPANIONS','STARTUP_BUSY','STARTUP_TIMEOUT',
    'STARTUP_BUDGET_EXHAUSTED','MAINTENANCE_HOLD','COMPANION_READY','HOST_DISCONNECTED','HOST_RESPONSE_UNVERIFIED','HOST_STATE_UNAVAILABLE','HOST_TRANSPORT_UNAVAILABLE',
    'HOST_REQUEST_EXPIRED','HOST_UNAVAILABLE','COMPANION_IDENTITY_UNVERIFIED','NEW_COMPANION_NOT_STOPPED','STARTUP_FAILED','LAUNCH_RECONCILIATION_REQUIRED']);
  const TRANSIENT=new Set(['STARTUP_BUSY','HOST_DISCONNECTED']);
  // A new alarm may reverify an interrupted collector after its startup budget ends.
  // Cold starts, malformed replies, maintenance and identity failures remain sticky.
  const RECOVERABLE=new Set(['STARTUP_TIMEOUT','STARTUP_BUDGET_EXHAUSTED','HOST_REQUEST_EXPIRED','HOST_DISCONNECTED']);
  const RECONNECT_DELAYS=[30000,60000,120000,240000,300000];
  const command=value=>Number.isSafeInteger(value)&&value>0;
  const validRecovery=r=>r&&command(r.command)&&Number.isInteger(r.step)&&r.step>=0&&r.step<RECONNECT_DELAYS.length;
  const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
  const code=value=>CODES.has(value)?value:'HOST_RESPONSE_UNVERIFIED';
  function validRecord(value,at){
    return value&&value.v===1&&uuid(value.incidentId)&&(!Object.hasOwn(value,'reconnect')||validRecovery(value.reconnect))
      &&Number.isSafeInteger(value.attempts)&&value.attempts>=0&&value.attempts<=MAX_ATTEMPTS
      &&Number.isSafeInteger(value.openedAt)&&Number.isSafeInteger(value.deadlineAt)&&value.openedAt<=at&&value.deadlineAt===value.openedAt+BUDGET_MS
      &&['unavailable','starting','blocked',...READY].includes(value.state)&&CODES.has(value.code)
      &&(value.readyAt===null||Number.isSafeInteger(value.readyAt)&&value.readyAt>=value.openedAt&&value.readyAt<=at);
  }
  function create({chrome,now=Date.now,randomId=()=>root.crypto.randomUUID(),delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
    setTimer=setTimeout,clearTimer=clearTimeout,onReady=()=>{},onUnavailable=()=>{},onChange=()=>{}}){
    let current={state:'unavailable',code:'HOST_TRANSPORT_UNAVAILABLE',attempts:0,checkedAt:null},record=null,port=null,pending=null,inFlight=null,closed=false;
    const store=chrome.storage?.session;
    function collected(id){
      // Record the first accepted collect once per active command, in the same
      // browser lifetime as the verified port. A suspended worker may never
      // receive onclose. A timer, a port opening or a cold start is insufficient.
      if(closed||!port||!READY.has(current.state)||!READY.has(record?.state)||inFlight||!command(id))return;
      if(record.reconnect?.command===id&&record.reconnect.step===0)return;
      record={...record,reconnect:{command:id,step:0}};
      void persist().catch(()=>{});
    }
    const status=()=>({...current});
    const publish=(state,reason,cached=false)=>{
      const at=record?.checkedAt;
      const checkedAt=Number.isSafeInteger(at)&&at>=record.openedAt&&at<=now()?new Date(at).toISOString():null;
      current={state,code:code(reason),attempts:record?.attempts||0,checkedAt,cached};
      try{onChange(status());}catch{}return status();
    };
    async function persist(){await store.set({[KEY]:{...record}});}
    function detach(){const old=port;port=null;if(old)try{old.disconnect();}catch{}}
    function failure(reason){const e=Error(code(reason));e.code=code(reason);return e;}
    function transportCode(){
      const text=String(chrome.runtime?.lastError?.message||'');
      return /not found|not registered|specified native messaging host/i.test(text)?'HOST_NOT_INSTALLED'
        :/permission|forbidden|access.*denied/i.test(text)?'HOST_PERMISSION_REQUIRED':'HOST_DISCONNECTED';
    }
    function receive(value,owner){
      if(owner!==port||!pending)return;
      const keys=value&&typeof value==='object'&&!Array.isArray(value)?Object.keys(value):[];
      const allowed=['v','requestId','state','code','instanceId','sourceHash'];
      const ready=READY.has(value?.state);
      const late=now()>=pending.deadline;
      const expired=value?.state==='blocked'&&value.code==='HOST_REQUEST_EXPIRED';
      const explicit=late&&inFlight?.pendingStart?.()===true;
      // A correlated reply can arrive before the timeout callback after sleep.
      // An expired ready reply can trigger a fresh check during an explicit Start.
      const timedOut=late&&((expired&&(record?.reconnect||explicit))||(ready&&explicit));
      if(keys.some(k=>!allowed.includes(k))||value?.v!==1||value.requestId!==pending.id||late&&!timedOut
        ||!['starting','blocked',...READY].includes(value.state)||!CODES.has(value.code)
        ||!ready&&keys.length!==4||value.state==='starting'&&value.code!=='STARTUP_BUSY'
        ||value.state==='blocked'&&['COMPANION_READY','STARTUP_BUSY'].includes(value.code)
        ||ready&&(value.code!=='COMPANION_READY'||!uuid(value.instanceId)||!/^[a-f0-9]{64}$/.test(value.sourceHash||''))){
        const item=pending;pending=null;clearTimer(item.timer);item.reject(failure('HOST_RESPONSE_UNVERIFIED'));return;
      }
      const item=pending;pending=null;clearTimer(item.timer);
      if(timedOut)item.reject(failure('STARTUP_TIMEOUT'));
      else item.resolve({state:value.state,code:value.code});
    }
    function openPort(){
      if(typeof chrome.runtime?.connectNative!=='function')throw failure('HOST_PERMISSION_REQUIRED');
      let owner;
      try{owner=chrome.runtime.connectNative(HOST);}catch{throw failure('HOST_PERMISSION_REQUIRED');}
      if(!owner?.onMessage?.addListener||!owner.onDisconnect?.addListener||typeof owner.postMessage!=='function')throw failure('HOST_TRANSPORT_UNAVAILABLE');
      port=owner;owner.onMessage.addListener(value=>receive(value,owner));
      owner.onDisconnect.addListener(()=>{
        if(owner!==port)return;port=null;
        const reason=transportCode();
        if(pending){const item=pending;pending=null;clearTimer(item.timer);item.reject(failure(reason));}
        else if(READY.has(current.state)){
          publish('unavailable',reason);try{onUnavailable(status());}catch{}
        }
      });
      return owner;
    }
    function request(deadline){
      if(closed)throw failure('HOST_TRANSPORT_UNAVAILABLE');
      const id=randomId();if(!uuid(id)||now()>=deadline)throw failure('STARTUP_TIMEOUT');
      const owner=port||openPort();
      return new Promise((resolve,reject)=>{
        const item={id,deadline,resolve,reject,timer:null};
        item.timer=setTimer(()=>{if(pending!==item)return;pending=null;reject(failure('STARTUP_TIMEOUT'));detach();},Math.max(1,deadline-now()));
        pending=item;
        try{owner.postMessage({v:1,op:'ENSURE_STATUS',requestId:id,expiresAt:new Date(deadline).toISOString()});}
        catch{pending=null;clearTimer(item.timer);reject(failure('HOST_DISCONNECTED'));detach();}
      });
    }
    async function run({retry=false,refresh=false,observerCommand=null,stillCurrent=()=>true},active){
      if(closed)return publish('blocked','HOST_TRANSPORT_UNAVAILABLE');
      if(READY.has(current.state)&&port&&!refresh&&!retry)return status();
      if(!store?.get||!store?.set)return publish('blocked','HOST_STATE_UNAVAILABLE');
      const canceled=()=>retry&&!active.independentRetry&&active.pendingStart?.()!==true;
      try{
        const stored=(await store.get(KEY))[KEY],at=now();
        let attempted=false,startTimeout=null;
        if(stored!==undefined&&!validRecord(stored,at))return publish('blocked','HOST_STATE_UNAVAILABLE');
        record=stored||null;
        if(canceled())return publish('blocked',record?.state==='blocked'?record.code:'HOST_REQUEST_EXPIRED',true);
        const stable=record&&READY.has(record.state)&&record.readyAt!==null&&at-record.readyAt>=BUDGET_MS;
        const gap=record?.reconnect;
        // Worker suspension can interrupt the reservation, the request or a
        // transient retry. The normal boot probe has no active command proof.
        const watchdog=refresh&&command(observerCommand);
        const resuming=!retry&&gap&&(record.state==='starting'||record.state==='blocked'&&TRANSIENT.has(record.code));
        if(resuming&&(gap.command!==observerCommand||!stillCurrent()))return publish('blocked',record.code,true);
        const recover=gap&&gap.command===observerCommand&&record.state==='blocked'&&RECOVERABLE.has(record.code)
          &&at-record.openedAt>=RECONNECT_DELAYS[gap.step]&&stillCurrent();
        const reconnect=retry?null:recover?{command:gap.command,step:Math.min(gap.step+1,RECONNECT_DELAYS.length-1)}
          :gap;
        if(retry||!record||stable||recover){
          record={v:1,incidentId:randomId(),attempts:0,openedAt:at,deadlineAt:at+BUDGET_MS,state:'unavailable',code:'HOST_TRANSPORT_UNAVAILABLE',readyAt:null,
            ...(reconnect?{reconnect}:{})};
          if(!validRecord(record,at))return publish('blocked','HOST_STATE_UNAVAILABLE');
        }else if(record.state==='blocked'&&!TRANSIENT.has(record.code))return publish('blocked',record.code,true);
        for(;;){
          if(closed)return publish('blocked','HOST_TRANSPORT_UNAVAILABLE');
          const before=now();
          if(before<record.openedAt)return publish('blocked','HOST_STATE_UNAVAILABLE');
          if(startTimeout&&!startTimeout.current())return publish('blocked',startTimeout.record.code);
          if(record.attempts>=MAX_ATTEMPTS||before>=record.deadlineAt){
            record={...record,state:'blocked',code:'STARTUP_BUDGET_EXHAUSTED'};await persist();return publish('blocked',record.code,!attempted);
          }
          // A cold restore can outlast one native request. Align its readiness check
          // with the original incident deadline, including after a worker wake.
          const checkAt=record.deadlineAt-REQUEST_MS;
          if(record.state==='starting'&&record.code==='STARTUP_BUSY'&&record.attempts>0&&before<checkAt){
            publish('starting',record.code);
            await delay(checkAt-before);
            if(now()<=before)return publish('blocked','HOST_STATE_UNAVAILABLE');
            continue;
          }
          const previous=record;
          record={...record,attempts:record.attempts+1};
          // A new worker cannot resume the last check of an explicit Start.
          // Keep its refusal on disk until the current native request proves readiness.
          if(!startTimeout)record={...record,state:'starting',code:'STARTUP_BUSY'};
          await persist();
          if(canceled()||startTimeout&&!startTimeout.current()){
            const prior=startTimeout?.record??(previous.attempts===0&&stored?.state==='blocked'?stored:previous);
            record=prior.state==='blocked'?prior:{...prior,state:'blocked',code:'HOST_REQUEST_EXPIRED'};
            await persist();return publish('blocked',record.code);
          }
          publish('starting','STARTUP_BUSY');
          // A Stop or a new command may have won while reserving the attempt.
          if((watchdog||recover||resuming)&&!stillCurrent()){
            // The automatic request expired before dispatch. Preserve a prior
            // refusal, and never convert a retired socket into a ready signal.
            record=stored?.state==='blocked'?stored:{...record,state:'blocked',code:'HOST_REQUEST_EXPIRED'};
            await persist();return publish('blocked',record.code,true);
          }
          const deadline=Math.min(record.deadlineAt,now()+REQUEST_MS);
          let reply,recheckExpiry=false;
          attempted=true;
          try{
            reply=await request(deadline);
            // The host can report expiry while the original incident still has time for another check.
            recheckExpiry=reply.code==='HOST_REQUEST_EXPIRED'&&record.attempts===1&&now()>=before&&now()<deadline;
          }catch(error){reply={state:'blocked',code:code(error?.code)};}
          record.checkedAt=now();
          if(closed)return publish('blocked','HOST_TRANSPORT_UNAVAILABLE');
          const ready=READY.has(reply.state);
          if(ready&&(!startTimeout||startTimeout.current())){
            record={...record,state:reply.state,code:reply.code,readyAt:now()};await persist();publish(reply.state,reply.code);
            try{onReady(status());}catch{}return status();
          }
          detach();
          if(startTimeout){
            // Every result of the last check is terminal, including transient replies.
            const reason=ready||TRANSIENT.has(reply.code)?startTimeout.record.code:reply.code;
            record={...record,state:'blocked',code:reason};
            await persist();return publish('blocked',record.code);
          }
          if(reply.state!=='starting'){
            record={...record,state:'blocked',code:reply.code};
            // The native request can time out before the incident ends. A current
            // explicit Start can use the remaining time for a new readiness check.
            const pendingStart=active.pendingStart;
            startTimeout=(reply.code==='STARTUP_TIMEOUT'||recheckExpiry)&&record.attempts===1
              &&record.checkedAt>=before&&record.checkedAt<record.deadlineAt&&pendingStart?.()===true
              ?{record,current:pendingStart}:null;
            await persist();
            if(!recheckExpiry&&!startTimeout)publish('blocked',reply.code);
          }
          if(!recheckExpiry&&!startTimeout&&!TRANSIENT.has(reply.code))return status();
          if(record.attempts>=MAX_ATTEMPTS||now()>=record.deadlineAt)continue;
          await delay(Math.min(record.attempts===1?1000:3000,Math.max(0,record.deadlineAt-now())));
        }
      }catch{detach();return publish('blocked','HOST_STATE_UNAVAILABLE');}
    }
    function ensure(options={},independentRetry=options.retry===true&&!options.pendingStart){
      if(inFlight){
        // A deliberate retry can join an active native check, never a cache lookup.
        const active=inFlight;
        active.pendingStart=options.pendingStart??active.pendingStart;
        active.independentRetry||=independentRetry;
        if(options.retry&&!active.retry){
          active.followup??=active.task.then(result=>{
            if(!(result.cached||active.reused)||!active.independentRetry&&active.pendingStart?.()!==true)return result;
            return ensure({retry:true,pendingStart:active.pendingStart},active.independentRetry);
          });
          return active.followup;
        }
        // Boot and the reconnect alarm can wake the same worker. A commandless
        // cache lookup must not consume the alarm's one eligible check.
        if(command(options.observerCommand)&&!active.observer&&!active.retry){
          active.alarm??=active.task.then(result=>result.cached&&options.stillCurrent?.()
            ?ensure(options):result);
          return active.alarm;
        }
        return active.task;
      }
      const active={retry:!!options.retry,observer:command(options.observerCommand),reused:READY.has(current.state)&&!!port&&!options.refresh,
        pendingStart:options.pendingStart,independentRetry};
      const task=run(options,active);active.task=task;inFlight=active;
      task.finally(()=>{if(inFlight===active)inFlight=null;});return task;
    }
    function dispose(){closed=true;if(pending){const item=pending;pending=null;clearTimer(item.timer);item.reject(failure('HOST_DISCONNECTED'));}detach();}
    const canRecover=id=>command(id)&&record?.reconnect?.command===id;
    return {ensure,status,dispose,collected,canRecover};
  }
  const api={create,HOST,KEY,BUDGET_MS,REQUEST_MS,MAX_ATTEMPTS};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;root.CompanionStartup=api;
})(typeof globalThis!=='undefined'?globalThis:this);
