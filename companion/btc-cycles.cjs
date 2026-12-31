'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {sourceFresh} = require('../extension/public-records.js');
const {roundKey} = require('../extension/market.js');

const SLOTS = 1344, WINDOW = 900000, FRESH = 5000;
const STEP = 5, LEGACY_STEP = 30, LEGACY_COUNT = 29;
const checkpoints = Array.from({length:169}, (_, i) => 870 - STEP*i);
const cents = value => Math.round(Number(value.replace(/[$,]/g,''))*100);
const sideOf = gap => gap > 0 ? 'YES' : gap < 0 ? 'NO' : null;

function validEventIdentity(event,index) {
  const {pairs,terms,roundKey,exchangeContractId,conflicts}=event;
  return index?.status==='observed' && typeof index.usd==='number' && index.usd>0 && index.usd<1e9
    && Math.round(index.usd*100)/100===index.usd && terms && roundKey && exchangeContractId && !conflicts.length
    && pairs.length===2 && ['YES','NO'].every(side=>pairs.some(pair=>pair.side===side))
    && !!pairs[0].quoteEvidence?.eventId && pairs.every(pair=>pair.provenance==='companion-public-book'
      && pair.quoteEvidence?.instrumentId===exchangeContractId && pair.quoteEvidence?.eventId===pairs[0].quoteEvidence.eventId
      && pair.quoteEvidence?.eventState==='ARSENAL_EVENT_STATE_ACTIVE'
      && pair.quoteEvidence?.contractTradability==='EVENT_CONTRACT_TRADABILITY_TRADABLE');
}

function validEventBook(event,index) {
  return validEventIdentity(event,index) && event.pairs.every(pair=>Number.isFinite(pair.bid) && Number.isFinite(pair.ask));
}

function validChartBook(event,index,read,now) {
  if (validEventBook(event,index)) return true;
  if (!validEventIdentity(event,index)) return false;
  const start=Date.parse(event.window?.start), symbol=event.pairs[0].quoteEvidence.symbol;
  const sourceAt=event.sourceHealth?.lastSourceUpdateAt;
  const routeId=event.eventId;
  const uuidRoute=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(routeId||'');
  if (uuidRoute && routeId.toLowerCase()!==event.pairs[0].quoteEvidence.eventId.toLowerCase()) return false;
  const quotes=event.pairs.flatMap(({bid,ask})=>[bid,ask]);
  const present=value=>Number.isFinite(value)&&value>=0&&value<=100;
  return quotes.every(value=>value===null||present(value)) && quotes.some(present)
    && event.pairs.every(pair=>{
      const evidence=pair.quoteEvidence;
      return evidence.kind==='companion-public-book' && evidence.symbol===symbol && !!symbol
        && evidence.roundKey===event.roundKey && evidence.sourceUrl===event.sourceUrl
        && pair.observedAt===sourceAt && evidence.sourceUpdatedAt===sourceAt
        && ['identityVerifiedAt','metadataReceivedAt','receivedAt','validatedAt'].every(field=>{
          const clock=Date.parse(evidence[field]);
          return clock>=start && clock<=read && now-clock<FRESH;
        });
    });
}

function pairBinding(event) {
  const acquisition=event?.acquisition;
  return acquisition?.status==='paired' ? JSON.stringify([event.roundKey,acquisition.generation,acquisition.cycleId,
    acquisition.eventReadAt,acquisition.spotReadAt,acquisition.capturedAt]) : null;
}

function summarize({end, target, prices}) {
  // A suffix can prove a crossing despite a gap. Only uninterrupted coverage proves no crossing.
  let index = prices.length - 1, next = end, covered = true;
  const later = {YES:-Infinity,NO:-Infinity};
  const points = Array(checkpoints.length);
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    const at = end - checkpoints[i]*1000;
    while (index >= 0 && prices[index][0] > at) {
      const [read, source, price] = prices[index--];
      if (source + FRESH < next) covered = false;
      const side = sideOf(price - target);
      if (side) later[side] = Math.max(later[side],source);
      next = read;
    }
    if (index < 0) break;
    const [,source,price] = prices[index];
    const side = sideOf(price - target);
    if (!side || source + FRESH <= at) continue;
    const oppositeAt = later[side === 'YES' ? 'NO' : 'YES'];
    points[i] = {side, crossed:oppositeAt > at ? true : oppositeAt === -Infinity && covered && source + FRESH >= next ? false : null};
  }
  return points;
}

