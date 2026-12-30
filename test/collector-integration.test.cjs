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
  const h1 = new Element('h1', options.title ?? 'BTC 15 min · 6:30–6:45 PM EST');
  const h2 = new Element('h2',options.split?'About Event contracts FAQ':'About');
  if(options.faqIcon!==undefined){
    const button=new Element('button',options.faqIcon);
    button.getAttribute=name=>name==='aria-label'?(options.faqLabel??'Event contracts FAQ'):null;
    h2.value='About'+options.faqIcon;
    h2.querySelectorAll=()=>options.noButton?[]:[button];
  }
  const pieces=options.split?[new Element('span',options.range||'6:30–6:45 PM EST'),new Element('span','3:45')]:[];
  const details=options.split?['Target price',options.strike||'$63,713.28','Source:',options.index||'BRTI',
    options.card||'$63,713.28 or above'].map(t=>new Element('span',t)):[];
  if(options.sourceLink){
    const link=new Element('a',options.index||'BRTI');
    const parent=new Element('div','Source: '+link.innerText,[link]);
    parent.childNodes=[{nodeType:3,textContent:'Source: '},link];
    if(options.hiddenLink)link.checkVisibility=()=>false;
    details.splice(2,options.duplicateSource?0:2,parent);
  }
  if(options.omitRange)pieces.shift();
  if(options.rangeBelow)details.push(pieces.shift());
  if(options.duplicateRange)pieces.push(new Element('span',pieces[0].innerText));
  if(options.noSource)details.splice(2,2);
  if(options.noTarget)details.splice(0,2);
  if(options.noCard)details.pop();
  if(options.extraCard)details.push(new Element('span',options.extraCard));
  let clicks = 0;
  const navigations=[];
  const control = new Element('button','View current event'); control.click=()=>{clicks++;};
  const spotQuote=new Element('span');spotQuote.getAttribute=name=>name==='aria-label'?options.spotPrice:null;
  const paragraph = new Element('p',options.about || about);
  if(options.hiddenAbout)h2.checkVisibility=()=>false;
  const body = new Element('body', '', [...pieces,h1,...details,new Element('section', '', [label, quote]),
    new Element(options.wrapper||'section', '', [new Element('header', '', [h2]), paragraph]),...(options.dates||[]).map(value=>new Element('span',value)),...(options.currentControl?[control]:[])]);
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
      title:options.documentTitle,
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
        if (selector === 'h1, [role="heading"][aria-level="1"]') return options.duplicateTitle?[h1,h1]:options.title===''?[]:[h1];
        if (selector === 'h2'||selector==='h2, h3, [role="heading"]') return options.duplicateAbout?[h2,new Element('h2','About')]:[h2];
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

test('a late current-event click checks the result after five seconds even on a fifteen-second polling interval',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:46:42Z'),currentControl:true,state:{intervalSeconds:15}});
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

const targetQuestion='Will BTC be at or above the $63,713.28 target price at the end of the 15-minute window (6:30 PM - 6:45 PM EST)?';
const closingRule="Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 6:45 PM EST on Saturday, November 14, 2026.";
const targetAbout=targetQuestion+" The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "+closingRule;

test('closing BRTI target at midnight binds the previous day to the dated cutoff',()=>{
  const text=targetAbout.replace('6:30 PM','11:45 PM').replaceAll('6:45 PM','12:00 AM')
    .replace('Saturday, November 14','Sunday, November 15').replace('63,713.28','63,713.2');
  const terms=Market.parseAbout('About '+text,'BTC 15 min · 11:45–12:00 AM EST',null);
  assert.deepEqual(terms?.window,{start:'2026-11-15T04:45:00.000Z',end:'2026-11-15T05:00:00.000Z'});
  assert.equal(terms.threshold,'63,713.20');
  assert.equal(terms.displayThreshold,'63,713.2');
  assert.equal(Market.matchesQuoteSymbol('BTC15M-26NOV150000-00',terms),true);
  assert.equal(Market.matchesQuoteSymbol('BTC15M-26NOV140000-00',terms),false);
});

test('closing BRTI target requires the exact comparison, source, date, window and cutoff',()=>{
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const terms=Market.parseAbout(targetAbout,title,null);
  assert.equal(terms?.condition,targetQuestion+' '+closingRule);
  assert.equal(terms.threshold,'63,713.28');
  assert.equal(terms.cutoff,'6:45 PM EST on Saturday, November 14, 2026');
  for(const [from,to] of [['at or above','above'],['BRTI','RTI'],['sixty','thirty'],['Saturday','Sunday'],
    ['6:30 PM','6:15 PM'],['before 6:45','before 6:30'],['November 14','November 31'],['EST','EDT'],
    ['63,713.28','63,713.289'],['Contracts resolve','Contracts may resolve']]){
    assert.equal(Market.parseAbout(targetAbout.replace(from,to),title,null),null,from);
  }
  assert.equal(Market.parseAbout(targetAbout+' '+targetQuestion,title,null),null);
  assert.equal(Market.parseAbout(targetAbout,'BTC 15 min · 6:45–7:00 PM EST',null),null);
  assert.equal(Market.parseAbout(targetAbout,title,{...terms.window,end:'2026-11-15T00:00:00Z'}),null);
  const mismatched=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/fixture',title,
    terms:{...terms,threshold:'63,713.29'},window:terms.window,observedAt:'2026-11-14T23:34:00Z'});
  assert.equal(mismatched.terms,null);
});

