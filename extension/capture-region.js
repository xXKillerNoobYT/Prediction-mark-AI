(function(root) {
  'use strict';
  const allowedTags = new Set(['SECTION','H2','P','DIV','SPAN','A','STRONG','EM','B','I','BR','UL','OL','LI','SMALL']);
  const normalized = value => (value || '').trim().replace(/\s+/g,' ');
  const overlaps = (a,b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  function inspectAbout(document, location, market, now, getStyle) {
    if (document.visibilityState !== 'visible' || location.origin !== 'https://robinhood.com'
      || !/^\/events\/[A-Za-z0-9-]+$/.test(location.pathname)
      || new URL(location.href).searchParams.get('source') === 'event_contract_position') throw Error('Current public event required');
    const headings = [...document.querySelectorAll('h2')].filter(node => normalized(node.innerText) === 'About' && node.getClientRects().length);
    if (headings.length !== 1) throw Error('One visible About section required');
    const section = headings[0].closest('section');
    if (!section) throw Error('Public About boundary unavailable');
    const title = normalized(document.querySelector('h1')?.innerText);
    const text = normalized(section.innerText);
    const terms = market.parseAbout(text,title,null);
    if (!terms || now < Date.parse(terms.window.start) || now >= Date.parse(terms.window.end)) throw Error('Current settlement terms unverified');
    // Only the two recognized public sentences may appear in the crop. Extra copy fails closed.
    const publicText = `About Will the price of Bitcoin be at or above the $${terms.threshold} target price? ${terms.condition}`;
    if (text !== publicText) throw Error('About contains unverified additional content');
    const rect = section.getBoundingClientRect();
    const view = document.defaultView;
    if (view.visualViewport && (view.visualViewport.scale !== 1 || view.visualViewport.offsetLeft !== 0 || view.visualViewport.offsetTop !== 0)) throw Error('Viewport scale unavailable');
    if (![rect.left,rect.top,rect.right,rect.bottom].every(Number.isFinite) || rect.left < 0 || rect.top < 0
      || rect.right > view.innerWidth || rect.bottom > view.innerHeight || rect.width < 100 || rect.height < 50) throw Error('Put the whole About section in view');
    const nodes = [...new Set([document.documentElement,document.body,...document.querySelectorAll('body *')])].filter(Boolean);
    for (const node of nodes) {
      const style = getStyle(node);
      if (style.display === 'none') continue;
      const inside = section.contains(node);
      const ancestor = node.contains(section);
      // Generated paint can leave its owner's bounds and ignore pointer hit-testing.
      for (const pseudo of ['::before','::after']) {
        const content = getStyle(node,pseudo).content;
        if (content && content !== 'none' && content !== 'normal') throw Error('Page has unverified generated content');
      }
      if (style.visibility === 'hidden') continue;
      if (!node.getClientRects().length) {
        if (!inside && !ancestor && normalized(node.innerText)) throw Error('Unbounded page text paint');
        continue;
      }
      const intersects = overlaps(rect,node.getBoundingClientRect());
      if (!inside && !ancestor && intersects) throw Error('About is covered by another element');
      if (!inside && !ancestor) {
        // Paint outside a box could conceal private text without geometric intersection.
        if (['textShadow','filter','backdropFilter'].some(key=>style[key] && style[key] !== 'none')
          || node.scrollWidth>node.clientWidth || node.scrollHeight>node.clientHeight) throw Error('Unbounded page text paint');
        continue;
      }
      if (inside && (!allowedTags.has(node.tagName) || node.isContentEditable
        || node.getAttribute('contenteditable') != null)) throw Error('About contains an unsafe element');
      if (style.position === 'fixed' || style.position === 'sticky' || Number(style.opacity) !== 1
        || ['backgroundImage','filter','backdropFilter','transform','perspective','clipPath','maskImage','textShadow']
          .some(key => style[key] && style[key] !== 'none')
        || (style.mixBlendMode && style.mixBlendMode !== 'normal')) throw Error('About paint cannot be isolated');
    }
    for (let y=rect.top+1; y<rect.bottom; y+=8) for (let x=rect.left+1; x<rect.right; x+=8) {
      const hit = document.elementFromPoint(x,y);
      if (!hit || !section.contains(hit)) throw Error('About is occluded');
    }
    return {roundKey:market.roundKey(terms.window,terms.threshold,location.href),sourceUrl:location.href,
      window:terms.window,rect:{left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom},
      viewport:{width:view.innerWidth,height:view.innerHeight,scrollX:view.scrollX,scrollY:view.scrollY},text};
  }
  const api = {inspectAbout};
  if (typeof module !== 'undefined') module.exports = api;
  if (!root.chrome?.runtime || !root.document) return;
  let epoch = 0;
  let prepared = null;
  const invalidate = () => { epoch++; };
  new MutationObserver(invalidate).observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
  for (const event of ['scroll','resize','blur','focus','pagehide','pageshow']) root.addEventListener(event,invalidate,true);
  document.addEventListener('visibilitychange',invalidate);
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if (sender.id !== chrome.runtime.id || message.type !== 'captureRegionProbe') return false;
    try {
      const value = inspectAbout(document,location,root.Market,Date.now(),root.getComputedStyle);
      const signature = JSON.stringify(value);
      if (message.phase === 'prepare') {
        prepared = {token:crypto.randomUUID(),epoch,signature,at:Date.now()};
      } else if (message.phase !== 'verify' || !prepared || prepared.token !== message.token
        || prepared.epoch !== epoch || prepared.signature !== signature || Date.now()-prepared.at > 3000) {
        prepared = null; throw Error('About changed during capture');
      }
      const token = prepared.token;
      if (message.phase === 'verify') prepared = null;
      const {text,...metadata} = value;
      reply({status:'verified',token,...metadata});
    } catch (error) {
      prepared = null;
      reply({status:'unavailable',reason:error.message});
    }
    return false;
  });
})(globalThis);
