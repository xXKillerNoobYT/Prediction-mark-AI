'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {createRequire}=require('node:module');
const {createHistory}=require('../companion/market-context.cjs');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {recommendation}=require('../companion/forecast.cjs');
const Feed=require('../extension/public-quote-feed.js'),Public=require('../extension/public-records.js'),Market=require('../extension/market.js');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=value=>new Date(value).toISOString(),bytes=value=>Buffer.byteLength(JSON.stringify(value));
const EVENT='11111111-1111-4111-8111-111111111111',ID='22222222-2222-4222-8222-222222222222',SLUG='btc-dense-'+EVENT;
const TITLE='BTC 15 min · 6:30–6:45 PM EST',SYMBOL='KXBTC15M-26NOV141845-45';
const ABOUT="Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
const costs=Object.fromEntries(['openingFeeCents','closingFeeCents','settlementFeeCents','runningCostPerRoundCents','marginCents'].map(name=>[name,{status:'assumed',value:2}]));
function denseHistory(){
 const history=createHistory();let at=T;
 const terms=Market.parseAbout(ABOUT,TITLE,null),health={sourceStatus:'fresh',lastReadAt:iso(at),lastSourceUpdateAt:iso(at)};
 let spot={price:'$101.00',observedAt:iso(at),...health};
 let observation=Public.sanitizeObservation({sourceUrl:'https://robinhood.com/events/'+SLUG,title:TITLE,terms,window:terms.window,observedAt:iso(at),sourceHealth:health,
  acquisition:{generation:'dense',cycleId:1,capturedAt:iso(at),eventReadAt:iso(at),spotReadAt:iso(at),status:'paired'},
  pairs:['YES','NO'].map(side=>({side,threshold:'100.00',condition:'or above',bid:59,ask:60}))});
 for(let i=3600;i>=0;i--){const time=T-i*1000;history.ingest({type:'spot',at:iso(time),evidenceReceivedAt:iso(time),spot:{price:'$'+(101+Math.sin(i)*.05).toFixed(2),observedAt:iso(time),lastReadAt:iso(time),lastSourceUpdateAt:iso(time),sourceStatus:'fresh'}});}
 const fmt=value=>new Date(value).toLocaleTimeString('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit'});
 for(let i=10;i>=0;i--){
  const start=Math.floor(T/900000)*900000-i*900000,end=start+900000,time=i?end-1000:T;
  const title='BTC 15 min · '+fmt(start).replace(/ (AM|PM)$/,'')+'–'+fmt(end)+' EST';
  const about="Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+fmt(end)+" EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before "+fmt(start)+" EST on November 14, 2026, then the market resolves to Yes.";
  const parsed=Market.parseAbout(about,title,null);
  const value=Public.sanitizeObservation({...observation,title,terms:parsed,window:parsed.window,observedAt:iso(time),sourceUrl:observation.sourceUrl+'-'+i,sourceHealth:{sourceStatus:'fresh',lastReadAt:iso(time),lastSourceUpdateAt:iso(time)},pairs:observation.pairs.map(q=>({...q,observedAt:iso(time)}))});
  history.ingest({type:'observation',at:iso(time),evidenceReceivedAt:iso(time),observation:value});if(!i)observation=value;
 }
 const meta={event:{id:EVENT,name:TITLE,urlSlugs:[SLUG+'-0'],longDescription:ABOUT,eventContracts:{'0':{id:ID,eventId:EVENT,symbol:SYMBOL,displayShortName:'$100.00 or above',floorStrikeValue:'100.00',openDate:'2026-11-14T23:30:00Z'}}}};
 const raw={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:ID,symbol:SYMBOL,state:'active',yes_bid_price:'0.59',yes_ask_price:'0.60',no_bid_price:'0.39',no_ask_price:'0.40',updated_at:iso(T-100)}}]};
 const records=[...Feed.sanitizeResponse(Feed.classifyRequest('https://api.robinhood.com/prediction-markets/v1/events/'+EVENT),meta,iso(T)),...Feed.sanitizeResponse(Feed.classifyRequest('https://api.robinhood.com/marketdata/event/contract/quotes/v1/?ids='+ID),raw,iso(T))];
 const verified=Feed.readNetwork(observation,{status:'fresh',records},T,Market);assert.equal(verified.status,'verified');
 observation=Public.sanitizeObservation({...observation,pairs:verified.pairs.map(q=>({...q,quoteEvidence:verified.evidence})),exchangeContractId:ID});
 const packet=options=>history.packet(observation,spot,at,{decisionCosts:costs,...options});
 const initial=packet(),rec=recommendation({choice:'YES',probabilityYes:.8,strength:7},initial,{state:'none',hold:false});
 for(let i=0;i<10;i++){const time=T-10000+i*1000;history.ingest({type:'forecast',at:iso(time),evidenceReceivedAt:iso(time),reference:'0'.repeat(63)+i,forecast:{roundKey:observation.roundKey,probabilityYes:.8,kind:'uncalibrated',method:'jev-noul-v1',recommendation:rec,inputAsOf:iso(time),inputHash:'a'.repeat(64)}});}
 return {history,packet,now:()=>at,current:()=>observation,spot:()=>spot,advance(ms=31000){at+=ms;const time=iso(at);spot={...spot,observedAt:time,lastReadAt:time,lastSourceUpdateAt:time};
  observation=Public.sanitizeObservation({...observation,observedAt:time,sourceHealth:{sourceStatus:'fresh',lastReadAt:time,lastSourceUpdateAt:time},acquisition:{...observation.acquisition,cycleId:observation.acquisition.cycleId+1,capturedAt:time,eventReadAt:time,spotReadAt:time},pairs:observation.pairs.map(q=>({...q,observedAt:time,quoteEvidence:{...q.quoteEvidence,sourceUpdatedAt:time,receivedAt:time,validatedAt:time,identityVerifiedAt:time,metadataReceivedAt:time}}))});
  history.ingest({type:'observation',at:time,evidenceReceivedAt:time,observation:{...observation,spotContext:spot}});}};
}
function reply(){return {model:'typesafe/jev-1.14',usage:{cost:.001,input_tokens:100},answers:{action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},settlement_yes:{type:'noul',noul:.806},strength:{type:'score',score:7,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===7?1:0]))}}};}
function freeze(value){if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;}

