const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Market = require('../extension/market.js');
const CollectorPolicy = require('../extension/collector-policy.js');
const PublicRecords = require('../extension/public-records.js');

const about = "Will the price of Bitcoin be at or above the $63,713.28 target price at the end of the 15-minute window? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";

class Element {
  constructor(tag, value = '', children = []) {
    this.tagName = tag.toUpperCase();
    this.value = value;
    this.children = children;
    for (const child of children) child.parentElement = this;
  }
  get innerText() { return this.value || this.children.map(child => child.innerText).join(' '); }
  get textContent() { return this.innerText; }
  getClientRects() { return [1]; }
  contains(element) { return element === this || this.children.some(child => child.contains(element)); }
  closest(tag) {
    for (let node = this; node; node = node.parentElement) if (node.tagName.toLowerCase() === tag) return node;
    return null;
  }
  getAttribute() { return null; }
}

function hubLink(href,label='BTC',shown=true) {
  const link=new Element('a',label);link.href=href;
  if(!shown)link.getClientRects=()=>[];
  return link;
}

async function fixture(options = {}) {
  let now = options.now || Date.parse('2026-11-14T23:34:00Z');
  const label = new Element('div', '', [new Element('span', 'Yes'), new Element('span', '·'), new Element('span', '$TBD or above')]);
  const quote = new Element('div', '', [new Element('span', 'Bid 32¢'), new Element('span', '·'), new Element('span', 'Ask 33¢')]);
  const h1 = new Element('h1', options.title || 'BTC 15 min · 6:30–6:45 PM EST');
  const h2 = new Element('h2', 'About');
  let clicks = 0;
  const navigations=[];
  const control = new Element('button','View current event'); control.click=()=>{clicks++;};
  const spotQuote=new Element('span');spotQuote.getAttribute=name=>name==='aria-label'?options.spotPrice:null;
  const paragraph = new Element('p',options.about || about);
  const body = new Element('body', '', [h1, new Element('section', '', [label, quote]),
    new Element('section', '', [new Element('header', '', [h2]), paragraph]),...(options.dates||[]).map(value=>new Element('span',value)),...(options.currentControl?[control]:[])]);
  const nodes = [];
  function walk(node) { for (const child of node.children) { nodes.push(child); walk(child); } }
  walk(body);
  const messages = [];
  const apiCalls = [];
  let contentListener;
  const listeners = [];
  const state = {enabled:true, intervalSeconds:5,collectorCommandId:7,...options.state};
  let invalidated = null;
  let invalidatedSetAttempts = 0;
  const timers = new Map();
  let timerId = 0;
  const chrome = {
    storage:{
      local:{
        async get(keys) {
          apiCalls.push('get');
          if (invalidated === 'get') throw Error('Extension context invalidated.');
          return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, state[key]]));
        },
        async set(values) {
          apiCalls.push('set');
          if (invalidated === 'set') { invalidatedSetAttempts++; throw Error('Extension context invalidated.'); }
          const changes = {};
          for (const [key, value] of Object.entries(values)) {
            changes[key] = {newValue:value, oldValue:state[key]};
            state[key] = value;
          }
          for (const listener of listeners) listener(changes, 'local');
        },
      },
      onChanged:{addListener(listener) { listeners.push(listener); }},
    },
    runtime:{id:'fixture-extension',onMessage:{addListener(listener){contentListener=listener;}},async sendMessage(message) {
      apiCalls.push('sendMessage');
      if (message.type === 'checkTab') {
        if(options.beforeCheckTab)await options.beforeCheckTab(state,location);
        if(options.pauseBeforeAction && messages.some(value=>value.type==='collectorDiagnostics'))await chrome.storage.local.set({enabled:false});
        return options.owned!==false;
      }
      messages.push(message);
      if(message.type==='publicBtc'&&options.publicBtc)return options.publicBtc(message,state,location);
      return {status:'received'};
    }},
  };
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const initialUrl=new URL(options.url||'https://robinhood.com/events/fixture');
  const location = {origin:initialUrl.origin, pathname:initialUrl.pathname,search:initialUrl.search,
    href:initialUrl.href, assign(url){navigations.push(url);},reload() { throw Error('unexpected reload'); }};
  const context = {
    Market, CollectorPolicy, PublicRecords, PublicQuoteBridge:options.feed,PublicQuoteFeed:options.networkFeed,Acquisition:require('../extension/acquisition.js'),chrome, URL, Date:ClockDate, location,
    ...(options.manual ? {
      Ticket:{create:()=>({read:()=>({binding:{},ticket:{}}),write(){},owns:()=>false,isWriting:()=>false,
        observeCompletion:options.observeCompletion,cancelObservation:options.cancelObservation,dismissCompletion:options.dismissCompletion})},
      ...(options.orderController?{OrderController:{create:()=>options.orderController}}:{}),
      LiveSync:{create:()=>({status:()=>({kind:'PAUSED',generation:0}),setEnabled(){},inspect(){},pause:reason=>({kind:'PAUSED',reason})})},
    } : {}),
    document:{
      addEventListener(){},
      querySelector(selector) {
        if(options.readFault)throw Error('synthetic public read failed');
        if(selector==='h1')options.beforeTitleRead?.(state,location);
        return selector === 'h1' ? h1 : null;
      },
      querySelectorAll(selector) {
        if (selector === '[data-testid="PortfolioValue"] [aria-label]') return options.spotPrice?[spotQuote]:[];
        if (selector === 'a[href]') return options.hubLinks||[];
        if (selector === '[role="tab"]') return options.hubTabs||[];
        if (selector === 'body *') return nodes;
        if (selector === 'h2') return [h2];
        if (selector === 'button, a') return options.currentControl ? [control] : [];
        return [];
      },
    },
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, {callback, delay}); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/content.js'), 'utf8'), context);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  return {state, chrome, timers, messages, apiCalls, label, quote, flush,navigations,
    receive(message,reply,sender={id:'fixture-extension'}){return contentListener(message,sender,reply);},
    invalidate(target){invalidated=target;},invalidatedSetAttempts:()=>invalidatedSetAttempts,
    clicks:()=>clicks,
    round(title,text){h1.value=title;paragraph.value=text;},
    route(pathname){const url=new URL(pathname,location.origin);location.pathname=url.pathname;location.search=url.search;location.href=url.href;},
    collectNow(){return new Promise(resolve=>contentListener({type:'collectNow'},{id:'fixture-extension'},resolve));},
    capturePair(cycleId=1,extra={}){return new Promise(resolve=>contentListener({type:'capturePair',generation:'fixture',cycleId,expiresAt:now+4500,...extra},{id:'fixture-extension'},resolve));},
    identifyRole(){return new Promise(resolve=>{if(!contentListener({type:'identifyObserverRole',generation:'fixture',cycleId:7},{id:'fixture-extension'},resolve))resolve({status:'unsupported'});});},
    setNow(value) { now = value; },
    async fireTimer(advanceClock = true) {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      if (advanceClock) now += timer.delay;
      await timer.callback();
      await flush();
    },
  };
}

function feedResult(observation,now){
  const updatedAt=new Date(now-1000).toISOString(),receivedAt=new Date(now-500).toISOString(),readAt=new Date(now).toISOString();
  const instrumentId='22222222-2222-2222-2222-222222222222';
  return {status:'verified',exchangeContractId:instrumentId,
    sourceHealth:{lastReadAt:readAt,lastSourceUpdateAt:updatedAt,sourceStatus:'fresh'},
    evidence:{kind:'public-marketdata',eventId:'11111111-1111-1111-1111-111111111111',instrumentId,symbol:'KXBTC15M-SYNTHETIC',
      sourceUrl:observation.sourceUrl,roundKey:observation.roundKey,sourceUpdatedAt:updatedAt,receivedAt,domCorroboratedSide:'YES',domCorroboratedAt:readAt},
    pairs:[['YES',32,33],['NO',74,75]].map(([side,bid,ask])=>({side,bid,ask,threshold:observation.terms.threshold,condition:'or above',
      observedAt:updatedAt,provenance:'page-public-feed',thresholdProvenance:'About'}))};
}

test('failed current-event click reaches hub once and reports its public navigation attempt',async()=>{
  const cutoff=Date.parse('2026-11-14T23:45:00Z');
  const f=await fixture({now:cutoff,currentControl:true});
  f.setNow(cutoff+5000);await f.capturePair();assert.equal(f.clicks(),1);
  f.setNow(cutoff+30000);await f.capturePair(2);
  assert.deepEqual(f.navigations,['https://robinhood.com/prediction-markets']);
  const diagnostic=f.messages.filter(value=>value.type==='collectorDiagnostics').at(-1);
  assert.equal(diagnostic.attemptedAction,'FIND_CURRENT');
  assert.equal(diagnostic.sourceUrl,'https://robinhood.com/events/fixture');
  assert.equal(diagnostic.windowStart,'2026-11-14T23:30:00.000Z');
  assert.equal(diagnostic.windowEnd,'2026-11-14T23:45:00.000Z');
  f.setNow(cutoff+35000);await f.capturePair(3);
  assert.equal(f.navigations.length,1);assert.equal(f.clicks(),1);
});

test('an unchanged expired event advances to the hub after five seconds from the click, including late startup',async()=>{
  const cutoff=Date.parse('2026-11-14T23:45:00Z');
  for(const offset of [5000,27500,102000]){
    const clickedAt=cutoff+offset;
    const f=await fixture({now:clickedAt,currentControl:true,state:{jevRunning:false}});
    assert.equal(f.clicks(),1);
    f.setNow(clickedAt+4999);assert.equal((await f.capturePair()).status,'incomplete');
    assert.equal(f.state.collectorStatus,'verifying');assert.deepEqual(f.navigations,[]);
    f.setNow(clickedAt+5000);assert.equal((await f.capturePair(2)).status,'incomplete');
    assert.deepEqual(f.navigations,['https://robinhood.com/prediction-markets']);
    f.setNow(clickedAt+10000);await f.capturePair(3);
    assert.equal(f.clicks(),1);assert.equal(f.navigations.length,1);
    assert.equal(f.state.collectorRecovery.reloads,0);
  }
});

