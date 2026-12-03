const test=require('node:test');
const assert=require('node:assert/strict');
const {inspectAbout}=require('../extension/capture-region.js');
const {createCapture,cropPng}=require('../extension/capture-background.js');
const Market=require('../extension/market.js');

const at=Date.parse('2026-11-14T23:34:00Z');
const title='BTC 15 min · 6:30–6:45 PM EST';
const about="About Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
const sourceUrl='https://robinhood.com/events/capture-fixture';
const window={start:'2026-11-14T23:30:00.000Z',end:'2026-11-14T23:45:00.000Z'};
const roundKey=Market.roundKey(window,'63,713.28',sourceUrl);
const rect={left:20,top:100,right:520,bottom:400,width:500,height:300};

function dom(options={}) {
  function node(tag,rectValue,parent=null,text='') {
    const n={tagName:tag,innerText:text,parent,style:{display:'block',visibility:'visible',opacity:'1'},
      getClientRects(){return [this.getBoundingClientRect()];},getBoundingClientRect(){return rectValue;},
      getAttribute(){return null;},contains(other){for(let p=other;p;p=p.parent)if(p===this)return true;return false;},
      closest(){return section;}};
    return n;
  }
  const html=node('HTML',{left:0,top:0,right:1000,bottom:800});
  const body=node('BODY',{left:0,top:0,right:1000,bottom:800},html);
  const displayed=options.decimal?about.replace('63,713.28','100.2'):about;
  const section=node('SECTION',rect,body,displayed+(options.extra||''));
  const heading=node('H2',rect,section,'About');
  const paragraph=node(options.tag || 'P',rect,section,displayed.slice(6));
  Object.assign(paragraph.style,options.style);
  // Real `body *` excludes both page roots.
  const nodes=[section,heading,paragraph];
  if(options.externalPseudo || options.externalOverflow) {
    const external=node('DIV',{left:600,top:600,right:610,bottom:610},body,'Private account data');
    external.external=true;
    if(options.externalOverflow)Object.assign(external,{clientWidth:10,scrollWidth:200});
    nodes.push(external);
  }
  if(options.overlay) nodes.push(node('DIV',{left:30,top:110,right:300,bottom:160},body,'Private account data'));
  const document={documentElement:html,body,visibilityState:'visible',defaultView:{innerWidth:1000,innerHeight:options.shortViewport?200:800,scrollX:0,scrollY:0},
    querySelector(){return {innerText:title};},querySelectorAll(selector){return selector==='h2'?[heading]:nodes;},
    elementFromPoint(){return options.occluded?body:paragraph;}};
  const location=new URL(sourceUrl);location.search=options.query||'';
  return ()=>inspectAbout(document,location,Market,at,(n,pseudo)=>{
    if (pseudo && options.rootPseudo?.tag===n.tagName && options.rootPseudo.pseudo===pseudo) {
      return {content:'"Private account text"',position:'fixed',pointerEvents:'none'};
    }
    return pseudo?{content:(n.external&&options.externalPseudo)?'"private"':options.pseudo||'none'}:n.style;
  });
}

test('public event discovery and About capture agree on position and benign query sources',()=>{
  for(const query of ['?source=event_contract_position','?source=markets&source=event_contract_position','?s%6furce=event_contract_position']){
    assert.equal(Market.discoveryCandidate(sourceUrl+query,title),false);
    assert.throws(dom({query}),/Current public event required/);
  }
  assert.equal(Market.discoveryCandidate(sourceUrl+'?ref=markets',title),true);assert.equal(dom({query:'?ref=markets'})().roundKey,roundKey);
});

test('About crop boundary accepts exact public terms and rejects private overlays, extra text, controls and paint',()=>{
  const p=dom()();assert.equal(p.roundKey,roundKey);assert.equal(p.sourceUrl,sourceUrl);
  assert.match(dom({decimal:true})().roundKey,/100\.20$/);
  for(const options of [{overlay:true},{extra:' Account balance private'},{tag:'INPUT'},
    {tag:'IMG'},{tag:'CANVAS'},{style:{backgroundImage:'url(private.png)'}},{style:{position:'sticky'}},
    {style:{opacity:'.5'}},{pseudo:'"private text"'},{shortViewport:true},{occluded:true},{externalPseudo:true},{externalOverflow:true}]) {
    assert.throws(dom(options),/About|paint|view|generated/);
  }
});

test('page-root generated content is rejected even when it ignores pointer hit-testing',()=>{
  assert.equal(dom()().roundKey,roundKey);
  for (const tag of ['HTML','BODY']) for (const pseudo of ['::before','::after']) {
    assert.throws(dom({rootPseudo:{tag,pseudo}}),/generated content/,`${tag}${pseudo}`);
  }
});