test('dense legitimate history keeps current facts and original forecasts after optional bars are trimmed',()=>{
 const f=denseHistory(),packet=f.packet();
 assert.ok(bytes(packet)<=49152);assert.equal(packet.current.observation.roundKey,f.current().roundKey);
 assert.equal(packet.roundHistory.forecastsAtIssuance.length,10);assert.equal(packet.roundHistory.priorObservedRounds.length,10);
 assert.ok(packet.contextRetention.droppedOldest.hourMinuteBars>0);
 assert.equal(packet.contextRetention.retained.hourMinuteBars.count,packet.priceHistory.hourMinuteBars.values.length);
 assert.equal(packet.priceHistory.lastMinuteCoverage.sampleCount,packet.priceHistory.lastMinuteSamples.length);
 assert.equal(packet.packetBudget.serializedBytes,bytes(packet));assert.deepEqual(f.packet(),packet);
});

test('layered retention counts add accurately without mutating caller-owned packets',()=>{
 const {fitContextBudget}=require('../companion/context-budget.cjs');
 const input={current:{marker:'CURRENT'},decisionMath:{marker:'MATH'},roundHistory:{forecastsAtIssuance:[{marker:'ORIGINAL'}]},priceHistory:{lastMinuteSamples:[],hourMinuteBars:{values:Array.from({length:40},(_,i)=>({at:iso(T-(40-i)*60000),payload:'x'.repeat(1400)}))},fiveMinuteShortBars:{values:[]}},packetBudget:{maxBytes:49152,serializedBytes:0}};
 const before=structuredClone(input),first=fitContextBudget(freeze(input));assert.deepEqual(input,before);
 const added={...first,archiveMetadata:'x'.repeat(2500)},outerBefore=structuredClone(added),second=fitContextBudget(freeze(added));
 assert.deepEqual(added,outerBefore);assert.deepEqual(second.current,before.current);assert.deepEqual(second.decisionMath,before.decisionMath);assert.deepEqual(second.roundHistory,before.roundHistory);
 const dropped=40-second.priceHistory.hourMinuteBars.values.length;
 assert.equal(second.contextRetention.droppedOldest.hourMinuteBars,dropped);assert.ok(dropped>first.contextRetention.droppedOldest.hourMinuteBars);
 assert.equal(second.contextRetention.retained.hourMinuteBars.count,40-dropped);assert.deepEqual(second.priceHistory.hourMinuteBars.values,before.priceHistory.hourMinuteBars.values.slice(dropped));
 assert.equal(second.contextRetention.retained.hourMinuteBars.from,second.priceHistory.hourMinuteBars.values[0].at);assert.equal(second.packetBudget.serializedBytes,bytes(second));assert.deepEqual(fitContextBudget(second),second);
});

test('packet byte limits include metadata and reject mandatory core overflow',()=>{
 const {fitContextBudget}=require('../companion/context-budget.cjs');
 const packet={current:{marker:'CURRENT'},padding:'',packetBudget:{maxBytes:49152,serializedBytes:49152}};
 packet.padding='x'.repeat(49152-bytes(packet));const before=structuredClone(packet);
 assert.equal(bytes(fitContextBudget(freeze(packet))),49152);assert.deepEqual(packet,before);
 assert.throws(()=>fitContextBudget({...before,padding:before.padding+'x'}),/context budget exceeded/);
});