const CHART_LIMIT = 672;
function chartHistory(rows, saved) {
  // Distribute the starting rates evenly. Existing bits occupy the newest
  // slots exactly as if they had arrived one at a time.
  function slots(rate, bits) {
    if (typeof bits !== 'string' || bits.length > CHART_LIMIT || /[^01]/.test(bits)) throw Error('invalid chart series');
    let prefix = '';
    for (let i=bits.length;i<CHART_LIMIT;i++) prefix += Math.round((i+1)*rate)-Math.round(i*rate);
    return prefix + bits;
  }
  const size = saved?.YES?.length ?? checkpoints.length;
  if (saved && (saved.NO?.length !== size || ![LEGACY_COUNT,checkpoints.length].includes(size))) throw Error('invalid chart grid');
  const legacy = size === LEGACY_COUNT;
  const series = side => {
    const anchors = Array.from({length:size},(_,i)=>{
      const rate = (840-i*(legacy?LEGACY_STEP:STEP))/840;
      const line = saved ? saved[side][i] : {cross:'',win:''};
      return {cross:slots(rate,line.cross),win:slots(1-rate/2,line.win)};
    });
    if (!legacy) return anchors;
    const span = LEGACY_STEP/STEP;
    return checkpoints.map((_,i)=>{
      const left = Math.floor(i/span), fraction = (i%span)/span;
      if (!fraction) return anchors[left];
      const interpolate = key => slots(((1-fraction)*hits(anchors[left][key])+fraction*hits(anchors[left+1][key]))/CHART_LIMIT,'');
      return {cross:interpolate('cross'),win:interpolate('win')};
    });
  };
  const history = {YES:series('YES'),NO:series('NO')};
  for (const row of rows) appendChart(history,row);
  return history;
}

function* chartResults({points,winner,chartWinner = null}) {
  const closeSide = chartWinner ?? winner;
  const stride = points.length<=LEGACY_COUNT ? LEGACY_STEP/STEP : 1;
  if (stride===1 && points.length!==checkpoints.length) throw Error('invalid cycle checkpoint grid');
  for (let index=0;index<points.length;index++) {
    const i = index*stride;
    const point = points[index];
    if (point?.side !== 'YES' && point?.side !== 'NO') continue;
    const cross = typeof point.crossed === 'boolean' ? Number(point.crossed) : null;
    const win = closeSide === 'YES' || closeSide === 'NO' ? Number(closeSide === point.side) : null;
    if (cross !== null || win !== null) yield {i,side:point.side,cross,win};
  }
}

function appendChart(history,row) {
  let contributed = false;
  for (const {i,side,cross,win} of chartResults(row)) {
    const line = history[side][i];
    if (cross !== null) line.cross = (line.cross + cross).slice(-CHART_LIMIT);
    if (win !== null) line.win = (line.win + win).slice(-CHART_LIMIT);
    contributed = true;
  }
  return contributed;
}

function curve(rows, side) {
  return chartCurve(chartHistory(rows)[side]).points;
}

const hits = bits => bits.replaceAll('0','').length;
function chartCurve(series) {
  const plotPoints = [];
  const points = checkpoints.map((secondsLeft,i) => {
    const {cross,win} = series[i];
    const crossHits = hits(cross), winHits = hits(win);
    plotPoints.push({crossHits,winHits});
    return {secondsLeft, crossPercent:Math.round(100*crossHits/cross.length),
      winPercent:Math.round(100*winHits/win.length), crossCount:cross.length, winCount:win.length};
  });
  return {points,plotPoints};
}