test('a late current-event click checks the result after five seconds even on a sixty-second polling interval',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:46:42Z'),currentControl:true,state:{intervalSeconds:60}});
  assert.equal(f.clicks(),1);
  await f.fireTimer();
  const diagnostic=f.messages.filter(m=>m.type==='collectorDiagnostics').at(-1);
  assert.equal(diagnostic.at,'2026-11-14T23:46:47.000Z');
  assert.equal(diagnostic.attemptedAction,'FIND_CURRENT');
  assert.equal(f.clicks(),1);
});

test('a hub return to the same expired event gets one bounded current-event retry while the session is stopped',async()=>{
  const cutoff=Date.parse('2026-11-14T23:45:00Z');
  const event='https://robinhood.com/events/fixture';
  const f=await fixture({now:cutoff,currentControl:true,state:{jevRunning:false},
    hubLinks:[hubLink(event,'BTC 15 min · 6:30–6:45 PM EST')]});
  f.setNow(cutoff+5000);await f.capturePair();assert.equal(f.clicks(),1);
  f.setNow(cutoff+30000);await f.capturePair(2);
  assert.deepEqual(f.navigations,['https://robinhood.com/prediction-markets']);
  f.route('/prediction-markets');f.setNow(cutoff+31000);await f.capturePair(3);
  f.setNow(cutoff+36000);await f.capturePair(4);
  assert.deepEqual(f.navigations,['https://robinhood.com/prediction-markets',event]);
  f.route('/events/fixture');f.setNow(cutoff+37000);await f.capturePair(5);
  f.setNow(cutoff+41999);await f.capturePair(6);assert.equal(f.clicks(),1);
  f.setNow(cutoff+42000);assert.equal((await f.capturePair(7)).status,'incomplete');
  assert.equal(f.clicks(),2);
  f.setNow(cutoff+47000);await f.capturePair(8);
  assert.equal(f.clicks(),2);assert.equal(f.navigations.length,2);
  f.round('BTC 15 min · 6:45–7:00 PM EST',about.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM'));
  f.setNow(cutoff+48000);const fresh=await f.capturePair(9);
  assert.equal(fresh.observation.window.start,'2026-11-14T23:45:00.000Z');
  assert.equal(f.state.collectorRecovery.cutoff,null);
});

test('a replacement document after a recovery reload retries only the matching expired event and preserves backoff',async()=>{
  const cutoff=Date.parse('2026-11-14T23:45:00Z');
  let reloads=0;
  const f=await fixture({now:cutoff+5000,currentControl:true,state:{jevRunning:false},
    beforeCheckTab(state,location){location.reload=()=>reloads++;}});
  assert.equal(f.clicks(),1);
  f.setNow(cutoff+30000);await f.capturePair();
  assert.deepEqual(f.navigations,['https://robinhood.com/prediction-markets']);
  f.setNow(cutoff+102000);await f.capturePair(2);assert.equal(reloads,1);
  f.setNow(cutoff+107000);await f.capturePair(3);
  assert.equal(f.clicks(),1);assert.equal(reloads,1);
  const state={jevRunning:false,collectorRecovery:f.state.collectorRecovery};
  const paused=await fixture({now:cutoff+108000,currentControl:true,state,
    beforeCheckTab(current){if(current.collectorStatus==='recovering')current.enabled=false;}});
  paused.setNow(cutoff+125000);await paused.capturePair();
  assert.equal(paused.clicks(),0);assert.equal(paused.state.enabled,false);
  assert.equal(paused.messages.filter(m=>m.type==='collectorDiagnostics').at(-1).plannedAction,'CLICK_CURRENT');
  for(const mismatch of [{url:'https://robinhood.com/events/other'},{about:about.replace('63,713.28','63,714.28')},
    {about:'Loading About'},{currentControl:false}]){
    const other=await fixture({now:cutoff+108000,currentControl:true,state,...mismatch});
    other.setNow(cutoff+125000);await other.capturePair();
    assert.equal(other.clicks(),0);assert.equal(other.navigations.length,0);
  }
  const replacement=await fixture({now:cutoff+108000,currentControl:true,state});
  replacement.setNow(cutoff+112999);await replacement.capturePair();assert.equal(replacement.clicks(),0);
  replacement.setNow(cutoff+125000);await replacement.capturePair(2);assert.equal(replacement.clicks(),1);
  const attempt=replacement.messages.filter(m=>m.type==='collectorDiagnostics').at(-1);
  assert.equal(attempt.phase,'closed_window');assert.equal(attempt.attemptedAction,'CLICK_CURRENT');
  assert.equal(attempt.recoveryAttemptCount,1);
  const again=await fixture({now:cutoff+126000,currentControl:true,state:replacement.state});
  again.setNow(cutoff+131000);await again.capturePair();
  assert.equal(again.clicks(),0);assert.equal(again.navigations.length,0);
  assert.equal(again.state.collectorRecovery.reloads,1);assert.equal(again.state.collectorRecovery.lastReloadAt,cutoff+102000);
});

test('public feed rejection and hub discovery diagnostics expose bounded reasons without replacing DOM quotes',async()=>{
  const f=await fixture({feed:{read:()=>({status:'unavailable',reason:'metadata_not_matched'})}});
  const capture=await f.capturePair();assert.equal(capture.observation.pairs[0].provenance,'visible-dom');
  const diagnostic=f.messages.filter(value=>value.type==='collectorDiagnostics').at(-1);
  assert.equal(diagnostic.publicFeedStatus,'unavailable');assert.equal(diagnostic.publicFeedReason,'metadata_not_matched');
  const now=Date.parse('2026-11-14T23:34:00Z');
  const hub=await fixture({now,url:'https://robinhood.com/prediction-markets',hubLinks:[hubLink('https://robinhood.com/events/fixture','BTC 15 min · 6:30–6:45 PM EST')]});
  hub.setNow(now+5000);await hub.capturePair();
  const found=hub.messages.filter(value=>value.type==='collectorDiagnostics').at(-1);
  assert.equal(found.phase,'hub');assert.equal(found.discoveryCandidateCount,1);
  assert.equal(found.attemptedAction,'FIND_CURRENT');assert.equal(found.publicFeedStatus,'not_checked');
  assert.equal(found.windowStart,null);assert.equal(found.windowEnd,null);
});

test('validated public feed supplies four independent actual quotes while preserving native selected side and original source time',async()=>{
  const f=await fixture({feed:{read:feedResult}}),captured=await f.capturePair();
  assert.equal(captured.status,'captured');assert.equal(captured.observation.selectedSide,'YES');
  assert.deepEqual(Array.from(captured.observation.pairs,pair=>[pair.side,pair.bid,pair.ask]),[['YES',32,33],['NO',74,75]]);
  assert.equal(captured.readAt,captured.observation.sourceHealth.lastReadAt);
  assert.equal(captured.observation.pairs[0].observedAt,'2026-11-14T23:33:59.000Z');
  assert.equal(captured.observation.sourceHealth.lastSourceUpdateAt,'2026-11-14T23:33:59.000Z');
  assert.equal(captured.observation.exchangeContractId,'22222222-2222-2222-2222-222222222222');
  const logged=PublicRecords.sanitize({type:'observation',at:captured.observation.observedAt,observation:captured.observation}).observation;
  assert.equal(logged.pairs[1].ask,75);assert.equal(logged.pairs[1].quoteEvidence.roundKey,logged.roundKey);
  assert.equal(f.messages.find(value=>value.type==='collectorDiagnostics').pairedQuoteCount,2);
});

test('actual public response sanitizer and cache feed the content capture and public log schema without renewing timestamps',async()=>{
  const Feed=require('../extension/public-quote-feed.js'),now=Date.parse('2026-11-14T23:34:00Z');
  const eventId='11111111-1111-1111-1111-111111111111',id='22222222-2222-2222-2222-222222222222',symbol='KXBTC15M-SYNTHETIC';
  const cache=Feed.createCache({now:()=>now,market:Market});
  const metadata={event:{id:eventId,name:'BTC 15 min · 6:30–6:45 PM EST',urlSlugs:['fixture'],longDescription:about,
    eventContracts:{'0':{id,eventId,symbol,displayShortName:'$63,713.28 or above',floorStrikeValue:'63713.28',openDate:'2026-11-14T23:30:00Z'}}}};
  const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'active',
    yes_bid_price:'0.32',yes_ask_price:'0.33',no_bid_price:'0.74',no_ask_price:'0.75',updated_at:'2026-11-14T23:33:59Z'}}]};
  for(const [url,body]of [['https://api.robinhood.com/prediction-markets/v1/events/'+eventId,metadata],
    ['https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+id,book]]){
    for(const value of Feed.sanitizeResponse(Feed.classifyRequest(url),body,new Date(now).toISOString()))cache.ingest(value);
  }
  const f=await fixture({feed:cache}),capture=await f.capturePair();
  const logged=PublicRecords.sanitize({type:'observation',at:capture.observation.observedAt,observation:capture.observation}).observation;
  assert.deepEqual(logged.pairs.map(value=>[value.side,value.bid,value.ask]),[['YES',32,33],['NO',74,75]]);
  assert.equal(logged.exchangeContractId,id);assert.equal(logged.pairs[1].quoteEvidence.sourceUpdatedAt,'2026-11-14T23:33:59.000Z');
  f.setNow(now+1000);const repeated=await f.capturePair(2);
  assert.equal(repeated.observation.pairs[1].observedAt,logged.pairs[1].observedAt);
  assert.equal(repeated.readAt,'2026-11-14T23:34:01.000Z');
  f.setNow(now+4000);const stale=await f.capturePair(3);
  assert.equal(stale.observation.pairs.length,1);assert.equal(stale.observation.pairs[0].provenance,'visible-dom');
});