test('full dense-history provider path refreshes on a second capture and retains the same deadline',async()=>{
 const f=denseHistory(),requests=[];let overflow=false;
 const provider=createProviderSession({getContext:settings=>{const packet=f.packet(settings);return overflow?{...packet,current:{...packet.current,requiredCore:'x'.repeat(50000)}}:{...packet,evidenceAvailability:{...packet.evidenceAvailability,archiveStatus:'recording',importedArchive:{loadedAt:iso(T),partial:false,duplicateRecords:0,withheldForAmbiguousReference:0}}};},now:f.now,requireLive:true,appendForecast:()=>{},getEligibility:()=>({state:'none',hold:false}),schedule:()=>({unref(){}}),cancelSchedule:()=>{},fetchImpl:async(_url,options)=>{requests.push(JSON.parse(options.body));return new Response(JSON.stringify(reply()));}});
 provider.updateSettings({...provider.status().settings,intervalSeconds:30,roundLimit:5});provider.configure({key:'fake-dense-offline-key',commandId:1});provider.control({action:'start',newSession:true,commandId:2});
 assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(requests.length,1);
 const originalSession=provider.status().analysisSession;assert.equal(originalSession.anchorStart,'2026-11-14T23:30:00.000Z');assert.equal(originalSession.deadline,'2026-11-15T00:45:00.000Z');
 assert.equal(requests[0].state.packetBudget.serializedBytes,bytes(requests[0].state));assert.ok(bytes(requests[0].state)<=49152);
 assert.equal(requests[0].state.roundHistory.forecastsAtIssuance.length,10);assert.ok(requests[0].state.candidateFacts);
 f.advance();assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(requests.length,2);assert.equal(requests[1].state.asOf,'2026-11-14T23:34:31.000Z');
 overflow=true;f.advance();assert.deepEqual(await provider.tick(),{status:'context_unavailable',reason:'context_budget_exceeded'});
 const blocked=provider.status();assert.equal(blocked.state,'waiting_for_current_data');assert.equal(blocked.lastForecast,null);assert.equal(blocked.requestInFlight,false);assert.equal(requests.length,2);assert.equal(blocked.analysisSession.deadline,originalSession.deadline);assert.equal(blocked.running,true);
 overflow=false;f.advance();assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(requests.length,3);assert.equal(provider.status().analysisSession.deadline,originalSession.deadline);
 provider.stop();f.advance();assert.equal((await provider.tick()).status,'not_started');assert.equal(requests.length,3);
});

test('raw context route includes archive enrichment in its byte budget and returns sanitized failure',async t=>{
 const f=denseHistory(),source=require.resolve('../companion/server.cjs'),realRequire=createRequire(source),loaded={exports:{}};let overflow=false,calls=0;
 const requireWithHistory=name=>name==='./market-context.cjs'?{createHistory:()=>({ingest(){},packet(_current,_spot,_now,settings){const value=f.packet(settings);return overflow?{...value,current:{...value.current,requiredCore:'x'.repeat(50000)}}:value;}})}:realRequire(name);
 vm.runInNewContext(fs.readFileSync(source,'utf8'),{require:requireWithHistory,module:loaded,__dirname:path.dirname(source),__filename:source,Buffer,URL,structuredClone,AbortController,setTimeout,clearTimeout,setInterval,clearInterval,console,process});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'budget-route-')),server=loaded.exports.createServer({extensionId:'a'.repeat(32),logFile:path.join(dir,'log'),now:f.now,healthIntervalMs:60000,fetchImpl:async()=>{calls++;throw Error('no model call');}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));const resolved=fs.realpathSync(dir);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert.match(path.basename(resolved),/^budget-route-/);fs.rmSync(resolved,{recursive:true,force:true});});
 const get=route=>fetch('http://127.0.0.1:'+server.address().port+route,{headers:{Connection:'close'}});
 const ok=await get('/context');assert.equal(ok.status,200);const packet=await ok.json();assert.ok(packet.evidenceAvailability.importedArchive);assert.equal(packet.packetBudget.serializedBytes,bytes(packet));assert.ok(bytes(packet)<=49152);
 overflow=true;const unavailable=await get('/context');assert.equal(unavailable.status,503);assert.deepEqual(await unavailable.json(),{status:'unavailable',reason:'context_budget_exceeded'});assert.equal((await get('/snapshot')).status,200);assert.equal(calls,0);
});

test('zero countdown ends a context-blocked run before another context build or provider request',async()=>{
 const f=denseHistory();let blocked=false,packets=0,calls=0;
 const provider=createProviderSession({getContext:settings=>{packets++;if(blocked)throw Error('context budget exceeded');return f.packet(settings);},now:f.now,requireLive:true,appendForecast:()=>{},schedule:()=>({unref(){}}),cancelSchedule:()=>{},fetchImpl:async()=>{calls++;return new Response(JSON.stringify(reply()));}});
 provider.updateSettings({...provider.status().settings,intervalSeconds:30,roundLimit:5});provider.configure({key:'fake-deadline-offline-key',commandId:1});provider.control({action:'start',newSession:true,commandId:2});
 assert.equal((await provider.tick()).status,'forecast_recorded');assert.equal(calls,1);
 const deadline=Date.parse(provider.status().analysisSession.deadline);blocked=true;f.advance();
 assert.deepEqual(await provider.tick(),{status:'context_unavailable',reason:'context_budget_exceeded'});assert.equal(calls,1);
 f.advance(deadline-f.now());const reads=packets;assert.equal((await provider.tick()).status,'not_started');assert.equal(packets,reads);assert.equal(calls,1);
 const done=provider.status();assert.equal(done.running,false);assert.equal(done.requestInFlight,false);assert.equal(done.analysisSession.phase,'completed');
});