// Use the most recently reached checkpoint, never one later in the round.
function activeCheckpoint(remaining) {
  return remaining >= 30000 && remaining <= 870000 ? Math.ceil(remaining/(STEP*1000))*STEP : null;
}

function currentStats(snapshot) {
  if (!snapshot?.side || !snapshot.checkpointSeconds) return null;
  const index = snapshot.points.findIndex(p => p.secondsLeft === snapshot.checkpointSeconds);
  if (index < 0) return null;
  const point = snapshot.points[index];
  const active = {side:snapshot.side,...point};
  if (!Object.hasOwn(snapshot,'plotPoints')) return active;
  if (!Array.isArray(snapshot.plotPoints) || snapshot.plotPoints.length !== snapshot.points.length) return null;
  const exact = snapshot.plotPoints[index];
  if (!validHits(exact?.crossHits,point.crossCount) || !validHits(exact?.winHits,point.winCount)) return null;
  const {crossHits,winHits} = exact;
  const crossPercent = 100*crossHits/point.crossCount, winPercent = 100*winHits/point.winCount;
  if (Math.round(crossPercent) !== point.crossPercent || Math.round(winPercent) !== point.winPercent) return null;
  return {...active,crossHits,winHits,crossPercent,winPercent};
}

const validHits = (hits,count) => count === CHART_LIMIT && Number.isInteger(hits) && hits >= 0 && hits <= count;

function forecastStats(stats) {
  if (!stats || !['YES','NO'].includes(stats.side) || !checkpoints.includes(stats.secondsLeft)) return {};
  const {side,secondsLeft,crossPercent,winPercent,crossCount,winCount,crossHits,winHits} = stats;
  const exact = Object.hasOwn(stats,'crossHits') || Object.hasOwn(stats,'winHits');
  const valid = (count,rate,hits) => exact
    ? validHits(hits,count) && rate === 100*hits/count
    : count === CHART_LIMIT && Number.isInteger(rate) && rate >= 0 && rate <= 100;
  if (!valid(crossCount,crossPercent,crossHits) || !valid(winCount,winPercent,winHits)) return {};
  return {btcCycleStats:{side,secondsLeft,crossPercent,winPercent,crossCount,winCount,...(exact?{crossHits,winHits}:{}),
    use:'Rolling estimates only. Neither verified trade results nor execution authorization.'}};
}

function closingSide({end,target,prices},maxAge=FRESH) {
  const last = prices.findLast(p => Array.isArray(p) && p.length === 3 && p.every(Number.isSafeInteger)
    && p[1] >= end-maxAge && p[1] <= p[0] && p[0] < end && p[0]-p[1] < FRESH && p[2] > 0);
  return last ? (last[2] >= target ? 'YES' : 'NO') : null;
}

function chartCloseSide(cycle) {
  return closingSide(cycle,WINDOW);
}