test('background supplied public book binds fresh About identity without requiring ticket prices and never renews source age',async()=>{
  const Feed=require('../extension/public-quote-feed.js'),now=Date.parse('2026-11-14T23:34:00Z');
  const eventId='11111111-1111-1111-1111-111111111111',id='22222222-2222-2222-2222-222222222222',symbol='KXBTC15M-SYNTHETIC';
  const metadata={event:{id:eventId,name:'BTC 15 min · 6:30–6:45 PM EST',urlSlugs:['fixture'],longDescription:about,
    eventContracts:{'0':{id,eventId,symbol,displayShortName:'$63,713.28 or above',floorStrikeValue:'63713.28',openDate:'2026-11-14T23:30:00Z'}}}};
  const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'active',
    yes_bid_price:'0.32',yes_ask_price:'0.33',no_bid_price:'0.74',no_ask_price:'0.75',updated_at:'2026-11-14T23:33:59Z'}}]};
  const records=[];
  for(const [url,body]of [['https://api.robinhood.com/prediction-markets/v1/events/'+eventId,metadata],
    ['https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+id,book]]){
    records.push(...Feed.sanitizeResponse(Feed.classifyRequest(url),body,new Date(now-500).toISOString()));
  }
  const publicBook={status:'fresh',reason:null,records},f=await fixture({networkFeed:Feed});
  f.quote.value='Unavailable';f.quote.children=[];
  Object.defineProperty(f.label,'innerText',{configurable:true,get(){throw Error('ticket quote traversal must be skipped for verified network identity');}});
  const value=await f.capturePair(1,{publicBook}),o=value.observation;
  assert.equal(o.pairs.length,2);assert.equal(o.selectedSide,null);assert.equal(o.exchangeContractId,id);
  assert.ok(o.pairs.every(pair=>pair.provenance==='companion-public-book'));
  assert.equal(o.pairs[0].observedAt,'2026-11-14T23:33:59.000Z');
  assert.equal(o.pairs[0].quoteEvidence.identityVerifiedAt,new Date(now).toISOString());
  assert.equal(o.pairs[0].quoteEvidence.metadataReceivedAt,new Date(now-500).toISOString());
  f.setNow(now+1000);const repeated=await f.capturePair(2,{publicBook});
  assert.equal(repeated.observation.pairs[0].observedAt,o.pairs[0].observedAt);
  delete f.label.innerText;
  f.setNow(now+4000);const expired=await f.capturePair(3,{publicBook});assert.equal(expired.observation.pairs.length,0);
  const conflict=await fixture({networkFeed:Feed,dates:['November 15, 2026']});
  assert.notEqual((await conflict.capturePair(4,{publicBook})).observation?.pairs?.[0]?.provenance,'companion-public-book');
});

test('stale, mismatched or malformed feed evidence leaves direct DOM quotes intact',async()=>{
  for(const alter of [
    value=>({...value,status:'unavailable',reason:'stale'}),
    value=>({...value,evidence:{...value.evidence,sourceUrl:'https://robinhood.com/events/other'}}),
    value=>({...value,evidence:{...value.evidence,roundKey:'another-round'}}),
    value=>({...value,evidence:{...value.evidence,receivedAt:'2026-11-14T23:33:50Z'}}),
    value=>({...value,pairs:[value.pairs[0]]}),
  ]){
    const f=await fixture({feed:{read:(o,now)=>alter(feedResult(o,now))}}),capture=await f.capturePair();
    assert.equal(capture.observation.pairs.length,1);assert.equal(capture.observation.pairs[0].provenance,'visible-dom');
    assert.equal(capture.observation.pairs[0].ask,33);assert.equal(capture.observation.exchangeContractId,null);
    assert.equal(capture.observation.sourceHealth.sourceStatus,'unknown');
  }
});

test('a cached prior-round public book cannot supply the next quarter or retain its opposite side',async()=>{
  let original;
  const f=await fixture({feed:{read:(o,now)=>{original??=o;return feedResult(original,now);}}});
  const prior=(await f.capturePair()).observation;assert.equal(prior.pairs.length,2);
  f.route('/events/next-quarter');f.round('BTC 15 min · 6:45–7:00 PM EST',about.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM'));
  f.setNow(Date.parse('2026-11-14T23:45:06Z'));assert.equal((await f.capturePair(2)).status,'incomplete');
  f.setNow(Date.parse('2026-11-14T23:45:11Z'));const next=(await f.capturePair(3)).observation;
  assert.equal(next.pairs.length,1);assert.equal(next.pairs[0].provenance,'visible-dom');
  const merged=PublicRecords.mergeObservations(prior,next);assert.equal(merged.pairs.length,1);assert.equal(merged.exchangeContractId,null);
});

test('read-only identity verifies an unowned current event without navigation, publication or storage writes',async()=>{
  const f=await fixture({owned:false}),before=JSON.stringify(f.state),calls=f.apiCalls.length;
  const identity=await f.identifyRole();
  assert.equal(identity.status,'identified');assert.equal(identity.kind,'event');
  assert.equal(identity.sourceUrl,'https://robinhood.com/events/fixture');assert.equal(identity.generation,'fixture');assert.equal(identity.cycleId,7);
  assert.equal(identity.observation.terms.provenance,'About');assert.equal(identity.readAt,identity.observation.sourceHealth.lastReadAt);
  assert.equal(JSON.stringify(f.state),before);assert.deepEqual(f.apiCalls.slice(calls),['get','get']);
  assert.equal(f.messages.length,0);assert.equal(f.clicks(),0);assert.deepEqual(f.navigations,[]);
});

test('read-only identity verifies only the dedicated Bitcoin page with its visible public price',async()=>{
  const f=await fixture({owned:false,url:'https://robinhood.com/crypto/BTC?applink=synthetic',title:'Bitcoin',spotPrice:'$64,123.45'});
  const calls=f.apiCalls.length,before=JSON.stringify(f.state),identity=await f.identifyRole();
  assert.equal(identity.status,'identified');assert.equal(identity.kind,'spot');
  assert.equal(identity.sourceUrl,'https://robinhood.com/crypto/BTC');assert.equal(identity.spot.price,'$64,123.45');
  assert.equal(identity.spot.sourceStatus,'unknown');assert.equal(identity.spot.lastSourceUpdateAt,null);
  assert.equal(identity.readAt,identity.spot.lastReadAt);assert.equal(identity.readAt,identity.spot.observedAt);
  assert.equal(JSON.stringify(f.state),before);assert.deepEqual(f.apiCalls.slice(calls),['get','get']);
  assert.deepEqual(f.messages.map(value=>value.type),[]);assert.equal(f.clicks(),0);assert.deepEqual(f.navigations,[]);
});

test('identity rejects unrelated, incomplete, foreign and hub pages without actions',async()=>{
  for(const options of [
    {title:'Will Bitcoin reach a new high today?'},{about:'Settlement terms unavailable'},
    {url:'https://robinhood.com/crypto/BTC',title:'Ethereum',spotPrice:'$64,123.45'},
    {url:'https://robinhood.com/crypto/BTC',title:'Bitcoin'},
    {url:'https://other.example/events/fixture'},
    {url:'https://robinhood.com/prediction-markets',hubLinks:[hubLink('https://robinhood.com/prediction-markets?category=synthetic-btc')]},
  ]){
    const f=await fixture({owned:false,...options}),calls=f.apiCalls.length,before=JSON.stringify(f.state);
    assert.equal((await f.identifyRole()).status,'unavailable');
    assert.equal(JSON.stringify(f.state),before);assert.deepEqual(f.apiCalls.slice(calls),options.url?.startsWith('https://other.example')?['get']:['get','get']);
    assert.deepEqual(f.messages.map(value=>value.type),[]);assert.equal(f.clicks(),0);assert.deepEqual(f.navigations,[]);
  }
});

test('identity requires enabled state before and after reading and rejects changed routes and sessions',async()=>{
  const disabled=await fixture({owned:false,state:{enabled:false}}),before=disabled.apiCalls.length;
  assert.equal((await disabled.identifyRole()).status,'inactive');assert.deepEqual(disabled.apiCalls.slice(before),['get']);
  for(const [change,status]of [
    [f=>{f.state.enabled=false;},'inactive'],[f=>{f.state.collectorCommandId++;},'inactive'],
    [f=>f.route('/events/other'),'unavailable'],[f=>f.route('/events/fixture?view=changed'),'unavailable'],
  ]){
    const f=await fixture({owned:false}),get=f.chrome.storage.local.get;let reads=0;
    f.chrome.storage.local.get=async keys=>{if(++reads===2)change(f);return get(keys);};
    const calls=f.apiCalls.length;
    assert.equal((await f.identifyRole()).status,status);assert.deepEqual(f.apiCalls.slice(calls),['get','get']);
    assert.equal(f.messages.length,0);assert.equal(f.clicks(),0);assert.equal(f.navigations.length,0);
  }
});

test('expired identity is recovery-only and existing catch-up verifies a fresh destination before publication',async()=>{
  let owned=false;
  const f=await fixture({owned:false,now:Date.parse('2026-11-14T23:45:05Z'),currentControl:true});
  const calls=f.apiCalls.length,identity=await f.identifyRole();
  assert.equal(identity.status,'identified');assert.equal(identity.recoveryOnly,true);assert.equal(identity.observation.pairs.length,0);
  assert.equal(identity.observation.sourceHealth.sourceStatus,'missing');assert.equal(identity.observation.terms.provenance,'About');
  assert.equal(f.clicks(),0);assert.equal(f.messages.length,0);assert.deepEqual(f.apiCalls.slice(calls),['get','get']);
  const send=f.chrome.runtime.sendMessage;f.chrome.runtime.sendMessage=message=>message.type==='checkTab'?Promise.resolve(owned):send(message);
  owned=true;await f.capturePair();assert.equal(f.clicks(),1);
  assert.equal(f.messages.some(value=>value.type==='observation'),false);
  f.round('BTC 15 min · 6:45–7:00 PM EST',about.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM'));
  f.setNow(Date.parse('2026-11-14T23:45:06Z'));assert.equal((await f.capturePair(2)).status,'incomplete');
  f.setNow(Date.parse('2026-11-14T23:45:10Z'));const current=await f.capturePair(3);
  assert.equal(current.status,'captured');assert.equal(current.observation.window.start,'2026-11-14T23:45:00.000Z');
  assert.equal((await f.identifyRole()).recoveryOnly,undefined);
});

test('identity rejects foreign senders and handles read or reply faults without storage writes',async()=>{
  const f=await fixture({owned:false}),request={type:'identifyObserverRole',generation:'fixture',cycleId:7},calls=f.apiCalls.length;
  assert.equal(f.receive(request,()=>assert.fail('foreign reply'),{id:'another-extension'}),false);
  assert.deepEqual(f.apiCalls.slice(calls),[]);
  f.receive(request,()=>{throw Error('synthetic reply failure');});await f.flush();
  f.receive(request,()=>Promise.reject(Error('synthetic rejected reply')));await f.flush();
  assert.ok(f.apiCalls.slice(calls).every(value=>value==='get'));assert.equal(f.messages.length,0);
  const fault=await fixture({owned:false,readFault:true}),faultCalls=fault.apiCalls.length;
  assert.equal((await fault.identifyRole()).status,'unavailable');assert.deepEqual(fault.apiCalls.slice(faultCalls),['get']);
  const invalid=await fixture({owned:false}),invalidCalls=invalid.apiCalls.length;invalid.invalidate('get');
  assert.equal((await invalid.identifyRole()).status,'context_invalidated');assert.deepEqual(invalid.apiCalls.slice(invalidCalls),['get']);
});

test('actual collector reads nested selected quotes and derives a missing date from About', async () => {
  const f = await fixture();
  const observation = f.messages.find(message => message.type === 'observation').observation;
  assert.equal(observation.window.start, '2026-11-14T23:30:00.000Z');
  assert.equal(observation.terms.provenance, 'About');
  assert.equal(observation.pairs[0].side, 'YES');
  assert.equal(observation.pairs[0].ask, 33);
  assert.equal(observation.pairs[0].threshold, '63,713.28');
  assert.equal(observation.pairs[0].thresholdProvenance, 'About');
  assert.match(observation.roundKey, /23:30:00/);
  assert.equal(f.timers.size, 1);

  f.label.children[0].value = 'No';
  f.quote.children[0].value = 'Bid 65¢';
  f.quote.children[2].value = 'Ask 66¢';
  await f.fireTimer();
  const observations = f.messages.filter(message => message.type === 'observation');
  assert.equal(observations[0].observation.pairs[0].side, 'YES');
  assert.equal(observations[1].observation.pairs[0].side, 'NO');
  assert.equal(observations[1].observation.pairs[0].ask, 66);
});

test('interval changes use one timer, burst overrides sixty seconds, and stop clears it', async () => {
  const f = await fixture();
  await f.chrome.storage.local.set({intervalSeconds:60});
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 60000);
  f.setNow(Date.parse('2026-11-14T23:44:30Z'));
  await f.fireTimer(false);
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 1000);
  await f.chrome.storage.local.set({enabled:false});
  assert.equal(f.timers.size, 0);
});

