(function(root){
  'use strict';
  const HOST='com.predictionmarketai.companion',KEY='companionStartupIncident',BUDGET_MS=30000,REQUEST_MS=20000,MAX_ATTEMPTS=3;
  const READY=new Set(['ready_preserved','ready_started']);
  const CODES=new Set(['HOST_NOT_INSTALLED','HOST_PERMISSION_REQUIRED','HOST_ORIGIN_REJECTED','HOST_PROTOCOL_REJECTED','HOST_CONFIG_UNVERIFIED',
    'SOURCE_MISMATCH','NODE_MISMATCH','WINDOWS_USER_MISMATCH','PORT_OWNER_UNVERIFIED','MULTIPLE_COMPANIONS','STARTUP_BUSY','STARTUP_TIMEOUT',
    'STARTUP_BUDGET_EXHAUSTED','MAINTENANCE_HOLD','COMPANION_READY','HOST_DISCONNECTED','HOST_RESPONSE_UNVERIFIED','HOST_STATE_UNAVAILABLE','HOST_TRANSPORT_UNAVAILABLE',
    'HOST_REQUEST_EXPIRED','HOST_UNAVAILABLE','COMPANION_IDENTITY_UNVERIFIED','NEW_COMPANION_NOT_STOPPED','STARTUP_FAILED','LAUNCH_RECONCILIATION_REQUIRED']);
  const TRANSIENT=new Set(['STARTUP_BUSY','HOST_DISCONNECTED']);
  const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
  const code=value=>CODES.has(value)?value:'HOST_RESPONSE_UNVERIFIED';
  function validRecord(value,at){
    return value&&value.v===1&&uuid(value.incidentId)&&Number.isSafeInteger(value.attempts)&&value.attempts>=0&&value.attempts<=MAX_ATTEMPTS
      &&Number.isSafeInteger(value.openedAt)&&Number.isSafeInteger(value.deadlineAt)&&value.openedAt<=at&&value.deadlineAt===value.openedAt+BUDGET_MS
      &&['unavailable','starting','blocked',...READY].includes(value.state)&&CODES.has(value.code)
      &&(value.readyAt===null||Number.isSafeInteger(value.readyAt)&&value.readyAt>=value.openedAt&&value.readyAt<=at);
  }
  function create({chrome,now=Date.now,randomId=()=>root.crypto.randomUUID(),delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
    setTimer=setTimeout,clearTimer=clearTimeout,onReady=()=>{},onUnavailable=()=>{},onChange=()=>{}}){
    let current={state:'unavailable',code:'HOST_TRANSPORT_UNAVAILABLE',attempts:0,checkedAt:null},record=null,port=null,pending=null,inFlight=null,closed=false;
    const store=chrome.storage?.session;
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
      if(keys.some(k=>!allowed.includes(k))||value?.v!==1||value.requestId!==pending.id||now()>=pending.deadline
        ||!['starting','blocked',...READY].includes(value.state)||!CODES.has(value.code)
        ||value.state==='starting'&&value.code!=='STARTUP_BUSY'||value.state==='blocked'&&value.code==='COMPANION_READY'
        ||value.code==='HOST_REQUEST_EXPIRED'&&keys.length!==4
        ||ready&&(value.code!=='COMPANION_READY'||!uuid(value.instanceId)||!/^[a-f0-9]{64}$/.test(value.sourceHash||''))){
        const item=pending;pending=null;clearTimer(item.timer);item.reject(failure('HOST_RESPONSE_UNVERIFIED'));return;
      }
      const item=pending;pending=null;clearTimer(item.timer);item.resolve({state:value.state,code:value.code});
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
    async function run({retry=false,refresh=false}={}){
      if(closed)return publish('blocked','HOST_TRANSPORT_UNAVAILABLE');
      if(READY.has(current.state)&&port&&!refresh&&!retry)return status();
      if(!store?.get||!store?.set)return publish('blocked','HOST_STATE_UNAVAILABLE');
      try{
        const stored=(await store.get(KEY))[KEY],at=now();
        let attempted=false;
        if(stored!==undefined&&!validRecord(stored,at))return publish('blocked','HOST_STATE_UNAVAILABLE');
        record=stored||null;
        const stable=record&&READY.has(record.state)&&record.readyAt!==null&&at-record.readyAt>=BUDGET_MS;
        if(retry||!record||stable){
          record={v:1,incidentId:randomId(),attempts:0,openedAt:at,deadlineAt:at+BUDGET_MS,state:'unavailable',code:'HOST_TRANSPORT_UNAVAILABLE',readyAt:null};
          if(!validRecord(record,at))return publish('blocked','HOST_STATE_UNAVAILABLE');
        }else if(record.state==='blocked'&&!TRANSIENT.has(record.code))return publish('blocked',record.code,true);
        for(;;){
          if(closed)return publish('blocked','HOST_TRANSPORT_UNAVAILABLE');
          const before=now();
          if(before<record.openedAt)return publish('blocked','HOST_STATE_UNAVAILABLE');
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
          record={...record,attempts:record.attempts+1,state:'starting',code:'STARTUP_BUSY'};await persist();publish('starting',record.code);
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
          if(READY.has(reply.state)){
            record={...record,state:reply.state,code:reply.code,readyAt:now()};await persist();publish(reply.state,reply.code);
            try{onReady(status());}catch{}return status();
          }
          detach();
          if(reply.state!=='starting'){
            record={...record,state:'blocked',code:reply.code};await persist();
            if(!recheckExpiry)publish('blocked',reply.code);
          }
          if(!recheckExpiry&&!TRANSIENT.has(reply.code))return status();
          if(record.attempts>=MAX_ATTEMPTS||now()>=record.deadlineAt)continue;
          await delay(Math.min(record.attempts===1?1000:3000,Math.max(0,record.deadlineAt-now())));
        }
      }catch{detach();return publish('blocked','HOST_STATE_UNAVAILABLE');}
    }
    function ensure(options={}){
      if(inFlight){
        // A deliberate retry can join an active native check, never a cache lookup.
        const active=inFlight;
        if(options.retry&&!active.retry){
          active.followup??=active.task.then(result=>result.cached||active.reused
            ?ensure({retry:true}):result);
          return active.followup;
        }
        return active.task;
      }
      const active={retry:!!options.retry,reused:READY.has(current.state)&&!!port&&!options.refresh};
      const task=run(options);active.task=task;inFlight=active;
      task.finally(()=>{if(inFlight===active)inFlight=null;});return task;
    }
    function dispose(){closed=true;if(pending){const item=pending;pending=null;clearTimer(item.timer);item.reject(failure('HOST_DISCONNECTED'));}detach();}
    return {ensure,status,dispose};
  }
  const api={create,HOST,KEY,BUDGET_MS,REQUEST_MS,MAX_ATTEMPTS};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;root.CompanionStartup=api;
})(typeof globalThis!=='undefined'?globalThis:this);
