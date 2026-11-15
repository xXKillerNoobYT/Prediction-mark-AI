const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Market = require('../extension/market.js');
const CollectorPolicy = require('../extension/collector-policy.js');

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
        return true;
      }
      messages.push(message);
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
    Market, CollectorPolicy, Acquisition:require('../extension/acquisition.js'),chrome, URL, Date:ClockDate, location,
    ...(options.manual ? {
      Ticket:{create:()=>({read:()=>({binding:{},ticket:{}}),write(){},owns:()=>false,isWriting:()=>false})},
      LiveSync:{create:()=>({status:()=>({kind:'PAUSED',generation:0}),setEnabled(){},inspect(){},pause:reason=>({kind:'PAUSED',reason})})},
    } : {}),
    document:{
      addEventListener(){},
      querySelector(selector) { return selector === 'h1' ? h1 : null; },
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
    receive(message,reply){return contentListener(message,{id:'fixture-extension'},reply);},
    invalidate(target){invalidated=target;},invalidatedSetAttempts:()=>invalidatedSetAttempts,
    clicks:()=>clicks,
    round(title,text){h1.value=title;paragraph.value=text;},
    route(pathname){const url=new URL(pathname,location.origin);location.pathname=url.pathname;location.search=url.search;location.href=url.href;},
    collectNow(){return new Promise(resolve=>contentListener({type:'collectNow'},{id:'fixture-extension'},resolve));},
    capturePair(cycleId=1){return new Promise(resolve=>contentListener({type:'capturePair',generation:'fixture',cycleId},{id:'fixture-extension'},resolve));},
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

test('explicit resume preserves the attempted control and exhausted reload budget',async()=>{
  const f=await fixture({now:Date.parse('2026-11-14T23:45:01Z'),currentControl:true,state:{collectorRecovery:{
    startedAt:0,lastProgressAt:0,reloads:3,lastReloadAt:1,controlAttempted:true,controlCommandId:6,cutoff:Date.parse('2026-11-14T23:45:00Z')}}});
  assert.equal(f.clicks(),0);assert.equal(f.state.collectorRecovery.reloads,3);
  f.setNow(Date.parse('2026-11-14T23:45:02Z'));await f.collectNow();
  assert.equal(f.clicks(),0);assert.equal(f.state.collectorRecovery.reloads,3);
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
  f.setNow(Date.parse('2026-11-14T23:45:06Z'));await f.collectNow();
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

test('a late current-event click waits for navigation and accepts a verified destination without a hub detour',async()=>{
  const now=Date.parse('2026-11-14T23:48:00Z');
  const f=await fixture({now,currentControl:true});assert.equal(f.clicks(),1);
  f.setNow(now+1000);await f.capturePair();
  assert.equal(f.state.collectorStatus,'verifying');assert.equal(f.clicks(),1);assert.equal(f.navigations.length,0);
  f.route('/events/fixture-next');f.round('Loading event',about);f.setNow(now+2000);await f.capturePair(2);
  assert.equal(f.state.collectorStatus,'verifying');assert.equal(f.navigations.length,0);
  f.round('BTC 15 min · 6:45–7:00 PM EST',about.replace('before 6:45 PM','before 7:00 PM').replace('before 6:30 PM','before 6:45 PM'));
  f.setNow(now+3000);const ready=await f.capturePair(3);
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
  f.route(links[1].href);f.setNow(now+12000);const event=await f.capturePair(5);
  assert.equal(event.status,'captured');assert.equal(event.sourceUrl,'https://robinhood.com/events/fixture');
  assert.equal(event.observation.sourceUrl,event.sourceUrl);
  assert.equal(event.generation,'fixture');assert.equal(event.cycleId,5);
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