test('visible-panel content requests coalesce with the page timer and respect Stop',async()=>{
  const f=await fixture();
  assert.equal((await f.collectNow()).status,'coalesced');
  assert.equal(f.messages.filter(message=>message.type==='observation').length,1);
  f.setNow(Date.parse('2026-11-14T23:34:05Z'));
  await f.collectNow();
  assert.equal(f.messages.filter(message=>message.type==='observation').length,2);
  assert.equal(f.timers.size,1);
  await f.chrome.storage.local.set({enabled:false});
  f.setNow(Date.parse('2026-11-14T23:34:10Z'));
  assert.equal((await f.collectNow()).status,'inactive');
  assert.equal(f.timers.size,0);
});

test('a shorter interval triggers an overdue scan immediately without waiting for the old sixty seconds',async()=>{
  const f=await fixture();
  await f.chrome.storage.local.set({intervalSeconds:60});
  f.setNow(Date.parse('2026-11-14T23:34:06Z'));
  await f.chrome.storage.local.set({intervalSeconds:5});
  await f.flush();
  assert.equal(f.messages.filter(message=>message.type==='observation').length,2);
  assert.equal(f.timers.size,1);
});

test('an expired BTC check clicks the observed current-event control once and verifies the new window',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:45:00Z'),currentControl:true});
  assert.equal(f.clicks(),0);assert.equal(f.state.collectorStatus,'boundary_wait');
  f.setNow(Date.parse('2026-11-14T23:45:05Z'));await f.collectNow();
  assert.equal(f.clicks(),1);
  assert.equal(f.state.collectorRecovery.controlAttempted,true);
  f.setNow(Date.parse('2026-11-14T23:45:06Z'));await f.collectNow();
  assert.equal(f.clicks(),1);
  f.round('BTC 15 min · 6:45–7:00 PM EST',about.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM'));
  f.setNow(Date.parse('2026-11-14T23:45:07Z'));await f.collectNow();
  assert.equal(f.state.collectorStatus,'verifying');
  assert.equal(f.messages.some(message=>message.type==='observation'),false);
  f.setNow(Date.parse('2026-11-14T23:45:10Z'));await f.collectNow();
  assert.equal(f.state.collectorRecovery.cutoff,null);
  assert.equal(f.state.collectorStatus,'observing');
  assert.equal(f.messages.filter(message=>message.type==='observation').at(-1).observation.window.start,'2026-11-14T23:45:00.000Z');
});

test('resuming observations scans immediately even when the previous interval is sixty seconds',async()=>{
  const f=await fixture();
  await f.chrome.storage.local.set({intervalSeconds:60,enabled:false});
  f.setNow(Date.parse('2026-11-14T23:34:01Z'));
  await f.chrome.storage.local.set({enabled:true});await f.flush();
  assert.equal(f.messages.filter(message=>message.type==='observation').length,2);
  assert.equal(f.timers.size,1);assert.equal([...f.timers.values()][0].delay,60000);
});

test('resume on an expired page without a current-event control never publishes its old readings',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:45:01Z')});
  assert.equal(f.messages.filter(message=>message.type==='observation').length,0);
  assert.equal(f.state.collectorRecovery.reloads,0);assert.equal(f.timers.size,1);
});

test('resume accepts an already-current BTC page promptly and binds its reading to the activation',async()=>{
  const f=await fixture();const readings=f.messages.filter(message=>message.type==='observation');
  assert.equal(readings.length,1);assert.equal(readings[0].collectorCommandId,7);
  assert.equal(f.clicks(),0);assert.equal(f.state.collectorRecovery.reloads,0);
});

test('pause during rollover discovery prevents the current-event click and leaves no timer',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:45:01Z'),currentControl:true,pauseBeforeAction:true});
  assert.equal(f.clicks(),0);assert.equal(f.messages.filter(message=>message.type==='observation').length,0);
  assert.equal(f.timers.size,0);
});

test('a newer collector command resumes an expired page with a fresh bounded public recovery',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:45:01Z'),currentControl:true,state:{collectorRecovery:{
    startedAt:0,lastProgressAt:0,reloads:3,lastReloadAt:1,controlAttempted:true,controlCommandId:6,cutoff:Date.parse('2026-11-14T23:45:00Z')}}});
  assert.equal(f.clicks(),0);assert.equal(f.state.collectorRecovery.reloads,0);
  f.setNow(Date.parse('2026-11-14T23:45:02Z'));await f.collectNow();
  assert.equal(f.clicks(),0);assert.equal(f.state.collectorRecovery.reloads,0);
  f.setNow(Date.parse('2026-11-14T23:45:05Z'));await f.collectNow();
  assert.equal(f.clicks(),0);
  f.setNow(Date.parse('2026-11-14T23:45:06Z'));await f.collectNow();
  assert.equal(f.clicks(),1);assert.equal(f.state.collectorRecovery.collectorCommandId,7);
});

test('midnight rollover accepts exact About dates with either verified boundary date and rejects a conflicting date',async()=>{
  const midnight=about.replace('6:45 PM EST on Nov 14','12:00 AM EST on Nov 15').replace('6:30 PM EST on November 14','11:45 PM EST on November 14');
  for(const dates of [[],['November 14, 2026'],['November 15, 2026'],['November 14, 2026','November 15, 2026'],['November 16, 2026']]) {
    const f=await fixture({now:Date.parse('2026-11-15T04:50:00Z'),title:'BTC 15 min · 11:45–12:00 AM EST',about:midnight,dates});
    const readings=f.messages.filter(message=>message.type==='observation');
    if(dates.includes('November 16, 2026'))assert.equal(readings.length,0);
    else {assert.equal(readings.length,1);assert.equal(readings[0].observation.window.end,'2026-11-15T05:00:00.000Z');}
  }
});