function createBtcCycles(file) {
  let db, saveChart, unavailable = false, current = null, live = null, curves;
  const rows = new Map();
  let history = chartHistory([]);
  let lastResultCycleEnd = null;

  function open() {
    if (db) return;
    if (file !== ':memory:') {
      const parent = path.dirname(file);
      if (fs.realpathSync(parent) !== path.resolve(parent)) throw Error('unsafe cycle directory');
      for (const suffix of ['', '-journal','-wal','-shm']) {
        const stat = fs.lstatSync(file+suffix,{throwIfNoEntry:false});
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('unsafe cycle storage');
      }
    }
    const {DatabaseSync} = require('node:sqlite');
    db = new DatabaseSync(file);
    // Never reinterpret the legacy spot series or its official settlement labels.
    db.exec('PRAGMA trusted_schema=OFF; CREATE TABLE IF NOT EXISTS event_cycles ('+
      'id TEXT PRIMARY KEY, end INTEGER UNIQUE, target INTEGER, condition TEXT, prices TEXT, points TEXT, winner TEXT, chart_winner TEXT)');
    if (!db.prepare("SELECT name FROM pragma_table_info('event_cycles') WHERE name='chart_winner'").get()) {
      db.exec('ALTER TABLE event_cycles ADD COLUMN chart_winner TEXT');
    }
    // Backfill only unresolved, completed event rows from the one-second rule.
    // Stream prices once to bound memory.
    if (db.prepare('PRAGMA user_version').get().user_version === 0) {
      db.exec('BEGIN');
      const recovered = [];
      const nextCycle = db.prepare('SELECT id,end,target,prices FROM event_cycles '+
        'WHERE points IS NOT NULL AND winner IS NULL AND end>? ORDER BY end LIMIT 1');
      let end = Number.MIN_SAFE_INTEGER, row;
      while ((row = nextCycle.get(end))) {
        end = row.end;
        const side = closingSide({...row,prices:JSON.parse(row.prices)});
        if (side) recovered.push([side,row.id]);
      }
      const update = db.prepare('UPDATE event_cycles SET winner=? WHERE id=?');
      for (const pair of recovered) update.run(...pair);
      db.exec('PRAGMA user_version=1; COMMIT');
    }
    for (const row of db.prepare('SELECT id,end,target,condition,points,winner,chart_winner AS chartWinner FROM event_cycles ORDER BY end').all()) {
      if (row.points === null) {
        current = {...row,prices:JSON.parse(db.prepare('SELECT prices FROM event_cycles WHERE id=?').get(row.id).prices)};
      } else rows.set(row.id,{...row,points:JSON.parse(row.points)});
    }
    if (rows.size > SLOTS) throw Error('cycle limit exceeded');
    // Bootstrap from held event evidence once. Subsequent closes persist the
    // chart atomically with the raw row so a restart cannot count it twice.
    db.exec('CREATE TABLE IF NOT EXISTS event_chart (id INTEGER PRIMARY KEY, history TEXT NOT NULL, last_result_cycle_end INTEGER)');
    if (!db.prepare("SELECT name FROM pragma_table_info('event_chart') WHERE name='last_result_cycle_end'").get()) {
      db.exec('ALTER TABLE event_chart ADD COLUMN last_result_cycle_end INTEGER');
    }
    saveChart = db.prepare('INSERT OR REPLACE INTO event_chart(id,history,last_result_cycle_end) VALUES(1,?,?)');
    const saved = db.prepare('SELECT history,last_result_cycle_end FROM event_chart WHERE id=1').get();
    history = saved ? chartHistory([],JSON.parse(saved.history)) : chartHistory(rows.values());
    lastResultCycleEnd = saved?.last_result_cycle_end ??
      [...rows.values()].findLast(row=>!chartResults(row).next().done)?.end ?? null;
    const encoded = JSON.stringify(history);
    if (!saved || encoded !== saved.history || lastResultCycleEnd !== saved.last_result_cycle_end) {
      saveChart.run(encoded,lastResultCycleEnd);
    }
  }

  function advance(now) {
    if (!current || now < current.end) return;
    const {id,end,condition,target} = current;
    const points = summarize(current);
    db.exec('BEGIN');
    const winner = closingSide(current), chartWinner = chartCloseSide(current);
    db.prepare('UPDATE event_cycles SET points=?,winner=?,chart_winner=? WHERE id=?').run(JSON.stringify(points),winner,chartWinner,id);
    const row = {id,end,condition,target,points,winner,chartWinner};
    rows.set(id,row);
    if (appendChart(history,row)) lastResultCycleEnd = end;
    saveChart.run(JSON.stringify(history),lastResultCycleEnd);
    if (rows.size > SLOTS) {
      const oldest = rows.keys().next().value;
      db.prepare('DELETE FROM event_cycles WHERE id=?').run(oldest);
      rows.delete(oldest);
    }
    db.exec('COMMIT');
    current = live = curves = null;
  }

  function writeRead(event, index, read, now, capture, binding) {
    advance(now);
    const end = Date.parse(event?.window?.end), start = end - WINDOW;
    const id = event?.roundKey;
    if (!id || !event.terms || event.conflicts.length || Date.parse(event.window.start) !== start || end <= now ||
        index?.status !== 'observed' || read !== Date.parse(event.observedAt) ||
        !(index.usd > 0 && index.usd < 1e9 && Math.round(index.usd*100)/100 === index.usd) ||
        !(read >= start && read <= now && now-read < FRESH) || rows.has(id)) return;
    const target = cents(event.threshold), condition = event.terms.condition;
    if (!Number.isSafeInteger(target) || target <= 0) return;
    if (!current) {
      open();
      if (rows.size && [...rows.values()].at(-1).end > start) return;
      db.prepare("INSERT INTO event_cycles(id,end,target,condition,prices) VALUES(?,?,?,?,'[]')").run(id,end,target,condition);
      current = {id,end,target,condition,prices:[]};
    }
    if (id !== current.id || end !== current.end || target !== current.target || condition !== current.condition) return;
    const price = Math.round(index.usd*100);
    const last = current.prices.at(-1);
    if (last && (read < last[1] || now < last[0])) return false;
    if (last && read===last[1]) {
      if (!binding || last[2]!==price || live?.read===read && live.capture!==capture) return false;
    } else {
      current.prices.push([now,read,price]);
      db.prepare('UPDATE event_cycles SET prices=? WHERE id=?').run(JSON.stringify(current.prices),id);
    }
    live = {at:now,read,side:sideOf(price-current.target),expires:read+FRESH,capture,binding};
    return true;
  }

  function observe(event, index, now) {
    const binding=pairBinding(event);
    if (!binding || index?.status!=='observed') {
      advance(now);
      if (live?.binding) live=null;
      return false;
    }
    const {generation,cycleId,eventReadAt}=event.acquisition;
    return writeRead(event,index,Date.parse(eventReadAt),now,JSON.stringify([generation,cycleId]),binding);
  }

  function observeEvent(event, index, read, now, generation, cycleId) {
    if (!validChartBook(event,index,read,now) || Date.parse(event.sourceHealth?.lastReadAt)!==read
      || !sourceFresh(event.sourceHealth,read)) return false;
    const start=Date.parse(event.window?.start);
    const clocks=[Date.parse(event.sourceHealth.lastSourceUpdateAt),...event.pairs.map(pair=>Date.parse(pair.observedAt))];
    if (!clocks.every(time=>time>=start && time<=read && now-time<FRESH)) return false;
    return writeRead(event,index,read,now,JSON.stringify([generation,cycleId]),null);
  }

  // Replay the first modeled fill per market as a hold, regardless of shadow exits.
  // Only advance() supplies the observed outcome. Broker settlements never enter here.
  function simulatedIntervals(history,now) {
    if (unavailable) return null;
    const buckets = [], seen = new Set();
    const time = r => Date.parse(r.entry?.fill?.at);
    for (const round of history.filter(r=>r.entry?.fill).sort((a,b)=>time(a)-time(b))) {
      const {identity,entry,policy} = round;
      if (!identity || policy.id!=='ev-entry-action-v3' || policy.minRating!==7 ||
          entry.action!=='BUY' || !(entry.strength>=7 && entry.strength<=10) ||
          !['YES','NO'].includes(entry.side) || entry.quantity!==1 || entry.fill.quantity!==1) continue;
      const id = roundKey(identity.window,identity.threshold,identity.sourceUrl), row = rows.get(id);
      if (!row || seen.has(id) || row.condition!==identity.condition || row.target!==cents(identity.threshold) ||
          row.end!==Date.parse(identity.window.end) || row.end>now) continue;
      const at = time(round), start = row.end-WINDOW, price = entry.fill.priceCents;
      if (!(at>Date.parse(entry.preparedAt) && at>=start && at<row.end) ||
          price!==entry.limitCents || !Number.isInteger(price) || price<1 || price>99) continue;
      seen.add(id);
      const index = Math.floor((at-start)/30000);
      const bucket = buckets[index] ??= {index,wins:0,losses:0,unknown:0,netCents:0};
      if (!['YES','NO'].includes(row.winner)) {
        bucket.unknown++;
        bucket.netCents = null;
        continue;
      }
      const win = entry.side===row.winner;
      bucket[win?'wins':'losses']++;
      const fees = [policy.entryFeeCents,policy.settlementFeeCents];
      if (!fees.every(f=>Number.isFinite(f) && f>=0)) bucket.netCents = null;
      if (bucket.netCents!==null) bucket.netCents += (win?100:0)-price-fees[0]-fees[1];
    }
    return buckets.filter(Boolean);
  }

  function snapshot(now, stopped, forecastObservation) {
    const matching = forecastObservation===undefined || !!live?.binding && live.binding===pairBinding(forecastObservation);
    const side = matching && !stopped && live && current && now >= live.at && now < current.end && live.expires > now
      ? live.side : null;
    const remaining = current ? current.end - now : 0;
    const checkpointSeconds = stopped ? null : activeCheckpoint(remaining);
    const recordedCycles = CHART_LIMIT;
    curves ??= {YES:chartCurve(history.YES),NO:chartCurve(history.NO)};
    const lastResultCycleEndAt = lastResultCycleEnd === null ? null : new Date(lastResultCycleEnd).toISOString();
    return {recordedCycles,side,checkpointSeconds,...curves[side || 'YES'],lastResultCycleEndAt};
  }

  function close() {
    unavailable = true;
    db?.close();
    db = null;
  }

  function guard(fn) {
    return (...args) => {
      if (!unavailable) {
        try { return fn(...args); }
        catch { close(); }
      }
      return null;
    };
  }
  if (file === ':memory:' || fs.existsSync(path.dirname(file))) guard(open)();
  return {observe:guard(observe),observeEvent:guard(observeEvent),advance:guard(advance),snapshot:guard(snapshot),simulatedIntervals,
    stop(){live = null;},close};
}
function correlation(samples) {
  const count=samples.length;
  if(count<3||samples.every(([x])=>x===samples[0][0])||samples.every(([,y])=>y===samples[0][1])){
    return {count,correlation:null};
  }
  const xMean=samples.reduce((sum,[x])=>sum+x,0)/count;
  const yMean=samples.reduce((sum,[,y])=>sum+y,0)/count;
  let xx=0,yy=0,xy=0;
  for(const [x,y] of samples){
    xx+=(x-xMean)**2;
    yy+=(y-yMean)**2;
    xy+=(x-xMean)*(y-yMean);
  }
  const r=xy/Math.sqrt(xx*yy);
  return {count,correlation:Number.isFinite(r)?Math.max(-1,Math.min(1,r)):null};
}

