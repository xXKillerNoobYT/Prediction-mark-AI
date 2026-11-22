(function(root) {
  'use strict';
  const KIND = 'about-settlement-terms';
  async function cropPng(dataUrl, probe, env = root) {
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl) || dataUrl.length > 24*1024*1024) throw Error('Capture bitmap unavailable');
    const bytes = Uint8Array.from(env.atob(dataUrl.split(',')[1]),char=>char.charCodeAt(0));
    const bitmap = await env.createImageBitmap(new env.Blob([bytes],{type:'image/png'}));
    try {
      const sx=bitmap.width/probe.viewport.width, sy=bitmap.height/probe.viewport.height;
      if (!(sx>=.5 && sx<=4 && Math.abs(sx-sy)<.02)) throw Error('Capture scale mismatch');
      const left=Math.ceil(probe.rect.left*sx), top=Math.ceil(probe.rect.top*sy);
      const width=Math.floor(probe.rect.right*sx)-left, height=Math.floor(probe.rect.bottom*sy)-top;
      const outputWidth=Math.max(280,width), outputHeight=Math.max(280,height);
      if (width<1 || height<1 || outputWidth>1024 || outputHeight>1024) throw Error('About image dimensions unavailable');
      const canvas = new env.OffscreenCanvas(outputWidth,outputHeight);
      const context = canvas.getContext('2d',{alpha:false});
      if (!context) throw Error('Local crop unavailable');
      context.fillStyle='#111714';context.fillRect(0,0,outputWidth,outputHeight);
      context.drawImage(bitmap,left,top,width,height,0,0,width,height);
      const blob = await canvas.convertToBlob({type:'image/png'});
      if (blob.size>512*1024) throw Error('About image exceeds limit');
      const output=new Uint8Array(await blob.arrayBuffer());
      let binary='';for (const byte of output) binary+=String.fromCharCode(byte);
      return 'data:image/png;base64,'+env.btoa(binary);
    } finally { bitmap.close(); }
  }
  function createCapture(chrome, fetchImpl, now = Date.now, crop = cropPng) {
    let busy=false,lastAttempt=-Infinity,epoch=0,active=null,activeRound=null;
    function cancel() {epoch++;active?.abort();}
    for (const event of [chrome.tabs.onActivated,chrome.tabs.onUpdated,chrome.tabs.onRemoved,chrome.windows.onFocusChanged]) event?.addListener(cancel);
    chrome.storage.onChanged?.addListener((changes,area)=>{
      if (area!=='local') return;
      if (changes.enabled?.newValue===false || changes.eventTabId
        || (activeRound && changes.observation && changes.observation.newValue?.roundKey!==activeRound)) cancel();
    });
    async function current(expected) {
      const state=await chrome.storage.local.get(['enabled','eventTabId','observation']);
      const tab=await chrome.tabs.get(state.eventTabId);
      const active=await chrome.tabs.query({active:true,windowId:tab.windowId});
      const window=await chrome.windows.get(tab.windowId);
      const age=now()-Date.parse(state.observation?.observedAt);
      if (!state.enabled || !tab.active || active.length!==1 || active[0].id!==tab.id || !window.focused
        || !/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(tab.url || '')
        || tab.url!==state.observation?.sourceUrl || !(age>=0 && age<30000)
        || now()<Date.parse(state.observation.window?.start) || now()>=Date.parse(state.observation.window?.end)) throw Error('Active owned current event required');
      const zoom=await chrome.tabs.getZoom(tab.id);
      const identity={id:tab.id,windowId:tab.windowId,url:tab.url,roundKey:state.observation.roundKey,zoom};
      if (expected && JSON.stringify(identity)!==JSON.stringify(expected)) throw Error('Active event changed during capture');
      return identity;
    }
    async function run() {
      if (busy || now()-lastAttempt<15000) return {status:'unavailable',reason:'Capture cooldown or in flight'};
      busy=true;lastAttempt=now();
      const controller=new AbortController();active=controller;
      const timeout=setTimeout(()=>controller.abort(),3000);
      try {
        let captureToken=null;
        async function checkProvider() {
          const response=await fetchImpl('http://127.0.0.1:8765/provider/status',{cache:'no-store',signal:controller.signal});
          if (!response.ok) throw Error('Companion unavailable');
          const provider=await response.json();
          if (!provider.configured || !provider.running || !provider.settings?.screenshotEnabled
            || !provider.screenshot?.requested || provider.screenshot?.available) throw Error('Fallback not requested');
          const token=provider.screenshot.captureToken;
          if (typeof token!=='string' || token.length<16 || (captureToken && token!==captureToken)) throw Error('Capture session changed');
          captureToken=token;
        }
        await checkProvider();
        const before=await current();const generation=epoch;
        activeRound=before.roundKey;
        const probe=await chrome.tabs.sendMessage(before.id,{type:'captureRegionProbe',phase:'prepare'});
        if (probe?.status!=='verified') throw Error(probe?.reason || 'Public About boundary unavailable');
        if (probe.roundKey!==before.roundKey || probe.sourceUrl!==before.url) throw Error('About round differs');
        await current(before);
        if (epoch!==generation) throw Error('Browser changed during capture');
        const capturedAt=new Date(now()).toISOString();
        let full=await chrome.tabs.captureVisibleTab(before.windowId,{format:'png'});
        const dataUrl=await crop(full,probe);full=null;
        await current(before);
        const after=await chrome.tabs.sendMessage(before.id,{type:'captureRegionProbe',phase:'verify',token:probe.token});
        if (epoch!==generation || after?.status!=='verified' || JSON.stringify(after)!==JSON.stringify(probe)) throw Error('About changed during capture');
        await checkProvider();
        await current(before);
        if (epoch!==generation || controller.signal.aborted || now()-Date.parse(capturedAt)>=15000) throw Error('Capture session changed or expired');
        const uploaded=await fetchImpl('http://127.0.0.1:8765/provider/image',{method:'POST',
          headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
          body:JSON.stringify({dataUrl,capturedAt,roundKey:before.roundKey,sourceUrl:before.url,kind:KIND,captureToken}),signal:controller.signal});
        if (!uploaded.ok || controller.signal.aborted || epoch!==generation) throw Error('About image not accepted');
        return {status:'received',kind:KIND,capturedAt};
      } catch(error) { return {status:'unavailable',reason:error.message}; }
      finally {clearTimeout(timeout);busy=false;active=null;activeRound=null;}
    }
    return {run,cancel};
  }
  const api={cropPng,createCapture};
  if (typeof module!=='undefined') module.exports=api;
  root.PublicCapture=api;
})(globalThis);