test('rollover replaces the old round with a verified one-decimal threshold without carrying the opposite quote',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:45:05Z'),currentControl:true});assert.equal(f.clicks(),1);
  f.round('BTC 15 min · 6:45–7:00 PM EST',about.replace('63,713.28','100.2').replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM'));
  f.setNow(Date.parse('2026-11-14T23:45:10Z'));await f.collectNow();
  const o=f.messages.filter(m=>m.type==='observation').at(-1).observation;
  assert.equal(o.terms.threshold,'100.20');assert.equal(o.pairs[0].threshold,'100.20');assert.equal(o.pairs.length,1);
  assert.equal(o.window.start,'2026-11-14T23:45:00.000Z');
});

test('invalidated extension storage get/set stops the old collector without a rescheduled loop',async()=>{
  for(const target of ['get','set']){
    const f=await fixture();assert.equal(f.timers.size,1);
    f.invalidate(target);await f.fireTimer();
    assert.equal(f.timers.size,0);
    assert.equal((await f.collectNow()).status,'context_invalidated');
    assert.equal(f.invalidatedSetAttempts(),target==='get'?0:1);
  }
});

test('initial invalidated storage rejection is handled without further Chrome API calls',async()=>{
  let gets=0,sets=0,timers=0;
  const chrome={storage:{local:{async get(){gets++;throw Error('Extension context invalidated.');},async set(){sets++;throw Error('Extension context invalidated.');}},onChanged:{addListener(){}}},
    runtime:{id:'old',onMessage:{addListener(){}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/content.js'),'utf8'),{
    chrome,Market,CollectorPolicy,Date,URL,document:{},location:{},
    setTimeout(){timers++;return 1;},clearTimeout(){},
  });
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(gets,1);assert.equal(sets,0);assert.equal(timers,0);
});

test('invalidated asynchronous replies stop collection and do not retry or reject unhandled',async t=>{
  for(const type of ['capturePair','catchUp','collectNow','privateTicket']){
    for(const failedRead of [false,true])await t.test(type+(failedRead?' after failed read':''),async()=>{
      const f=await fixture({manual:true});
      f.setNow(Date.parse('2026-11-14T23:34:05Z'));
      if(failedRead)f.invalidate('get');
      let replies=0;
      f.receive({type,generation:'fixture',cycleId:1,event:'READ',expiresAt:Date.parse('2026-11-14T23:35:00Z')},()=>{
        replies++;throw Error('Extension context invalidated.');
      });
      await f.flush();
      assert.equal(replies,1);
      assert.equal(f.timers.size,0);
      const calls=f.apiCalls.length;
      const stopped=await new Promise(resolve=>f.receive({type:'capturePair',generation:'fixture',cycleId:2},resolve));
      assert.equal(stopped.status,'context_invalidated');
      assert.equal(f.apiCalls.length,calls,'a terminated context must not call Chrome again');
      assert.equal(f.timers.size,0);
    });
  }
});

test('only the originating live COMMIT can receive a bounded worker dismissal request',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  let submissions=0,dismissals=0;
  const order={kind:'UNKNOWN',review:{id:'review'},nativeOutcome:{donePending:true}};
  const f=await fixture({manual:true,now,state:{jevRunning:true,safetyState:'healthy'},
    orderController:{async submit(){submissions++;return order;},status:()=>order,reconcile:()=>({...order,snapshot:{binding:{}}}),pause(){order.paused=true;}},
    async dismissCompletion(proof,check){assert.equal(check(),true);dismissals++;return true;}});
  const request=message=>new Promise(resolve=>f.receive(message,resolve));
  const ack={type:'dismissOwnedCompletion',tabId:1,expiresAt:now+400,proof:{generation:8,observedAt:now,reviewId:'review'}};
  const commit={type:'privateTicket',event:'COMMIT',tabId:1,commandId:8,reviewId:'review',expiresAt:now+800};
  assert.equal((await request(ack)).dismissed,false);
  const pending=request(commit);
  assert.equal((await request(ack)).dismissed,false);
  await pending;
  assert.equal(f.receive(ack,()=>assert.fail(),{id:'fixture-extension',tab:{id:2}}),false);
  for(const invalid of [{tabId:2},{proof:{...ack.proof,generation:7}},{proof:{...ack.proof,reviewId:'other'}},{expiresAt:now}])
    assert.equal((await request({...ack,...invalid})).dismissed,false);
  assert.equal((await request(ack)).dismissed,true);
  await request({type:'privateTicket',event:'PAUSE',commandId:9});
  assert.equal((await request(ack)).dismissed,false);
  assert.equal(dismissals,1);assert.equal(submissions,1);
});

test('manual pause replies remain synchronous and invalidation stops collection',async()=>{
  const f=await fixture({manual:true});let replies=0;
  const retained=f.receive({type:'privateTicket',event:'PAUSE',commandId:1},value=>{
    replies++;assert.equal(value.status.kind,'PAUSED');throw Error('Extension context invalidated.');
  });
  assert.equal(retained,false);
  assert.equal(replies,1);
  await f.flush();
  assert.equal(f.timers.size,0);
});

test('a rejected reply promise also terminates the invalidated collector',async()=>{
  const f=await fixture();
  f.receive({type:'capturePair',generation:'fixture',cycleId:1},()=>Promise.reject(Error('Extension context invalidated.')));
  await f.flush();
  assert.equal(f.timers.size,0);
  assert.equal((await f.collectNow()).status,'context_invalidated');
});

test('ordinary reply failures keep the existing unavailable report without retrying the reply',async()=>{
  const f=await fixture();let replies=0;
  f.receive({type:'capturePair',generation:'fixture',cycleId:1},()=>{replies++;throw Error('Synthetic reply failure');});
  await f.flush();
  assert.equal(replies,1);
  assert.equal(f.state.collectorStatus,'Observation unavailable');
  assert.equal(f.timers.size,1);
});

test('paired capture returns public data without a record roundtrip and never renews unchanged source evidence',async()=>{
  const f=await fixture();
  const first=await f.capturePair();
  assert.equal(first.status,'captured');assert.equal(first.kind,'event');assert.equal(first.generation,'fixture');
  assert.equal(first.readAt,first.observation.sourceHealth.lastReadAt);
  assert.equal(first.observation.sourceHealth.sourceStatus,'unknown');
  assert.equal(f.messages.filter(message=>message.type==='observation').length,1);
  f.quote.children[0].value='Bid 33¢';f.quote.children[2].value='Ask 34¢';
  f.setNow(Date.parse('2026-11-14T23:34:01Z'));
  const changed=await f.capturePair(2);
  assert.equal(changed.observation.sourceHealth.sourceStatus,'fresh');
  assert.equal(changed.observation.sourceHealth.lastSourceUpdateAt,'2026-11-14T23:34:01.000Z');
  f.setNow(Date.parse('2026-11-14T23:34:06Z'));
  const repeated=await f.capturePair(3);
  assert.equal(repeated.observation.sourceHealth.sourceStatus,'stale');
  assert.equal(repeated.observation.sourceHealth.lastSourceUpdateAt,'2026-11-14T23:34:01.000Z');
  assert.equal(repeated.observation.sourceHealth.lastReadAt,'2026-11-14T23:34:06.000Z');
  assert.equal(f.messages.filter(message=>message.type==='observation').length,1);
});

test('switching to a previously unseen quote side is not evidence of a live price update',async()=>{
  const f=await fixture();
  f.label.children[0].value='No';f.quote.children[0].value='Bid 65¢';f.quote.children[2].value='Ask 66¢';
  f.setNow(Date.parse('2026-11-14T23:34:01Z'));
  const firstNo=await f.capturePair();
  assert.equal(firstNo.observation.sourceHealth.sourceStatus,'unknown');
  f.quote.children[0].value='Bid 66¢';f.quote.children[2].value='Ask 67¢';
  f.setNow(Date.parse('2026-11-14T23:34:02Z'));
  assert.equal((await f.capturePair(2)).observation.sourceHealth.sourceStatus,'fresh');
});

test('paired polls do not leave a healthy current round when its quote and title temporarily disappear before cutoff',async()=>{
  const f=await fixture();
  f.setNow(Date.parse('2026-11-14T23:44:00Z'));await f.capturePair();
  f.quote.value='Loading quote';f.setNow(Date.parse('2026-11-14T23:44:18Z'));
  const missing=await f.capturePair(2);
  assert.equal(missing.observation.pairs.length,0);assert.equal(missing.observation.sourceHealth.sourceStatus,'missing');
  assert.equal(f.navigations.length,0);assert.equal(f.state.collectorRecovery.reloads,0);
  assert.equal(f.state.collectorRecovery.hubAttempted,false);
  f.round('Loading event',about);f.setNow(Date.parse('2026-11-14T23:44:19Z'));
  assert.equal((await f.capturePair(3)).status,'incomplete');assert.equal(f.navigations.length,0);
  assert.equal(f.state.collectorReadyCommandId,null);
  f.quote.value='';f.round('BTC 15 min · 6:30–6:45 PM EST',about);f.setNow(Date.parse('2026-11-14T23:44:20Z'));
  const resumed=await f.capturePair(4);
  assert.equal(resumed.status,'captured');assert.equal(resumed.observation.sourceHealth.sourceStatus,'unknown');
  assert.equal(f.navigations.length,0);assert.equal(f.state.collectorRecovery.reloads,0);
});

test('an old cutoff does not divert a new document during its five-second hydration grace',async()=>{
  const now=Date.parse('2026-11-14T23:48:00Z'),cutoff=Date.parse('2026-11-14T23:45:00Z');
  const f=await fixture({now,title:'Loading event',state:{collectorRecovery:{startedAt:cutoff,lastProgressAt:cutoff,
    windowEnd:cutoff,cutoff,reloads:2,lastReloadAt:cutoff,controlAttempted:true,hubAttempted:false}}});
  assert.equal(f.state.collectorStatus,'verifying');assert.equal(f.navigations.length,0);
  f.setNow(now+4999);assert.equal((await f.capturePair()).status,'incomplete');assert.equal(f.navigations.length,0);
  f.setNow(now+5000);await f.capturePair(2);
  assert.deepEqual(f.navigations,['https://robinhood.com/prediction-markets']);
  assert.equal(f.state.collectorRecovery.reloads,2);
  f.setNow(now+6000);await f.capturePair(3);assert.equal(f.navigations.length,1);
});