// Prices are sampled by local read time. Neither clock proves when the chart's
// upstream index moved. Keep this separate from forecasts and cycle payouts.
function createBtcComparison(){
  const minutes=new Map(),horizonMinutes=1440;
  let prior=null,latest=null,reason='missing',generation=null,cycle=0,command=null,lastMinute;
  function trim(minute){
    if(minutes.size&&minute<lastMinute){
      minutes.clear();prior=null;latest=null;reason='stale';
    }
    lastMinute=minute;
    for(const key of minutes.keys()){
      if(key>minute-horizonMinutes)break;
      minutes.delete(key);
    }
  }
  function observe(event,index,now,commandId=0){
    const a=event.acquisition,spot=event.spotContext;
    const minute=Math.floor(now/60000);
    trim(minute);
    if(!minutes.has(minute))minutes.set(minute,{missing:0,ambiguous:0,stale:0,crossWindow:0});
    const bucket=minutes.get(minute);
    latest=null;
    function exclude(key){
      reason=key;
      bucket[key]++;
      if(key!=='stale')prior=null;
    }
    if(!a)return exclude('missing');
    if(generation!==a.generation||command!==commandId){
      generation=a.generation;command=commandId;cycle=0;prior=null;
    }
    if(a.cycleId<=cycle)return exclude('stale');
    cycle=a.cycleId;
    if(!index||index.status==='missing'||!spot||!event.terms||!event.roundKey||!event.exchangeContractId)return exclude('missing');
    if(!validEventBook(event,index)||typeof spot.price!=='string'
      ||!/^\$(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2})(?:\.\d{2})?$/.test(spot.price))return exclude('ambiguous');
    const start=Date.parse(event.window.start),end=Date.parse(event.window.end);
    const read=Date.parse(a.eventReadAt),spotRead=Date.parse(a.spotReadAt);
    const times=[read,spotRead,Date.parse(event.sourceHealth?.lastSourceUpdateAt),Date.parse(spot.lastSourceUpdateAt),
      ...event.pairs.map(p=>Date.parse(p.observedAt))];
    if(now>=end||times.some(t=>t<start||t>=end))return exclude('crossWindow');
    if(a.status!=='paired'||Math.abs(read-spotRead)>2000||event.observedAt!==a.eventReadAt
      ||event.sourceHealth?.lastReadAt!==a.eventReadAt||spot.observedAt!==a.spotReadAt||spot.lastReadAt!==a.spotReadAt
      ||!sourceFresh(event.sourceHealth,read)||!sourceFresh(spot,spotRead)
      ||!times.every(t=>now>=t&&now-t<FRESH)||prior&&(read<=prior.read||spotRead<=prior.spotRead))return exclude('stale');
    const key=JSON.stringify([generation,command,event.roundKey,event.exchangeContractId,event.pairs[0].quoteEvidence.eventId,event.terms.condition]);
    const continuous=prior?.key===key&&read-prior.read<FRESH;
    const changed=continuous?(prior.usd===index.usd?prior.changed:read):null;
    prior={key,read,spotRead,usd:index.usd,changed};
    // The chart tracks each verified display read. Movement and minute sampling
    // are additional requirements for the comparison series only.
    if(changed===null||now-changed>=FRESH){
      exclude('stale');
      return index;
    }
    const sample={eventUsd:index.usd,spotUsd:cents(spot.price)/100,eventObservedAt:a.eventReadAt,spotObservedAt:a.spotReadAt};
    latest={sample,until:Math.min(end,Math.min(changed,...times)+FRESH)};
    const slot=Math.floor(read/60000),offset=slot*60000;
    // Ignore late arrivals and never carry a value through a gap.
    if(read-offset<FRESH&&spotRead>=offset&&spotRead-offset<FRESH&&slot===minute&&!bucket.sample){
      bucket.sample=sample;
      bucket.key=key;
    }
    return index;
  }
  function snapshot(now,activeGeneration,commandId=0){
    trim(Math.floor(now/60000));
    const excluded={missing:0,ambiguous:0,stale:0,crossWindow:0};
    const returns=new Map();
    for(const [minute,bucket] of minutes){
      for(const key of Object.keys(excluded))excluded[key]+=bucket[key];
      const before=minutes.get(minute-1);
      if(!bucket.sample||bucket.key!==before?.key)continue;
      returns.set(minute,{key:bucket.key,event:bucket.sample.eventUsd/before.sample.eventUsd-1,
        spot:bucket.sample.spotUsd/before.sample.spotUsd-1});
    }
    const lags=[0,1,3,5].map(minutes=>{
      const event=[],spot=[];
      for(const [time,current] of returns){
        const earlier=returns.get(time-minutes);
        if(earlier?.key!==current.key)continue;
        event.push([earlier.event,current.spot]);
        spot.push([earlier.spot,current.event]);
      }
      return {minutes,eventLeads:correlation(event),spotLeads:correlation(spot)};
    });
    const inactive=!activeGeneration||generation!==activeGeneration||command!==commandId;
    const live=!inactive&&latest&&now>=Math.max(prior.read,prior.spotRead)&&now<latest.until;
    return {status:live?'observing':'pending',reason:live?null:inactive?'inactive':latest?'stale':reason,
      asOf:new Date(now).toISOString(),returnMinutes:1,horizonMinutes,latest:live?latest.sample:null,lags,excluded};
  }
  return {observe,snapshot};
}

module.exports = {createBtcComparison, createBtcCycles, currentStats, forecastStats, activeCheckpoint, summarize, chartCloseSide, curve, expandChartHistory:saved=>chartHistory([],saved)};
