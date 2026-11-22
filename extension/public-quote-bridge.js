(function(root){
  'use strict';
  function install(win,api,{now=Date.now}={}){
    const cache=api.createCache({now}),requests=new WeakMap(),limit=262144;
    const nativeFetch=win.fetch,prototype=win.XMLHttpRequest?.prototype,nativeOpen=prototype?.open,nativeSend=prototype?.send;
    let stopped=false,lastReplayAt=-Infinity;
    function emit(record){
      if(stopped)return;
      const clean=api.sanitizeRecord(record);if(!clean)return;
      cache.ingest(clean);
      win.postMessage({channel:api.CHANNEL,type:'record',record:clean},'https://robinhood.com');
    }
    function accept(request,body){
      if(stopped)return;
      for(const record of api.sanitizeResponse(request,body,new Date(now()).toISOString()))emit(record);
    }
    function replay(event){
      if(stopped||event.source!==win||event.origin!=='https://robinhood.com'||event.data?.channel!==api.CHANNEL||event.data.type!=='ready')return;
      if(now()-lastReplayAt<1000)return;lastReplayAt=now();
      for(const record of cache.records()){
        const clean=api.sanitizeRecord(record);
        if(clean)win.postMessage({channel:api.CHANNEL,type:'record',record:clean},'https://robinhood.com');
      }
    }
    async function readResponse(response,request){
      if(stopped||response.status!==200||response.url!==request.url)return;
      const copy=response.clone(),reader=copy.body?.getReader?.();
      let text='';
      if(reader){
        const decoder=new TextDecoder();let size=0;
        try{
          while(true){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;
            if(size>limit){await reader.cancel();return;}text+=decoder.decode(next.value,{stream:true});}
          text+=decoder.decode();
        }finally{reader.releaseLock();}
      }else{text=await copy.text();if(text.length>limit)return;}
      accept(request,JSON.parse(text));
    }
    function fetch(...args){
      const result=Reflect.apply(nativeFetch,this,args);
      try{
        const input=args[0],url=typeof input==='string'?input:input instanceof URL?input.href:input?.url;
        const request=api.classifyRequest(url,args[1]?.method||input?.method||'GET');
        if(request)void Promise.resolve(result).then(response=>readResponse(response,request)).catch(()=>{});
      }catch{}
      return result;
    }
    function open(method,url,...rest){
      const result=Reflect.apply(nativeOpen,this,[method,url,...rest]);
      try{requests.set(this,api.classifyRequest(typeof url==='string'?url:url instanceof URL?url.href:null,method));}catch{}
      return result;
    }
    function send(...args){
      const request=requests.get(this);
      if(request&&!stopped)this.addEventListener('loadend',()=>{
        try{
          if(stopped||this.status!==200||this.responseURL!==request.url)return;
          if(this.responseType==='json')accept(request,this.response);
          else if(this.responseType===''||this.responseType==='text'){
            const text=this.responseText;if(typeof text==='string'&&text.length<=limit)accept(request,JSON.parse(text));
          }
        }catch{}
      },{once:true});
      return Reflect.apply(nativeSend,this,args);
    }
    win.addEventListener('message',replay);
    if(typeof nativeFetch==='function')win.fetch=fetch;
    if(prototype&&typeof nativeOpen==='function'&&typeof nativeSend==='function'){prototype.open=open;prototype.send=send;}
    return {stop(){
      stopped=true;win.removeEventListener('message',replay);cache.clear();
      if(win.fetch===fetch)win.fetch=nativeFetch;
      if(prototype?.open===open)prototype.open=nativeOpen;
      if(prototype?.send===send)prototype.send=nativeSend;
    }};
  }
  if(typeof module!=='undefined'&&module.exports)module.exports={install};
  else if(root.PublicQuoteFeed&&root.location?.origin==='https://robinhood.com')install(root,root.PublicQuoteFeed);
})(globalThis);