test('a replacement event document waits five seconds before even reading a usable book',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),cutoff=Date.parse('2026-11-14T23:30:00Z');
  let checks=0;
  const f=await fixture({now,feed:{read(o,time){checks++;return feedResult(o,time);}},
    state:{collectorRecovery:{startedAt:cutoff,lastProgressAt:cutoff,windowEnd:cutoff,cutoff,reloads:1,hubAttempted:true}}});
  assert.equal(checks,0);
  f.setNow(now+4999);
  assert.equal((await f.identifyRole()).status,'unavailable');
  assert.equal((await f.capturePair()).status,'incomplete');
  assert.equal(checks,0);
  f.setNow(now+5000);
  assert.equal((await f.capturePair(2)).status,'captured');
  assert.equal(checks,1);
  assert.equal(f.state.collectorRecovery.reloads,0);
});

test('a late current-event click waits for navigation and accepts a verified destination without a hub detour',async()=>{
  const now=Date.parse('2026-11-14T23:48:00Z');
  const f=await fixture({now,currentControl:true});assert.equal(f.clicks(),1);
  f.setNow(now+1000);await f.capturePair();
  assert.equal(f.state.collectorStatus,'verifying');assert.equal(f.clicks(),1);assert.equal(f.navigations.length,0);
  f.route('/events/fixture-next');f.round('Loading event',about);f.setNow(now+2000);await f.capturePair(2);
  assert.equal(f.state.collectorStatus,'verifying');assert.equal(f.navigations.length,0);
  f.round('BTC 15 min · 6:45–7:00 PM EST',about.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM'));
  f.setNow(now+6999);assert.equal((await f.capturePair(3)).status,'incomplete');
  assert.equal(f.state.collectorStatus,'verifying');
  f.setNow(now+7000);const ready=await f.capturePair(4);
  assert.equal(ready.status,'captured');assert.equal(f.state.collectorStatus,'observing');
  assert.equal(f.state.collectorRecovery.cutoff,null);assert.equal(f.navigations.length,0);
});

test('hub discovery follows one observed BTC category then the event after query-route hydration',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),category='https://robinhood.com/prediction-markets?category=synthetic-btc';
  const links=[hubLink(category)],f=await fixture({url:'https://robinhood.com/prediction-markets?category=synthetic-other',hubLinks:links});
  assert.equal(f.navigations.length,0);
  f.setNow(now+5000);const hub=await f.capturePair();
  assert.deepEqual(f.navigations,[category]);assert.equal(f.state.collectorRecovery.hubCategoryAttempted,true);
  assert.equal(hub.status,'incomplete');assert.equal(hub.sourceUrl,'https://robinhood.com/prediction-markets');
  f.route(category);links.push(hubLink('https://robinhood.com/events/fixture?view=synthetic','BTC 15 min · 6:30–6:45 PM EST'));
  f.setNow(now+6000);await f.capturePair(2);
  assert.equal(f.state.collectorStatus,'verifying');assert.equal(f.navigations.length,1);
  f.setNow(now+10999);await f.capturePair(3);assert.equal(f.navigations.length,1);
  f.setNow(now+11000);await f.capturePair(4);assert.equal(f.navigations[1],links[1].href);
  f.route(links[1].href);f.setNow(now+12000);assert.equal((await f.capturePair(5)).status,'incomplete');
  f.setNow(now+17000);const event=await f.capturePair(6);
  assert.equal(event.status,'captured');assert.equal(event.sourceUrl,'https://robinhood.com/events/fixture');
  assert.equal(event.observation.sourceUrl,event.sourceUrl);
  assert.equal(event.generation,'fixture');assert.equal(event.cycleId,6);
});

test('hub category attempts survive redirects and reloads without resetting the reload budget',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),category='https://robinhood.com/prediction-markets?category=synthetic-btc';
  const recovery={startedAt:now,lastProgressAt:now,lastNow:now,reloads:2,lastReloadAt:now,cutoff:null,windowEnd:null};
  const f=await fixture({url:'https://robinhood.com/prediction-markets?category=synthetic-other',hubLinks:[hubLink(category)],state:{collectorRecovery:recovery}});
  f.setNow(now+5000);await f.capturePair();assert.equal(f.navigations.length,1);
  f.route(category);f.setNow(now+6000);await f.capturePair(2);
  f.route('/prediction-markets?category=synthetic-other');f.setNow(now+7000);await f.capturePair(3);
  f.setNow(now+12000);await f.capturePair(4);assert.equal(f.navigations.length,1);
  assert.equal(f.state.collectorRecovery.reloads,2);
  const reloaded=await fixture({now:now+13000,url:'https://robinhood.com/prediction-markets?category=synthetic-other',hubLinks:[hubLink(category)],state:{collectorRecovery:f.state.collectorRecovery}});
  reloaded.setNow(now+18000);await reloaded.capturePair();
  assert.equal(reloaded.navigations.length,0);assert.equal(reloaded.state.collectorRecovery.reloads,2);
});

test('a changed sole hub candidate can recover an ineffective navigation without repeating an unchanged destination',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),hub='https://robinhood.com/prediction-markets';
  const link=hubLink('https://robinhood.com/events/fixture-old','BTC 15 min · 6:15–6:30 PM EST');
  const f=await fixture({now,url:hub,hubLinks:[link]});
  f.setNow(now+5000);await f.capturePair(1);assert.deepEqual(f.navigations,[link.href]);
  f.setNow(now+10000);await f.capturePair(2);assert.equal(f.navigations.length,1);
  link.href='https://robinhood.com/events/fixture-new';link.value='BTC 15 min · 6:30–6:45 PM EST';
  f.setNow(now+11000);await f.capturePair(3);assert.equal(f.navigations[1],link.href);
  f.setNow(now+16000);await f.capturePair(4);assert.equal(f.navigations.length,2);
  assert.equal(f.messages.filter(message=>message.type==='observation').length,0);
});

test('clock and exhausted-recovery holds prohibit event-link and tab discovery actions',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  for(const hold of ['clock_uncertain','recovery_failed'])for(const withTab of [false,true]){
    let clicks=0;const tab=new Element('div','15 min');tab.click=()=>clicks++;
    const f=await fixture({now,url:'https://robinhood.com/prediction-markets',hubTabs:withTab?[tab]:[],
      hubLinks:[hubLink('https://robinhood.com/events/fixture','BTC 15 min · 6:30–6:45 PM EST')],
      state:{collectorRecovery:{startedAt:now,lastProgressAt:now,lastNow:now+10000,
        reloads:hold==='recovery_failed'?3:0,lastReloadAt:now}}});
    if(hold==='recovery_failed'){f.setNow(now+11000);await f.capturePair(1);}
    assert.equal(f.state.collectorStatus,hold);assert.equal(f.navigations.length,0);assert.equal(clicks,0);
    const diagnostic=f.messages.filter(message=>message.type==='collectorDiagnostics').at(-1);
    assert.equal(diagnostic.plannedAction,'WAIT');assert.equal(diagnostic.attemptedAction,'NONE');
  }
});

test('hub category fallback rejects ambiguous, hidden, self, off-origin and non-category anchors',async t=>{
  const base='https://robinhood.com/prediction-markets',url=base+'?category=synthetic-current';
  const candidates={ambiguous:[hubLink(base+'?category=a'),hubLink(base+'?category=b')],
    hidden:[hubLink(base+'?category=a','BTC',false)],self:[hubLink(url)],
    offOrigin:[hubLink('https://example.invalid/prediction-markets?category=a')],
    wrongPath:[hubLink('https://robinhood.com/crypto/BTC?category=a')],
    wrongLabel:[hubLink(base+'?category=a','Crypto')],missing:[hubLink(base)],empty:[hubLink(base+'?category=')],
    duplicateParameter:[hubLink(base+'?category=a&category=b')],extraParameter:[hubLink(base+'?category=a&view=b')],
    credentials:[hubLink('https://synthetic@robinhood.com/prediction-markets?category=a')]};
  for(const [name,links]of Object.entries(candidates))await t.test(name,async()=>{
    const f=await fixture({url,hubLinks:links});f.setNow(Date.parse('2026-11-14T23:34:05Z'));await f.capturePair();
    assert.equal(f.navigations.length,0);
  });
});

test('existing 15 min tabs and event links take priority over BTC category fallback',async()=>{
  const category=hubLink('https://robinhood.com/prediction-markets?category=synthetic-btc');
  for(const withTab of [false,true]){
    let clicks=0;const tab=new Element('div','15 min');tab.click=()=>clicks++;
    const event=hubLink('https://robinhood.com/events/fixture','BTC 15 min · 6:30–6:45 PM EST');
    const f=await fixture({url:'https://robinhood.com/prediction-markets',hubLinks:[category,event],hubTabs:withTab?[tab]:[]});
    f.setNow(Date.parse('2026-11-14T23:34:05Z'));await f.capturePair();
    assert.equal(clicks,withTab?1:0);assert.deepEqual(f.navigations,withTab?[]:[event.href]);
    assert.notEqual(f.state.collectorRecovery.hubCategoryAttempted,true);
  }
});

