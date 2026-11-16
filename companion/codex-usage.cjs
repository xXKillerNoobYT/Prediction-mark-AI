'use strict';
const childProcess = require('node:child_process');
const path = require('node:path');

function codexEnvironment(source=process.env) {
  const allowed=new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','PROGRAMFILES','PROGRAMFILES(X86)','HOMEDRIVE','HOMEPATH']);
  return Object.fromEntries(Object.entries(source).filter(([name])=>allowed.has(name.toUpperCase())));
}
function sanitizeUsage(value, observedAt) {
  const window=v=>v===null||v===undefined?null:{usedPercent:v.usedPercent,windowDurationMins:v.windowDurationMins,resetsAt:v.resetsAt};
  const bucket=v=>({limitId:v?.limitId||null,primary:window(v?.primary),secondary:window(v?.secondary),
    individualLimit:v?.individualLimit?{remainingPercent:v.individualLimit.remainingPercent,resetsAt:v.individualLimit.resetsAt}:null,
    spendControlReached:v?.spendControlReached??null});
  const entries=Object.entries(value?.rateLimitsByLimitId||{});
  if(entries.length>16||entries.some(([id])=>! /^[a-zA-Z0-9_-]{1,100}$/.test(id)))throw Error('usage_invalid');
  return {observedAt,accountId:typeof value?.accountId==='string'&&value.accountId.length<=100?value.accountId:null,
    authType:'chatgpt',ordinaryUsageAllowed:value?.ordinaryUsageAllowed??null,
    rateLimits:bucket(value?.rateLimits),rateLimitsByLimitId:Object.fromEntries(entries.map(([id,v])=>[id,bucket(v)]))};
}
function readCodexUsage({command,spawn=childProcess.spawn,now=Date.now,timeoutMs=15000}={}) {
  if(!path.isAbsolute(command||'')||! /codex\.exe$/i.test(command))return Promise.reject(Error('codex_executable_unavailable'));
  return new Promise((resolve,reject)=>{
    let child,buffer='',bytes=0,settled=false;
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);child?.stdin?.end();child?.kill();error?reject(error):resolve(value);};
    const timer=setTimeout(()=>finish(Error('usage_timeout')),timeoutMs);timer.unref?.();
    const send=(id,method,params)=>child.stdin.write(JSON.stringify({id,method,params})+'\n');
    try{child=spawn(command,['-c','forced_login_method="chatgpt"','app-server','--stdio'],
      {stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false,env:codexEnvironment()});}
    catch{finish(Error('usage_process_unavailable'));return;}
    child.on('error',()=>finish(Error('usage_process_unavailable')));
    child.on('exit',()=>finish(Error('usage_process_ended')));
    child.stderr?.on('data',()=>{});
    child.stdin.on('error',()=>finish(Error('usage_process_unavailable')));
    child.stdout.on('data',chunk=>{
      bytes+=chunk.length;if(bytes>1048576){finish(Error('usage_response_too_large'));return;}
      buffer+=chunk.toString();let end;
      while(!settled&&(end=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,end);buffer=buffer.slice(end+1);let message;
        try{message=JSON.parse(line);}catch{finish(Error('usage_protocol_invalid'));return;}
        if(![1,2,3].includes(message.id))continue;
        if(message.error){finish(Error('usage_request_failed'));return;}
        if(message.id===1){child.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');send(2,'account/read',{refreshToken:false});}
        else if(message.id===2){
          if(message.result?.account?.type!=='chatgpt'){finish(Error('included_auth_unavailable'));return;}
          send(3,'account/rateLimits/read',{excludeResetCreditDetails:true,supportsLunaReserve:false});
        }else{
          try{finish(null,sanitizeUsage(message.result,new Date(now()).toISOString()));}
          catch{finish(Error('usage_invalid'));}
        }
      }
    });
    send(1,'initialize',{clientInfo:{name:'pmai_incident_preflight',version:'0.0.6'},capabilities:{experimentalApi:true}});
  });
}
module.exports={readCodexUsage,sanitizeUsage,codexEnvironment};