test('rendered RTI link permits a gap before the period only, preserving contract identity',()=>{
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const baseline=Market.parseAbout(targetAbout,title,null);
  assert.equal(baseline?.threshold,'63,713.28');
  const rendered='About '+targetAbout.replace('(RTI).','(RTI) .');
  assert.deepEqual(Market.parseAbout(rendered,title,null),baseline);
  for(const replacement of ['(RTI)','(RTI) !','(RTI) extra .','(BRTI) .','(RTI) ..']){
    assert.equal(Market.parseAbout(rendered.replace('(RTI) .',replacement),title,null),null);
  }
  for(const [from,to] of [['at or above','above'],['sixty','thirty'],['6:45 PM EST on','6:30 PM EST on'],
    ['Bitcoin Real-Time Index','other index'],['63,713.28','TBD']]){
    assert.equal(Market.parseAbout(rendered.replace(from,to),title,null),null);
  }
  assert.equal(Market.parseAbout(rendered+' '+targetQuestion.replace('63,713.28','63,713.29'),title,null),null);
  assert.equal(Market.parseAbout(rendered+' Exception: equality resolves to No.',title,null),null);
});

test('UUID and slug events without a heading require exact title, visible About and current paired public evidence',async()=>{
  const Feed=require('../extension/public-quote-feed.js'),now=Date.parse('2026-11-14T23:34:00Z');
  const eventId='11111111-1111-4111-8111-111111111111',id='22222222-2222-4222-8222-222222222222';
  const name='BTC 15 min · 6:30–6:45 PM EST',symbol='BTC15M-26NOV141845-45',url='https://robinhood.com/events/'+eventId;
  const slug='btc-15-min-6-30-pm-6-45-pm-est-nov-14-2026';
  const metadata={event:{id:eventId,name,state:'ARSENAL_EVENT_STATE_ACTIVE',urlSlugs:[slug],
    longDescription:targetAbout,eventContracts:{'0':{id,eventId,symbol,displayShortName:'$63,713.28 or above',
      floorStrikeValue:'63713.28',openDate:'2026-11-14T23:30:00Z',exchange:'EXCHANGE_SOURCE_ROTHERA',tradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'}}}};
  const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'inactive',
    yes_bid_price:'0.32',yes_ask_price:'0.33',no_bid_price:'0.74',no_ask_price:'0.75',updated_at:'2026-11-14T23:33:59Z'}}]};
  const records=[];
  for(const [path,body] of [['prediction-markets/v1/events/'+eventId,metadata],['marketdata/event/contract/quotes/v1/?ids='+id,book]]){
    records.push(...Feed.sanitizeResponse(Feed.classifyRequest('https://api.robinhood.com/'+path),body,new Date(now-500).toISOString()));
  }
  const options={networkFeed:Feed,url:url+'?source=expired_settled_banner',documentTitle:name+' | Robinhood',title:'',about:targetAbout.replace('(RTI).','(RTI) .')};
  const publicBook={status:'fresh',records};
  const page=await fixture(options);
  const check=f=>f.messages.filter(m=>m.type==='collectorDiagnostics').at(-1).titleCheck;
  const result=await page.capturePair(1,{publicBook});
  assert.equal(result.status,'captured');
  assert.equal(check(page),'tab_title');
  for(const [expected,overrides] of [
    ['heading_missing',{documentTitle:''}],['heading_conflict',{title:'Ethereum'}],
    ['heading_ambiguous',{duplicateTitle:true}],['about_unverified',{hiddenAbout:true}],
    ['heading',{title:name}]
  ]){
    const f=await fixture({...options,...overrides});
    const reply=await f.capturePair(1,{publicBook});
    assert.equal(check(f),expected);
    assert.equal(reply.status,expected==='heading'?'captured':'incomplete');
  }
  const saved=PublicRecords.sanitizeObservation(result.observation);
  assert.equal(saved.selectedSide,null);assert.equal(saved.exchangeContractId,id);
  assert.equal(saved.terms.condition,targetQuestion+' '+closingRule);
  assert.deepEqual(saved.pairs.map(p=>[p.side,p.bid,p.ask]),[['YES',32,33],['NO',74,75]]);
  assert.ok(saved.pairs.every(p=>p.provenance==='companion-public-book'&&!p.quoteEvidence.nativeTicketQuote
    &&p.observedAt==='2026-11-14T23:33:59.000Z'));
  assert.equal(page.clicks(),0);assert.deepEqual(page.navigations,[]);
  const canonical=url.replace(eventId,slug);
  const split={...options,title:'BTC 15 min',split:true,url:canonical+'?source=prediction_hub_card'};
  // A successor can render its complete dated header before all four prices.
  const previousEnd=Date.parse('2026-11-14T23:30:00Z');
  const prior={collectorCommandId:7,windowEnd:previousEnd,cutoff:previousEnd,controlAttempted:true,hubAttempted:false,
    reloads:0,lastReloadAt:null,lastProgressAt:now-6000,startedAt:previousEnd,lastNow:now-6000};
  for(const missing of ['YES.bid','YES.ask','NO.bid','NO.ask','reader','stale']){
    const route=missing.startsWith('NO')?options.url:split.url;
    const next=await fixture({...split,url:route,now:now-6000,state:{collectorRecovery:{...prior}}});
    const partial=structuredClone(publicBook);
    if(missing==='stale'){
      partial.records.find(record=>record.type==='quote').value.updatedAt=new Date(now-5000).toISOString();
    }else if(missing!=='reader'){
      const [side,field]=missing.split('.');
      partial.records.find(record=>record.type==='quote').value.book[side][field]=null;
    }
    next.setNow(now);
    const waiting=await next.capturePair(1,missing==='reader'?{}:{publicBook:partial});
    const diag=next.messages.filter(m=>m.type==='collectorDiagnostics').at(-1);
    assert.equal(waiting.status,'incomplete');
    assert.equal(waiting.observation,null);
    assert.equal(waiting.eventIndex,undefined);
    const expectedReason={reader:'reader_unavailable',stale:'quote_stale'}[missing]??'quote_missing';
    assert.equal(diag.publicFeedReason,expectedReason);
    assert.equal(diag.titleCheck,'book_unverified');
    assert.equal(diag.plannedAction,'WAIT',missing);
    assert.deepEqual(next.navigations,[]);
    assert.equal(next.state.collectorReadyCommandId,null);
    assert.equal(next.state.collectorRecovery.windowEnd,previousEnd+900000);
    const recovered=await next.capturePair(2,{publicBook});
    assert.equal(recovered.status,'captured');
    assert.equal(recovered.observation.selectedSide,null);
    assert.equal(recovered.observation.pairs.length,2);
    assert.equal(next.clicks(),0);
  }
  // An unbound UUID, wrong dated slug or mismatched book cannot replace the old recovery clock.
  const mismatch=structuredClone(publicBook);
  mismatch.records.find(record=>record.type==='quote').value.instrumentId=eventId;
  for(const [route,input] of [[options.url,{}],[canonical.replace('nov-14','nov-13'),{}],[canonical,{publicBook:mismatch}]]){
    const bad=await fixture({...split,url:route,now:now-6000,state:{collectorRecovery:{...prior}}});
    bad.setNow(now);
    assert.equal((await bad.capturePair(1,input)).status,'incomplete');
    assert.equal(bad.state.collectorRecovery.windowEnd,previousEnd);
    assert.equal(bad.state.collectorReadyCommandId,null);
    assert.equal(bad.navigations.length,1);
  }
  for(const [reason,changes] of [
    ['title_prefix',{documentTitle:'BTC 30 min'}],['label',{title:'Ethereum'}],
    ['url_path',{url:'https://robinhood.com/events/wrong-market'}],['url_query',{url:canonical+'?source=unexpected'}],
    ['range_missing',{omitRange:true}],['range_multiple',{duplicateRange:true}],['range_order',{rangeBelow:true}],
    ['range_mismatch',{range:'6:15–6:30 PM EST'}],['target_missing',{noTarget:true}],['target_mismatch',{strike:'$63,713.29'}],
    ['source_missing',{noSource:true}],['source_multiple',{sourceLink:true,duplicateSource:true}],
    ['source_link',{sourceLink:true,hiddenLink:true}],['source_mismatch',{index:'Other'}],
    ['card_missing',{noCard:true}],['card_multiple',{extraCard:'$63,713.28 or above'}],
    ['card_multiple',{extraCard:'$65,000.00 or below'}],['card_condition',{card:'$63,713.28 or below'}],
    ['card_target',{card:'$63,713.29 or above'}],['slug_mismatch',{url:canonical.replace('nov-14','nov-13')}],
    ['date_conflict',{dates:['November 15, 2026']}]
  ]){
    const f=await fixture({...split,...changes});
    assert.equal((await f.capturePair(1,{publicBook})).status,'incomplete',reason);
    const msg=f.messages.filter(m=>m.type==='collectorDiagnostics').at(-1);
    assert.equal(msg.titleCheck,reason==='date_conflict'?'about_unverified':'heading_conflict',reason);
    assert.equal(PublicRecords.sanitizeCollectorDiagnostics(msg).headingReason,reason);
    assert.equal(f.clicks(),0);
  }
  const midnight=await fixture({...split,now:Date.parse('2026-12-25T05:02:51Z'),range:'12:00–12:15 AM EST',
    documentTitle:'BTC 15 min · 12:00–12:15 AM EST | Robinhood',
    url:'https://robinhood.com/events/btc-15-min-12-00-am-12-15-am-est-dec-25-2026',
    about:targetAbout.replace('6:30 PM','12:00 AM').replaceAll('6:45 PM','12:15 AM')
      .replace('Saturday, November 14','Friday, December 25')});
  assert.equal((await midnight.identifyRole()).status,'identified');
  assert.equal((await midnight.capturePair(1,{publicBook})).status,'incomplete');
  assert.equal(check(midnight),'book_unverified');
  for(const route of [split.url,options.url]){
    const current=await fixture({...split,url:route,wrapper:route===split.url?'div':'section'});
    const probe=await current.identifyRole();
    assert.equal(probe.status,'identified');assert.equal(probe.recoveryOnly,undefined);
    assert.equal(probe.observation.pairs.length,0);assert.equal(probe.observation.title,name);
    const warm=await current.capturePair(1,{publicBook});
    assert.equal(warm.status,'captured');assert.equal(check(current),'split_heading');
    assert.equal(warm.observation.selectedSide,null);
    assert.deepEqual(Array.from(warm.observation.pairs,p=>[p.side,p.bid,p.ask]),[['YES',32,33],['NO',74,75]]);
    assert.equal((await current.capturePair(2)).status,'incomplete');assert.equal(current.clicks(),0);
    current.setNow(Date.parse('2026-11-14T23:45:01Z'));
    assert.equal((await current.identifyRole()).recoveryOnly,true);
  }
  for(const faqIcon of ['ⓘ','']){
    const page=await fixture({...split,faqIcon,sourceLink:true});
    assert.equal((await page.identifyRole()).status,'identified');
    const warm=await page.capturePair(1,{publicBook});
    assert.equal(check(page),'split_heading');
    assert.deepEqual(Array.from(warm.observation.pairs,p=>[p.side,p.bid,p.ask]),[['YES',32,33],['NO',74,75]]);
    assert.equal(warm.observation.selectedSide,null);assert.equal(page.clicks(),0);
  }
  const cutoff=Date.parse('2026-11-14T23:45:00Z');
  const closed=await fixture({...split,now:cutoff,currentControl:true});
  closed.setNow(cutoff+4999);await closed.capturePair();assert.equal(closed.clicks(),0);
  closed.setNow(cutoff+5000);await closed.capturePair(2);assert.equal(closed.clicks(),1);
  await closed.capturePair(3);assert.equal(closed.clicks(),1);
  const stopped=await fixture({...split,now:cutoff,currentControl:true,state:{enabled:false}});
  stopped.setNow(cutoff+5000);await stopped.capturePair();assert.equal(stopped.clicks(),0);
  for(const changes of [{strike:'$63,713.29'},{card:'$63,713.29 or above'},{index:'Other'},
    {sourceLink:true,index:'Other'},{sourceLink:true,duplicateSource:true},{sourceLink:true,hiddenLink:true},
    {faqIcon:'ⓘ',noButton:true},{faqIcon:'ⓘ',faqLabel:'Wrong contract'},{faqIcon:'',faqLabel:'Wrong contract'},
    {title:'ETH 15 min'},{range:'6:15–6:30 PM EST'},{documentTitle:'BTC 15 min · 6:15–6:30 PM EST | Robinhood'},
    {duplicateAbout:true},{hiddenAbout:true},{duplicateTitle:true},{url:canonical.replace('nov-14','nov-13')}]){
    const bad=await fixture({...split,...changes});
    assert.equal((await bad.identifyRole()).status,'unavailable',JSON.stringify(changes));
    assert.equal((await bad.capturePair(1,{publicBook})).status,'incomplete');
  }
  const slugPage=await fixture({...options,url:canonical,title:'BTC Up or Down'});
  const bySlug=await slugPage.capturePair(1,{publicBook});
  assert.equal(bySlug.status,'captured');
  assert.equal(bySlug.observation.sourceUrl,canonical);
  assert.equal(bySlug.observation.exchangeContractId,id);
  assert.equal(bySlug.observation.selectedSide,null);
  const wrongSlug=await fixture({...options,url:canonical.replace('nov-14','nov-13')});
  assert.equal((await wrongSlug.capturePair(1,{publicBook})).status,'incomplete');
  assert.equal(check(wrongSlug),'book_unverified');
  const direction=await fixture({...options,title:'Up / Down',url});
  const observed=await direction.capturePair(1,{publicBook});
  assert.equal(observed.status,'captured');assert.equal(observed.observation.selectedSide,null);
  assert.equal((await direction.capturePair(2)).status,'incomplete');
  assert.equal(check(direction),'book_unverified');
  assert.equal((await direction.identifyRole()).status,'unavailable');
  const excluded=await fixture({...options,url:url+'?source=event_contract_position'});
  assert.equal(await excluded.capturePair(1,{publicBook}),undefined);
  for(const overrides of [{documentTitle:'Something went wrong'},{documentTitle:name+' | Fake'},{title:'Ethereum'},
    {documentTitle:name.replace('6:30','6:15')},{title:'Something went wrong'},{title:'Up/Down',duplicateTitle:true},
    {about:' '},{duplicateAbout:true},{hiddenAbout:true},
    {url:url.replace('11111111','22222222')},{dates:['November 15, 2026']},
    ...[['at or above','above'],['63,713.28','63,713.29'],['sixty','thirty'],['BRTI','other'],['Saturday','Sunday'],
      ['before 6:45','before 6:30']].map(([a,b])=>({about:targetAbout.replace(a,b)}))]){
    const bad=await fixture({...options,...overrides});
    assert.equal((await bad.capturePair(1,{publicBook})).status,'incomplete',JSON.stringify(overrides));
  }
  for(const change of [p=>p.records.pop(),p=>p.records[0].receivedAt=new Date(now-5000).toISOString(),
    p=>p.records[1].value.symbol='BTC15M-26NOV141900-00',p=>p.records[1].value.instrumentId=eventId,
    p=>p.records[1].value.book.NO.ask=null,p=>p.records[1].value.book.YES.bid=null,
    p=>p.records[0].value.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE']){
    const bad=structuredClone(publicBook);change(bad);
    assert.equal((await page.capturePair(2,{publicBook:bad})).status,'incomplete');
  }
  page.setNow(now+4000);
  assert.equal((await page.capturePair(3,{publicBook})).status,'incomplete');
  const diagnostic=page.messages.filter(m=>m.type==='collectorDiagnostics').at(-1);
  assert.equal(PublicRecords.sanitizeCollectorDiagnostics(diagnostic).publicFeedReason,'quote_stale');
  const expired=await fixture({...options,currentControl:true,now:Date.parse('2026-11-14T23:45:01Z')});
  assert.equal((await expired.capturePair(1,{publicBook})).status,'incomplete');
  assert.equal(expired.clicks(),0);
  const direct=await fixture({...options,title:name,now:Date.parse('2026-11-14T23:45:01Z')});
  const recovery=await direct.identifyRole();
  assert.equal(recovery.status,'identified');assert.equal(recovery.recoveryOnly,true);
  assert.deepEqual([...recovery.observation.pairs],[]);assert.equal(direct.clicks(),0);
});

for(const description of [about,targetAbout])
test((description===about?'background supplied':'closing BRTI target')+' public book binds fresh About identity without requiring ticket prices and never renews source age',async()=>{
  const Feed=require('../extension/public-quote-feed.js'),now=Date.parse('2026-11-14T23:34:00Z');
  const eventId='11111111-1111-1111-1111-111111111111',id='22222222-2222-2222-2222-222222222222';
  const closing=description===targetAbout,symbol=closing?'BTC15M-26NOV141845-45':'KXBTC15M-SYNTHETIC';
  const metadata={event:{id:eventId,name:'BTC 15 min · 6:30–6:45 PM EST',urlSlugs:['fixture'],
    longDescription:description.replace('Real Time Index (RTI)','[Real Time Index (RTI)](https://www.cfbenchmarks.com/data/indices/BRTI)').replace('. Contracts','. \n\nContracts'),
    eventContracts:{'0':{id,eventId,symbol,displayShortName:'$63,713.28 or above',floorStrikeValue:'63713.28',openDate:'2026-11-14T23:30:00Z'}}}};
  const book={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:'active',
    yes_bid_price:'0.32',yes_ask_price:'0.33',no_bid_price:'0.74',no_ask_price:'0.75',updated_at:'2026-11-14T23:33:59Z'}}]};
  if(closing){
    metadata.event.state='ARSENAL_EVENT_STATE_ACTIVE';
    Object.assign(metadata.event.eventContracts[0],{exchange:'EXCHANGE_SOURCE_ROTHERA',tradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE'});
    book.data[0].data.state='inactive';
  }
  const records=[];
  for(const [url,body]of [['https://api.robinhood.com/prediction-markets/v1/events/'+eventId,metadata],
    ['https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+id,book]]){
    records.push(...Feed.sanitizeResponse(Feed.classifyRequest(url),body,new Date(now-500).toISOString()));
  }
  const rendered=description.replace('(RTI).','(RTI) .');
  const publicBook={status:'fresh',reason:null,records},f=await fixture({networkFeed:Feed,about:rendered});
  f.quote.value='Unavailable';f.quote.children=[];
  if(description===about)Object.defineProperty(f.label,'innerText',{configurable:true,get(){throw Error('ticket quote traversal must be skipped for verified network identity');}});
  const value=await f.capturePair(1,{publicBook}),o=value.observation;
  assert.equal(value.status,'captured');
  const saved=PublicRecords.sanitizeObservation(o);
  const fresh=PublicRecords.quoteStatuses(saved,now,5000),stale=PublicRecords.quoteStatuses(saved,now+4000,5000);
  assert.deepEqual([fresh.YES.bid,fresh.YES.ask,fresh.NO.bid,fresh.NO.ask],[32,33,74,75]);
  assert.deepEqual([fresh.YES.status,fresh.NO.status,stale.YES.status,stale.NO.status],['fresh','fresh','stale','stale']);
  if(closing){
    assert.equal(f.messages.filter(m=>m.type==='collectorDiagnostics').at(-1).publicFeedStatus,'verified');
    for(const different of [rendered.replace('63,713.28','63,713.29'),rendered.replace('at or above','above')]){
      const mismatch=await fixture({networkFeed:Feed,about:different});
      const rejected=await mismatch.capturePair(1,{publicBook});
      assert.ok(!rejected.observation?.pairs?.some(p=>p.provenance==='companion-public-book'));
      assert.notEqual(mismatch.messages.filter(m=>m.type==='collectorDiagnostics').at(-1).publicFeedStatus,'verified');
    }
    assert.equal(saved.pairs[1].quoteEvidence.symbol,'BTC15M-26NOV141845-45');
    for(const change of [
      ([event])=>{event.value.eventContracts[0].exchange='other';},
      ([event])=>{event.value.eventContracts[0].tradability='EVENT_CONTRACT_TRADABILITY_UNTRADABLE';},
      ([event,quote])=>{event.value.eventContracts[0].symbol=quote.value.symbol='BTC15M-26NOV141900-00';},
      ([event,quote])=>{event.value.eventContracts[0].symbol=quote.value.symbol='ETH15M-26NOV141845-45';},
      ([,quote])=>{quote.value.instrumentId=eventId;},
      ([,quote])=>{quote.value.symbol='KXBTC15M-26NOV141845-45';},
    ]){
      const modified=structuredClone(publicBook);change(modified.records);
      assert.equal(Feed.readNetwork(saved,modified,now,Market).status,'unavailable');
    }
  }
  assert.equal(o.pairs.length,2);assert.equal(o.selectedSide,null);assert.equal(o.exchangeContractId,id);
  assert.ok(o.pairs.every(pair=>pair.provenance==='companion-public-book'));
  assert.equal(o.pairs[0].observedAt,'2026-11-14T23:33:59.000Z');
  assert.equal(o.pairs[0].quoteEvidence.identityVerifiedAt,new Date(now).toISOString());
  assert.equal(o.pairs[0].quoteEvidence.metadataReceivedAt,new Date(now-500).toISOString());
  f.setNow(now+1000);const repeated=await f.capturePair(2,{publicBook});
  assert.equal(repeated.observation.pairs[0].observedAt,o.pairs[0].observedAt);
  if(description===about)delete f.label.innerText;
  f.setNow(now+4000);const expired=await f.capturePair(3,{publicBook});assert.equal(expired.observation.pairs.length,0);
  const conflict=await fixture({networkFeed:Feed,about:rendered,dates:['November 15, 2026']});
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

test('interval changes use one timer, burst overrides fifteen seconds, and stop clears it', async () => {
  const f = await fixture();
  await f.chrome.storage.local.set({intervalSeconds:15});
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 15000);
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

test('a shorter interval triggers an overdue scan immediately without waiting for the old interval',async()=>{
  const f=await fixture();
  await f.chrome.storage.local.set({intervalSeconds:15});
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

test('resuming observations scans immediately even when the previous interval is fifteen seconds',async()=>{
  const f=await fixture();
  await f.chrome.storage.local.set({intervalSeconds:15,enabled:false});
  f.setNow(Date.parse('2026-11-14T23:34:01Z'));
  await f.chrome.storage.local.set({enabled:true});await f.flush();
  assert.equal(f.messages.filter(message=>message.type==='observation').length,2);
  assert.equal(f.timers.size,1);assert.equal([...f.timers.values()][0].delay,15000);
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

test('a command change interrupts a failed-recovery timer and preserves Stop',async()=>{
  const now=Date.parse('2026-11-14T23:34:00Z'),event='https://robinhood.com/events/fixture-current';
  const f=await fixture({now,url:'https://robinhood.com/prediction-markets',hubLinks:[hubLink(event,'BTC 15 min · 6:30–6:45 PM EST')],
    state:{intervalSeconds:15,collectorRecovery:{startedAt:now,lastProgressAt:now,lastNow:now,reloads:3,lastReloadAt:now,collectorCommandId:7}}});
  f.setNow(now+5000);await f.fireTimer(false);
  assert.equal(f.state.collectorStatus,'recovery_failed');assert.equal([...f.timers.values()][0].delay,55000);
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

test.describe('BTC settlement formats',()=>{
  const Feed=require('../extension/public-quote-feed.js'),Public=require('../extension/public-records.js');
  const {pair}=require('../extension/acquisition.js');
  const {createPublicBookReader}=require('../companion/public-book.cjs');
  const Proof=require('../extension/public-settlement-proof.js');
  const Settlement=require('../companion/public-settlement.cjs');
  const {createSafetySupervisor,assess}=require('../companion/safety-supervisor.cjs');
  const {frame,evaluate}=require('../scripts/rollover-soak.cjs');
  const iso=t=>new Date(t).toISOString(),base=Date.parse('2026-11-14T23:00:00Z'),quarter=900000;
  const connection={connected:true,generation:'fixture',instanceId:'fixture',disconnectSequence:0,hardDisconnectSequence:0};
  function round(i,closing){
    const start=base+i*quarter,end=start+quarter;
    const clock=j=>(6+Math.floor(j/4))+':'+String(j%4*15).padStart(2,'0');
    const open=clock(i),close=clock(i+1),title='BTC 15 min · '+open+'–'+close+' PM EST';
    const target='63,71'+i+'.2',source="CF Benchmarks' BRTI before ";
    const about=closing?'Will BTC be at or above the $'+target+' target price at the end of the 15-minute window ('+open+' PM - '+close+' PM EST)? '+
      "The price used to determine this market is based on CF Benchmarks' corresponding Real Time Index (RTI). "+
      "Contracts resolve based on the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before "+close+' PM EST on Saturday, November 14, 2026.'
      :'Will the price of Bitcoin be at or above the $'+target+' target price? If the simple average of the sixty seconds of '+source+close+
      ' PM EST on November 14, 2026 is at least the simple average of the sixty seconds of '+source+open+' PM EST on November 14, 2026, then the market resolves to Yes.';
    const slug='btc-synthetic-'+i,url='https://robinhood.com/events/'+slug;
    const eventId='11111111-1111-4111-8111-11111111111'+i,id='22222222-2222-4222-8222-22222222222'+i;
    const symbol=(closing?'':'KX')+'BTC15M-26NOV14'+(12+Number(close[0]))+close.slice(-2)+'-'+close.slice(-2);
    const contract={id,eventId,symbol,openDate:iso(start),displayShortName:'$'+target+' or above',floorStrikeValue:target.replace(',',''),
      tradability:'EVENT_CONTRACT_TRADABILITY_TRADABLE',...(closing?{exchange:'EXCHANGE_SOURCE_ROTHERA'}:{})};
    const meta={event:{id:eventId,name:title,urlSlugs:[slug],state:'ARSENAL_EVENT_STATE_ACTIVE',longDescription:about,eventContracts:{0:contract}}};
    const book=t=>({status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:id,symbol,state:closing?'inactive':'active',
      yes_bid_price:'0.32',yes_ask_price:'0.33',no_bid_price:'0.66',no_ask_price:'0.67',updated_at:iso(t-100)}}]});
    return {title,about,url,start,end,closing,id,symbol,meta,book};
  }
  async function run(formats,firstOffset=11000){
    let current=round(0,formats[0]),now=base+11000,cycle=0;
    const event=await fixture({...current,now,currentControl:true,networkFeed:Feed});
    const btc=await fixture({url:'https://robinhood.com/crypto/BTC',title:'Bitcoin',now});
    const reader=createPublicBookReader({now:()=>now,fetchImpl:async url=>{
      const expected='https://api.robinhood.com/prediction-markets/v1/events/'+current.url.split('/').pop()+'?hydrateContractGroups=true';
      assert.ok(url===expected||url==='https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+current.id);
      return Response.json(url===expected?current.meta:current.book(now));
    }});
    const results=[];
    for(const [i,closing] of formats.entries()){
      if(i){
        event.setNow(current.end);
        assert.equal((await event.capturePair(++cycle)).status,'incomplete');
        assert.equal(event.state.collectorStatus,'boundary_wait');
        event.setNow(current.end+5000);
        assert.equal((await event.capturePair(++cycle)).status,'incomplete');
        assert.equal(event.clicks(),i);
        current=round(i,closing);
        event.setNow(current.start+6000);event.route(current.url);event.round(current.title,current.about);
        assert.equal((await event.capturePair(++cycle)).status,'incomplete');
        assert.equal(event.state.collectorStatus,'verifying');
      }
      now=current.start+(i?11000:firstOffset);event.setNow(now);btc.setNow(now);
      const publicBook=await reader.read(current.url);
      assert.equal(publicBook.status,'fresh',publicBook.reason);
      const at=iso(now),publicSpot={price:'$63,725.00',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh',
        sourceEvidence:{kind:'robinhood-public-btc',pairId:'3d961844-d360-45fc-989b-f6fca761d511',symbol:'BTCUSD',sourceUpdatedAt:at,receivedAt:at}};
      const request={cycleId:++cycle,generation:'fixture'};
      const e=await event.capturePair(cycle,{publicBook}),b=await btc.capturePair(cycle,{publicSpot});
      assert.equal(e.status,'captured');assert.equal(b.status,'captured');
      assert.equal(event.state.collectorStatus,current.end-now<=60000?'burst':'observing');
      const result=pair(e,b,request,now);
      assert.equal(result.status,'paired');
      const o=Public.sanitizeObservation(result.observation),spot=Public.sanitizeSpot(result.spot);
      const s=Public.snapshot(o,spot,false,'recording',now);
      assert.equal(s.liveUsable,true);assert.equal(o.sourceUrl,current.url);
      assert.equal(o.exchangeContractId,current.id);assert.equal(o.window.start,iso(current.start));
      assert.equal(o.pairs[0].quoteEvidence.symbol,current.symbol);
      const {YES,NO}=s.quoteStatus;
      assert.deepEqual([YES.bid,YES.ask,NO.bid,NO.ask],[32,33,66,67]);
      assert.deepEqual([YES.status,NO.status,s.spotStatus],['fresh','fresh','fresh']);
      assert.equal(assess({connection,snapshot:s},now).ready,true);
      assert.equal(assess({connection,snapshot:s,executionUncertain:true},now).ready,false);
      assert.equal(Public.snapshot(o,spot,false,'recording',now+5000).liveUsable,false);
      assert.equal(pair(e,{...b,cycleId:cycle-1},request,now).status,'incomplete');
      assert.equal(pair(e,{...b,readAt:iso(now-2001)},request,now).status,'skewed');
      if(i)assert.equal(Feed.readNetwork(o,results.at(-1).publicBook,now,require('../extension/market.js')).status,'unavailable');
      results.push({o,s,now,closing,publicBook,current});
    }
    return results;
  }
  for(const [name,formats] of [['legacy',[false,false,false,false,false]],['Rothera',[true,true,true,true,true]],
    ['format switch',[false,false,true,true,false]]]){
    test(name+' four successive rollovers with actual collector, book reader, pairing and stale rejection',async()=>{
      const rows=await run(formats);
      assert.equal(new Set(rows.map(r=>r.o.roundKey)).size,5);
    });
  }
  for(const formats of [[false,false],[true,true],[false,true],[true,false]]){
    const label=formats.map(closing=>closing?'Rothera':'legacy').join(' to ');
    test(label+' normal boundary grace, incomplete successor and pre-cutoff incident',async()=>{
      const [last,next]=await run(formats,quarter-1000);
      let now=last.now;
      const boundary=createSafetySupervisor({now:()=>now});
      assert.equal(boundary.observe({connection,snapshot:last.s}).ready,true);
      now=last.current.end;
      const gap=boundary.observe({connection,snapshot:{...last.s,liveUsable:false}});
      assert.equal(gap.boundaryGrace,true);
      assert.equal(gap.recoveryDeadline,iso(now+120000));
      now=next.now;assert.equal(boundary.observe({connection,snapshot:next.s}).ready,true);
      const [prior]=await run([formats[0]],quarter-20000);
      const intent={startedAt:base+1000,generation:'fixture',instanceId:'fixture'};
      now=prior.now;
      const interrupted=createSafetySupervisor({now:()=>now});
      interrupted.observe({connection,snapshot:prior.s});
      now=next.now;
      const partial={...next.s,sourceHealth:{...next.s.sourceHealth,sourceStatus:'unknown'},liveUsable:false,liveMissing:['event source freshness unverified']};
      const waiting=interrupted.observe({connection,snapshot:partial});
      assert.equal(waiting.ready,false);
      const compatible=formats[0]===formats[1];
      assert.equal(waiting.dataRecoveryEligible,compatible);
      now=next.now+500;interrupted.observe({connection,snapshot:next.s});
      assert.equal(interrupted.recoverData(intent),compatible);
      now=prior.now;
      const interruptedBefore=createSafetySupervisor({now:()=>now});
      interruptedBefore.observe({connection,snapshot:prior.s});
      now+=6000;
      const stale={...prior.s,liveUsable:false,liveMissing:['event source freshness unverified']};
      assert.equal(interruptedBefore.observe({connection,snapshot:stale}).acquisitionGrace,true);
      now+=5100;
      const incident=interruptedBefore.observe({connection,snapshot:stale});
      assert.equal(incident.state,'paused');
      assert.equal(incident.ready,false);
      now=prior.current.end;
      assert.equal(interruptedBefore.observe({connection,snapshot:stale}).state,'paused');
      now=next.now;
      assert.equal(interruptedBefore.observe({connection,snapshot:next.s}).resumeAvailable,compatible);
      assert.equal(interruptedBefore.recoverData({...intent,instanceId:'different'}),false);
      assert.equal(interruptedBefore.recoverData(intent),compatible);
      assert.equal(interruptedBefore.status().ready,compatible);
      if(!compatible)assert.equal(interruptedBefore.resume(incident.incidentId),false);
      now=prior.now;
      const uncertain=createSafetySupervisor({now:()=>now});
      uncertain.observe({connection,snapshot:prior.s});
      now+=500;
      assert.equal(uncertain.observe({connection,snapshot:prior.s,executionUncertain:true}).state,'paused');
      now=next.now;
      assert.equal(uncertain.observe({connection,snapshot:next.s}).ready,false);
      assert.equal(uncertain.recoverData(intent),false);
      assert.ok(uncertain.status().reasons.includes('execution_uncertain'));
    });
  }
  for(const closing of [false,true])test((closing?'Rothera':'legacy')+' stale-before-cutoff requires verified successor evidence and preserves Stop',async()=>{
    const [prior,next]=await run([closing,closing],quarter-20000);
    for(const bad of ['stop','clock','identity','missingTerms','condition','symbol','source','incomplete','stale','skew','hardDisconnect','wrongInstrument','worker','side','receipt']){
      let now=prior.now;
      const store={supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}};
      const supervisor=createSafetySupervisor({now:()=>now,store});
      supervisor.observe({connection,snapshot:prior.s});
      now+=6000;
      const stale={connection,snapshot:{...prior.s,liveUsable:false}};
      supervisor.observe(stale);
      now+=6000;assert.equal(supervisor.observe(stale).state,'paused');
      now=next.now;
      const input=structuredClone({connection,snapshot:next.s}),s=input.snapshot;
      if(bad==='stop')input.collectorStopped=true;
      if(bad==='clock')now=prior.now-1;
      if(bad==='identity')input.identityConflict=true;
      if(bad==='missingTerms')delete s.terms;
      if(bad==='condition')s.terms.condition=s.terms.condition.replace(closing?'at or above':'at least','above');
      if(bad==='symbol')s.quoteStatus.YES.quoteEvidence.symbol='BTC15M-26NOV142345-45';
      if(bad==='source')s.terms.source='spot';
      if(bad==='incomplete')s.quoteStatus.NO.bid=null;
      if(bad==='stale')s.quoteStatus.NO.quoteEvidence.metadataReceivedAt=iso(now-5000);
      if(bad==='skew')s.acquisition.pairSkewMs=25;
      if(bad==='hardDisconnect')input.connection.hardDisconnectSequence=1;
      if(bad==='wrongInstrument')s.quoteStatus.YES.quoteEvidence.instrumentId=prior.current.id;
      if(bad==='worker')delete input.connection.instanceId;
      if(bad==='side')s.quoteStatus.NO.side='YES';
      if(bad==='receipt')s.quoteStatus.YES.quoteEvidence.receivedAt=iso(now-101);
      supervisor.observe(input);
      if(bad==='stop')supervisor.observe({connection,snapshot:next.s});
      assert.equal(supervisor.recoverData({startedAt:base+1000,generation:'fixture',instanceId:'fixture'}),false,bad);
      assert.equal(supervisor.status().ready,false,bad);
      const status=supervisor.status();
      assert.equal(status.resumeAvailable,false,bad);
      assert.equal(Public.publicFeedResumeProof(status),null,bad);
      assert.equal(supervisor.resume(status.incidentId),false,bad);
    }
  });
  test('separate feed health from settlement proof, ratings recovery and rollover report',async()=>{
    for(const {o,s,now,closing,current} of await run([false,true])){
      const binding={sourceUrl:o.sourceUrl,roundKey:o.roundKey,contractFingerprint:Public.contractFingerprint(o)};
      const proof=Proof.captureIdentity(o,binding,now),identity=Settlement.identityFromObservation(o);
      assert.equal(proof?.symbol,current.symbol,'extension settlement identity');
      assert.equal(identity?.symbol,current.symbol,'companion settlement identity');
      assert.equal(Settlement.sanitizeIdentity({...proof,symbol:closing?'KX'+current.symbol:current.symbol.slice(2)}),null);
      const row=frame({...s,observerConnection:connection,providerRunning:false,providerState:'configured_stopped'},now-5,now);
      const report=evaluate(row);
      assert.equal(report.paired,true);assert.equal(report.btcFresh,true);
      assert.equal(report.actualFourQuotes,true,'soak report');
      assert.equal(report.ready,true);
      const unrelated=structuredClone(s);
      for(const q of Object.values(unrelated.quoteStatus))q.quoteEvidence.symbol='BTC15M-26NOV142345-45';
      assert.equal(evaluate(frame({...unrelated,observerConnection:connection},now-5,now)).ready,false);
      const store={supported:true,load:()=>({version:1,activeId:null,incidents:[]}),save(){}};
      const supervisor=createSafetySupervisor({now:()=>now,store});
      supervisor.observe({connection,snapshot:s});
      const held=supervisor.observe({connection,snapshot:s,executionUncertain:true});
      assert.equal(held.ready,false);assert.equal(held.ratingsOnlyReady,true,'ratings only under execution hold');
      assert.equal(held.state,'paused');
      {
        const terminal=structuredClone(current.meta),contract=terminal.event.eventContracts[0];
        terminal.event.state='ARSENAL_EVENT_STATE_INACTIVE';
        Object.assign(contract,{tradability:'EVENT_CONTRACT_TRADABILITY_UNTRADABLE',resolutionTime:iso(current.end),
          settlementTime:iso(current.end+500),expirationValue:contract.floorStrikeValue,multiplier:'1'});
        const time=current.end+1000;
        const receipt=Settlement.parseSettlement(terminal,identity,time);
        assert.equal(receipt?.winner,'YES','short decimal equality');
        assert.equal((await Proof.verifyTerminalProof(proof,{status:'settled',identity,proof:receipt},time))?.winner,'YES');
        assert.equal(await Proof.verifyTerminalProof(proof,{status:'settled',identity,proof:{...receipt,winner:'NO'}},time),null);
        if(closing){
          assert.equal(Settlement.identityFromObservation({...o,pairs:o.pairs.slice(0,1)}),null);
          const modified=structuredClone(terminal);
          modified.event.longDescription+=' Get $1 for every contract you own if your prediction is correct. Or close your position before the event resolves. Additional fees apply. Read the full [contract terms and conditions](https://publicfiles.rotheramarkets.com/contract_terms/BTC-T&C.pdf)';
          assert.equal(Settlement.parseSettlement(modified,identity,time)?.winner,'YES');
          modified.event.longDescription+=' Exception: equality resolves to No.';
          assert.equal(Settlement.parseSettlement(modified,identity,time),null);
        }
        for(const change of [{expirationValue:null},{resolutionTime:iso(current.end-1)},{displayShortName:'$0.2 or above'},
          {displayShortName:'$'+identity.threshold+' or below'},{displayShortName:'$12,34.56 or above'},
          {symbol:'BTC15M-26NOV142345-45'},{exchange:closing?'unknown':'EXCHANGE_SOURCE_ROTHERA'}]){
          const bad=structuredClone(terminal);
          Object.assign(bad.event.eventContracts[0],change);
          assert.equal(Settlement.parseSettlement(bad,identity,time),null);
        }
        contract.expirationValue=contract.floorStrikeValue.replace('.2','.19999999');
        assert.equal(Settlement.parseSettlement(terminal,identity,time)?.winner,'NO');
        contract.expirationValue=contract.floorStrikeValue;
        contract.displayShortName='$'+identity.threshold+' or above';
        assert.equal(Settlement.parseSettlement(terminal,identity,current.end+1000)?.winner,'YES','exact equality on canonical label');
      }
    }
  });
});