test('hub navigation rechecks Stop, session and query route before following a category',async t=>{
  for(const change of ['stop','session','query'])await t.test(change,async()=>{
    const f=await fixture({url:'https://robinhood.com/prediction-markets?category=synthetic-other',
      hubLinks:[hubLink('https://robinhood.com/prediction-markets?category=synthetic-btc')],
      beforeCheckTab(state,location){if(!state.collectorRecovery?.hubCategoryAttempted)return;
        if(change==='stop')state.enabled=false;
        if(change==='session')state.collectorCommandId++;
        if(change==='query'){location.search='?category=synthetic-new';location.href=location.origin+location.pathname+location.search;}
      }});
    f.setNow(Date.parse('2026-11-14T23:34:05Z'));await f.capturePair();
    assert.equal(f.navigations.length,0);
  });
});

test('an exhausted recovery budget does not start category navigation',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  const f=await fixture({url:'https://robinhood.com/prediction-markets',
    hubLinks:[hubLink('https://robinhood.com/prediction-markets?category=synthetic-btc')],
    state:{collectorRecovery:{startedAt:now,lastProgressAt:now,lastNow:now,reloads:3,lastReloadAt:now}}});
  f.setNow(now+5000);await f.capturePair();
  assert.equal(f.state.collectorStatus,'recovery_failed');assert.equal(f.navigations.length,0);
  assert.equal(f.state.collectorRecovery.reloads,3);assert.notEqual(f.state.collectorRecovery.hubCategoryAttempted,true);
});

test('exhausted recovery retries an observed event and accepts a verified destination without another reload',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),event='https://robinhood.com/events/fixture-current';
  const f=await fixture({now,url:'https://robinhood.com/prediction-markets',hubLinks:[hubLink(event,'BTC 15 min · 6:30–6:45 PM EST')],
    state:{collectorRecovery:{startedAt:now-450000,lastProgressAt:now-450000,lastNow:now,reloads:3,lastReloadAt:now,
      collectorCommandId:7,hubAttempted:true,windowEnd:Date.parse('2026-11-14T23:30:00Z')}}});
  f.setNow(now+5000);await f.fireTimer(false);
  assert.equal(f.state.collectorStatus,'recovery_failed');assert.equal(f.navigations.length,0);
  f.setNow(now+60000);await f.capturePair(1);
  assert.equal(f.state.collectorStatus,'catching_up');assert.equal(f.navigations.length,0);
  f.setNow(now+61000);await f.capturePair(2);
  assert.deepEqual(f.navigations,[event]);assert.equal(f.state.collectorRecovery.reloads,3);
  f.route('/events/fixture-current');f.setNow(now+62000);assert.equal((await f.capturePair(3)).status,'incomplete');
  f.setNow(now+67000);const ready=await f.capturePair(4);
  assert.equal(ready.status,'captured');assert.equal(ready.observation.pairs[0].ask,33);
  assert.equal(f.state.collectorStatus,'observing');assert.equal(f.state.collectorRecovery.reloads,0);
  assert.equal(ready.observation.sourceHealth.lastSourceUpdateAt,null);
  f.setNow(now+68000);const held=await f.capturePair(5);
  assert.equal(held.observation.pairs[0].ask,33);assert.equal(held.observation.sourceHealth.lastSourceUpdateAt,null);
  assert.equal(f.navigations.length,1);
});

test('ineffective category discovery releases its latch only after the bounded episode and cooldown',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),category='https://robinhood.com/prediction-markets?category=synthetic-btc';
  const f=await fixture({now,url:'https://robinhood.com/prediction-markets',hubLinks:[hubLink(category)],
    state:{collectorRecovery:{startedAt:now-450000,lastProgressAt:now-450000,lastNow:now,reloads:3,lastReloadAt:now,collectorCommandId:7}}});
  f.setNow(now+60000);await f.capturePair(1);f.setNow(now+61000);await f.capturePair(2);
  assert.deepEqual(f.navigations,[category]);assert.equal(f.state.collectorRecovery.hubCategoryAttempted,true);
  for(const offset of [62000,66000,89000,90000,149999]){f.setNow(now+offset);await f.capturePair(offset);assert.equal(f.navigations.length,1);}
  f.setNow(now+150000);await f.capturePair(3);assert.equal(f.navigations.length,1);
  f.setNow(now+151000);await f.capturePair(4);
  assert.deepEqual(f.navigations,[category,category]);assert.equal(f.state.collectorRecovery.reloads,3);
  await f.chrome.storage.local.set({enabled:false});f.setNow(now+500000);await f.capturePair(5);
  assert.equal(f.navigations.length,2);assert.equal(f.timers.size,0);
});

test('a command change interrupts a sixty-second failed-recovery timer and preserves Stop',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),event='https://robinhood.com/events/fixture-current';
  const f=await fixture({now,url:'https://robinhood.com/prediction-markets',hubLinks:[hubLink(event,'BTC 15 min · 6:30–6:45 PM EST')],
    state:{intervalSeconds:60,collectorRecovery:{startedAt:now,lastProgressAt:now,lastNow:now,reloads:3,lastReloadAt:now,collectorCommandId:7}}});
  f.setNow(now+5000);await f.fireTimer(false);
  assert.equal(f.state.collectorStatus,'recovery_failed');assert.equal([...f.timers.values()][0].delay,60000);
  f.setNow(now+6000);await f.chrome.storage.local.set({collectorCommandId:8});await f.flush();
  assert.equal(f.state.collectorRecovery.collectorCommandId,8);assert.equal(f.state.collectorRecovery.reloads,0);
  assert.ok([...f.timers.values()][0].delay<=1000);
  f.setNow(now+10000);await f.capturePair(1);assert.deepEqual(f.navigations,[event]);
  await f.chrome.storage.local.set({enabled:false,collectorCommandId:9});await f.flush();
  assert.equal(f.timers.size,0);assert.equal(f.navigations.length,1);
});

test('an old capture cannot publish or navigate after a command change and the new command proceeds',async()=>{
  const f=await fixture(),get=f.chrome.storage.local.get,begin=f.messages.length;
  let first=true,release;
  f.chrome.storage.local.get=keys=>{
    const value=get(keys);
    if(first&&keys.includes('collectorRecovery')){first=false;return value.then(snapshot=>new Promise(resolve=>{release=()=>resolve(snapshot);}));}
    return value;
  };
  const pending=f.capturePair(1);await f.flush();assert.equal(typeof release,'function');
  await f.chrome.storage.local.set({collectorCommandId:8});release();
  assert.equal((await pending).status,'expired');assert.equal(f.navigations.length,0);
  await f.fireTimer(false);
  const observations=f.messages.slice(begin).filter(message=>message.type==='observation');
  assert.equal(observations.length,1);assert.equal(observations[0].collectorCommandId,8);
  assert.equal(f.state.collectorRecovery.collectorCommandId,8);
});

test('a backward system clock cannot start category navigation',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  const f=await fixture({url:'https://robinhood.com/prediction-markets',
    hubLinks:[hubLink('https://robinhood.com/prediction-markets?category=synthetic-btc')],
    state:{collectorRecovery:{startedAt:now,lastProgressAt:now,lastNow:now+10000,reloads:0}}});
  assert.equal(f.state.collectorStatus,'clock_uncertain');assert.equal(f.navigations.length,0);
  assert.notEqual(f.state.collectorRecovery.hubCategoryAttempted,true);
});

test('paired BTC capture keeps the canonical source path when the tab has a query',async()=>{
  const f=await fixture({url:'https://robinhood.com/crypto/BTC?view=synthetic',title:'Bitcoin',spotPrice:'$64,123.45'});
  const capture=await f.capturePair(7);
  assert.equal(capture.status,'captured');assert.equal(capture.kind,'spot');
  assert.equal(capture.sourceUrl,'https://robinhood.com/crypto/BTC');assert.equal(capture.spot.price,'$64,123.45');
  assert.equal(capture.generation,'fixture');assert.equal(capture.cycleId,7);
});

function publicBtcReply(message,at){
  const time=new Date(at).toISOString(),source=new Date(at-1000).toISOString(),received=new Date(at-500).toISOString();
  return {status:'fresh',documentId:message.documentId,sourceUrl:message.sourceUrl,
    spot:{price:'$64,124.56',observedAt:time,lastReadAt:time,lastSourceUpdateAt:source,sourceStatus:'fresh',
      sourceEvidence:{kind:'robinhood-public-btc',pairId:'3d961844-d360-45fc-989b-f6fca761d511',symbol:'BTCUSD',sourceUpdatedAt:source,receivedAt:received}}};
}

test('unchanged BTC DOM can use a timestamped public quote without refreshing its original source time',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),options={url:'https://robinhood.com/crypto/BTC',title:'Bitcoin',spotPrice:'$64,123.45',
    publicBtc:message=>publicBtcReply(message,now)};
  const f=await fixture(options);f.setNow(now+1000);
  const publicSpot=publicBtcReply({},now).spot;
  const value=await f.capturePair(8,{publicSpot});
  assert.equal(value.status,'captured');assert.equal(value.spot.price,'$64,124.56');
  assert.equal(value.spot.observedAt,new Date(now+1000).toISOString());assert.equal(value.readAt,value.spot.observedAt);
  assert.equal(value.spot.lastSourceUpdateAt,new Date(now-1000).toISOString());
  assert.equal(value.spot.sourceEvidence.receivedAt,new Date(now-500).toISOString());
  assert.equal(f.messages.some(message=>message.type==='publicBtc'),false);
  f.setNow(now+4000);const stale=await f.capturePair(9,{publicSpot});
  assert.equal(stale.spot.price,'$64,123.45');assert.equal(stale.spot.sourceStatus,'unknown');
  assert.equal(stale.spot.lastSourceUpdateAt,null);assert.equal(stale.spot.sourceEvidence,undefined);
});