function bridge(options={}) {
  const events={};let clock=at,uploads=[],captures=0,probes=0,crops=0,statusReads=0;
  const state={enabled:true,eventTabId:1,observation:{observedAt:new Date(at).toISOString(),sourceUrl,window,roundKey}};
  const identity={id:1,windowId:2,active:true,url:sourceUrl};
  const probe={status:'verified',token:'once',roundKey,sourceUrl,window,rect,viewport:{width:1000,height:800,scrollX:0,scrollY:0}};
  const register=name=>({addListener(fn){events[name]=fn;}});
  const chrome={storage:{local:{async get(){return state;}},onChanged:{addListener(fn){events.storage=fn;}}},
    tabs:{onActivated:register('activate'),onUpdated:register('update'),onRemoved:register('remove'),
      async get(){return identity;},async query(){return [identity];},async getZoom(){return 1;},
      async sendMessage(id,message){probes++;
        if(message.phase==='verify'&&options.afterProbe){state.enabled=false;events.storage({enabled:{newValue:false}},'local');}
        return message.phase==='verify'&&options.changed?{status:'unavailable'}:probe;},
      async captureVisibleTab(id,config){captures++;assert.equal(id,2);assert.equal(config.format,'png');
        if(options.switchBack)events.activate();if(options.stop)state.enabled=false;
        if(options.permission)throw Error('activeTab permission required');return 'FULL-PRIVATE-SCREENSHOT';}},
    windows:{onFocusChanged:register('focus'),async get(){return {focused:!options.unfocused};}}};
  const fetch=async(url,config)=>{
    if(url.endsWith('/provider/status')){statusReads++;return new Response(JSON.stringify({configured:true,running:!(options.providerStop&&statusReads>1),
      settings:{screenshotEnabled:!options.optedOut},screenshot:{requested:true,available:false,captureToken:options.restarted&&statusReads>1?'new-session-token-789':'capture-session-token-123'}}));}
    assert.ok(url.endsWith('/provider/image'));uploads.push(JSON.parse(config.body));
    if(options.inFlightStop){events.storage({enabled:{newValue:false}},'local');assert.equal(config.signal.aborted,true);}
    return new Response('{}');
  };
  const capture=createCapture(chrome,fetch,()=>clock,async full=>{crops++;assert.equal(full,'FULL-PRIVATE-SCREENSHOT');return 'CROPPED-PUBLIC-ABOUT';});
  return {capture,state,uploads,counts:()=>({captures,probes,crops}),advance(ms){clock+=ms;}};
}

test('capture bridge sends only locally cropped public bytes and enforces cooldown, active tab and pre/post stability',async()=>{
  const f=bridge();assert.equal((await f.capture.run()).status,'received');
  assert.equal(f.uploads[0].dataUrl,'CROPPED-PUBLIC-ABOUT');assert.equal(f.uploads[0].kind,'about-settlement-terms');
  assert.doesNotMatch(JSON.stringify(f.uploads),/FULL-PRIVATE/);
  assert.equal((await f.capture.run()).status,'unavailable');assert.equal(f.counts().captures,1);
  for(const option of ['switchBack','changed','stop','permission','unfocused','optedOut','afterProbe','providerStop','restarted']) {
    const rejected=bridge({[option]:true});assert.equal((await rejected.capture.run()).status,'unavailable',option);
    assert.equal(rejected.uploads.length,0,option);
  }
  const aborted=bridge({inFlightStop:true});assert.equal((await aborted.capture.run()).status,'unavailable');
});

test('real crop routine rounds inward, pads only blank pixels and rejects unknown scales or oversized output',async()=>{
  const draws=[],fills=[];let closed=0;
  const env={atob:v=>Buffer.from(v,'base64').toString('binary'),btoa:v=>Buffer.from(v,'binary').toString('base64'),Blob,
    async createImageBitmap(){return {width:1000,height:800,close(){closed++;}};},
    OffscreenCanvas:class{constructor(w,h){assert.equal(w,500);assert.equal(h,280);}getContext(){return {fillRect(...args){fills.push(args);},drawImage(...args){draws.push(args.slice(1));}};}async convertToBlob(){return new Blob(['cropped fixture']);}}};
  const p={viewport:{width:1000,height:800},rect:{left:20.1,top:100.1,right:521,bottom:301}};
  const value=await cropPng('data:image/png;base64,ZmFrZQ==',p,env);
  assert.match(value,/^data:image\/png;base64,/);assert.equal(closed,1);
  assert.deepEqual(draws[0],[21,101,500,200,0,0,500,200]);assert.deepEqual(fills[0],[0,0,500,280]);
  await assert.rejects(()=>cropPng('data:image/png;base64,ZmFrZQ==',{...p,viewport:{width:1000,height:700}},env),/scale/);
  await assert.rejects(()=>cropPng('data:image/png;base64,ZmFrZQ==',{...p,rect:{left:0,top:0,right:1025,bottom:300}},env),/dimensions/);
});