test('supplied BTC quote provenance rejects invalid source, pair and future receipt evidence',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  for(const change of ['source','pair','symbol','future']){
    const f=await fixture({url:'https://robinhood.com/crypto/BTC',title:'Bitcoin',spotPrice:'$64,123.45'});
    const publicSpot=publicBtcReply({},now).spot;
    if(change==='source')publicSpot.sourceEvidence.kind='other-source';
    if(change==='pair')publicSpot.sourceEvidence.pairId='other-pair';
    if(change==='symbol')publicSpot.sourceEvidence.symbol='ETHUSD';
    if(change==='future')publicSpot.sourceEvidence.receivedAt=new Date(now+1000).toISOString();
    const value=await f.capturePair(7,{publicSpot});
    assert.notEqual(value.spot?.price,'$64,124.56',change);
    assert.equal(value.spot?.sourceEvidence,undefined,change);
  }
});

test('an authenticated supplied BTC pair returns synchronously with no storage or runtime roundtrip',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  const f=await fixture({url:'https://robinhood.com/crypto/BTC?view=synthetic',title:'Bitcoin',spotPrice:'$64,123.45'});
  const apiCalls=f.apiCalls.length,messages=f.messages.length,writes={...f.state};let reply;
  const pending=f.receive({type:'capturePair',generation:'fixture',cycleId:11,expiresAt:now+1500,publicSpot:publicBtcReply({},now).spot},value=>{reply=value;});
  assert.equal(pending,false);assert.equal(reply.status,'captured');assert.equal(reply.generation,'fixture');assert.equal(reply.cycleId,11);
  assert.equal(typeof reply.documentId,'string');assert.ok(reply.documentId.length);assert.equal(reply.sourceUrl,'https://robinhood.com/crypto/BTC');
  assert.equal(reply.spot.lastSourceUpdateAt,new Date(now-1000).toISOString());
  assert.equal(reply.spot.sourceEvidence.receivedAt,new Date(now-500).toISOString());
  assert.equal(f.apiCalls.length,apiCalls);assert.equal(f.messages.length,messages);assert.deepEqual(f.state,writes);
  assert.equal(f.navigations.length,0);
  const next=await f.capturePair(12,{publicSpot:publicBtcReply({},now).spot});assert.equal(next.documentId,reply.documentId);
});

test('valid paired BTC capture does not wait behind a blocked legacy read and never invokes another nested check',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');let checks=0;
  const f=await fixture({url:'https://robinhood.com/crypto/BTC',title:'Bitcoin',spotPrice:'$64,123.45',
    beforeCheckTab:()=>{checks++;return new Promise(()=>{});}});
  assert.equal(checks,1);const before=f.apiCalls.length;
  const value=await f.capturePair(1,{expiresAt:now+1500,publicSpot:publicBtcReply({},now).spot});
  assert.equal(value.status,'captured');assert.equal(checks,1);assert.equal(f.apiCalls.length,before);
  assert.equal(f.messages.some(message=>message.type==='spot'),false);
});

test('synchronous BTC capture rejects stopped, foreign, expired and invalidated contexts',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  for(const change of ['stopped','foreignSender','foreignOrigin','expired','missingDeadline','infiniteDeadline','invalidated','generation','cycle']){
    const f=await fixture({url:(change==='foreignOrigin'?'https://example.test':'https://robinhood.com')+'/crypto/BTC',title:'Bitcoin',spotPrice:'$64,123.45'});
    if(change==='stopped')await f.chrome.storage.local.set({enabled:false});
    if(change==='invalidated'){f.invalidate('get');await f.capturePair(0);}
    const message={type:'capturePair',generation:'fixture',cycleId:1,expiresAt:now+1500,publicSpot:publicBtcReply({},now).spot};
    if(change==='expired')message.expiresAt=now;if(change==='missingDeadline')delete message.expiresAt;
    if(change==='infiniteDeadline')message.expiresAt=Infinity;if(change==='generation')message.generation=null;
    if(change==='cycle')message.cycleId=-1;
    let reply;const calls=f.apiCalls.length;
    const pending=f.receive(message,value=>{reply=value;},{id:change==='foreignSender'?'foreign':'fixture-extension'});
    assert.equal(pending,false,change);assert.notEqual(reply?.status,'captured',change);assert.equal(f.apiCalls.length,calls,change);
    assert.equal(f.navigations.length,0,change);
  }
});

test('synchronous BTC capture rechecks exact URL, title, enabled state and clock before returning',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z');
  for(const change of ['route','query','title','pause','expiry','clockReverse','sourceExpiry']){
    let armed=false,reads=0,f;
    f=await fixture({url:'https://robinhood.com/crypto/BTC',title:'Bitcoin',spotPrice:'$64,123.45',beforeTitleRead:()=>{
      if(!armed||++reads!==2)return;
      if(change==='route')f.route('/crypto/ETH');if(change==='query')f.route('/crypto/BTC?changed=1');
      if(change==='title')f.round('Ethereum','');if(change==='pause')void f.chrome.storage.local.set({enabled:false});
      if(change==='expiry')f.setNow(now+1500);if(change==='clockReverse')f.setNow(now-1);
      if(change==='sourceExpiry')f.setNow(now+4000);
    }});armed=true;
    const result=await f.capturePair(1,{expiresAt:now+(change==='sourceExpiry'?4500:1500),publicSpot:publicBtcReply({},now).spot});
    assert.notEqual(result.spot?.sourceEvidence?.kind,'robinhood-public-btc',change);
    assert.notEqual(result.spot?.price,'$64,124.56',change);assert.equal(f.navigations.length,0,change);
  }
});

test('a capture deadline releases a never-resolving read and a late continuation cannot publish or block the next cycle',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),f=await fixture({now,url:'https://robinhood.com/crypto/BTC',title:'Bitcoin',spotPrice:'$100.00'});
  const get=f.chrome.storage.local.get;let release;
  f.chrome.storage.local.get=()=>new Promise(resolve=>{release=()=>resolve({enabled:true,collectorCommandId:7});});
  const expired=f.capturePair(1,{expiresAt:now+100});await f.flush();
  await f.fireTimer();assert.equal((await expired).status,'expired');
  f.chrome.storage.local.get=get;const before=f.messages.length;release();await f.flush();assert.equal(f.messages.length,before);
  const next=await f.capturePair(2,{publicSpot:publicBtcReply({},now).spot});assert.equal(next.status,'captured');assert.equal(next.cycleId,2);
  assert.equal(f.messages.some(message=>message.type==='publicBtc'),false);
});

test('an expired event attempt cannot publish after a fresh retry in the same cycle',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),f=await fixture({now}),get=f.chrome.storage.local.get;let release;
  f.chrome.storage.local.get=()=>new Promise(resolve=>{release=()=>resolve({enabled:true,collectorCommandId:7});});
  const first=f.capturePair(1,{expiresAt:now+100});await f.flush();await f.fireTimer();
  assert.equal((await first).status,'expired');f.chrome.storage.local.get=get;
  const retry=await f.capturePair(1,{expiresAt:now+1500});assert.equal(retry.status,'captured');assert.equal(retry.cycleId,1);
  const messages=f.messages.length,calls=f.apiCalls.length;release();await f.flush();
  assert.equal(f.messages.length,messages);assert.equal(f.apiCalls.length,calls);assert.equal(f.navigations.length,0);
});

test('valid partial feed evidence preserves actual prices without falling back to a complete DOM pair',async()=>{
 const f=await fixture({feed:{read:(o,now)=>{const value=feedResult(o,now);return {...value,pairs:[value.pairs[0],{...value.pairs[1],ask:null}]};}}});
 const {observation:o}=await f.capturePair();assert.equal(o.pairs.length,2);
 assert.equal(o.pairs[0].provenance,'page-public-feed');assert.equal(o.pairs[0].bid,32);assert.equal(o.pairs[0].ask,33);
 assert.equal(o.pairs[1].bid,74);assert.equal(o.pairs[1].ask,null);assert.equal(o.sourceHealth.sourceStatus,'fresh');
 assert.equal(o.pairs[1].observedAt,o.sourceHealth.lastSourceUpdateAt);assert.ok(o.exchangeContractId);
});

for(const action of ['PAUSE','OFF','CANCEL','READ'])test(action+' during delayed Manual receipt preserves one dispatch and invalidates before Stop acknowledgement',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),gate=Promise.withResolvers();
  let submissions=0,observations=0,canceled=0;
  const order={kind:'UNKNOWN',review:{id:'review'},nativeOutcome:{observationPending:true}};
  const f=await fixture({manual:true,now,state:{jevRunning:true,safetyState:'healthy'},
    orderController:{async submit(){submissions++;return order;},status:()=>order,reconcile:()=>({...order,snapshot:{binding:{}}}),pause(){order.paused=true;}},
    async observeCompletion(message,check){assert.equal(check(),true);observations++;await gate.promise;return {donePending:true};},
    cancelObservation(){canceled++;}});
  const request=message=>new Promise(resolve=>f.receive(message,resolve));
  await request({type:'privateTicket',event:'COMMIT',tabId:1,commandId:8,reviewId:'review',expiresAt:now+800});
  const observe={type:'observeOwnedCompletion',tabId:1,generation:8,reviewId:'review',attemptId:'attempt',submitRequestId:'submit',observeUntil:now+60000};
  assert.equal(f.receive(observe,()=>assert.fail(),{id:'fixture-extension',tab:{id:1}}),false);
  assert.equal(await request({...observe,generation:7}),null);
  const pending=request(observe);
  f.setNow(now+39000);
  await request({type:'privateTicket',event:action,tabId:1,commandId:9,expiresAt:now+40000});
  assert.equal(canceled,action==='READ'?0:1);
  gate.resolve();
  const reply=await pending;
  if(action==='READ')assert.equal(reply.attemptId,'attempt');
  else assert.equal(reply,null);
  assert.equal(submissions,1);assert.equal(observations,1);
});
