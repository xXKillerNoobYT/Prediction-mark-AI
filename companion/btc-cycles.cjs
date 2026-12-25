'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Market = require('../extension/market.js');
const {sourceFresh} = require('../extension/public-records.js');

const SLOTS = 672, WINDOW = 900000, FRESH = 5000;
const checkpoints = Array.from({length:29}, (_, i) => 870 - 30*i);
const cents = value => Math.round(Number(value.replace(/[$,]/g,''))*100);
const sideOf = gap => gap > 0 ? 'YES' : gap < 0 ? 'NO' : null;

function summarize({end, target, prices}) {
  // A suffix can prove a crossing despite a gap. Only uninterrupted coverage proves no crossing.
  let index = prices.length - 1, next = end, covered = true;
  const later = new Set();
  const points = [];
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    const at = end - checkpoints[i]*1000;
    while (index >= 0 && prices[index][0] > at) {
      const [read, source, price] = prices[index--];
      if (source + FRESH < next) covered = false;
      later.add(sideOf(price - target));
      next = read;
    }
    if (index < 0) break;
    const [,source,price] = prices[index];
    const side = sideOf(price - target);
    if (!side || source + FRESH <= at) continue;
    const crossed = later.has(side === 'YES' ? 'NO' : 'YES');
    points[i] = {side, crossed:crossed ? true : covered && source + FRESH >= next ? false : null};
  }
  return points;
}

function curve(rows, side) {
  const warmup = 100;
  return checkpoints.map((secondsLeft,i) => {
    const rate = (secondsLeft - 30)/840;
    let crosses = 0, wins = 0, crossCount = 0, winCount = 0;
    for (const row of rows) {
      const point = row.points[i];
      if (point?.side !== side) continue;
      if (point.crossed !== null) {
        crossCount++;
        if (point.crossed) crosses++;
      }
      if (row.winner) {
        winCount++;
        if (row.winner === side) wins++;
      }
    }
    const percent = (hits,count,seed) => {
      const mock = Math.max(0,warmup-count);
      return Math.round(100*(hits + mock*seed)/(count+mock));
    };
    return {secondsLeft, crossPercent:percent(crosses,crossCount,rate),
      winPercent:percent(wins,winCount,1-rate/2), crossCount, winCount};
  });
}

function currentStats(snapshot) {
  if (!snapshot?.side || !snapshot.checkpointSeconds) return null;
  const point = snapshot.points.find(p => p.secondsLeft === snapshot.checkpointSeconds);
  return point ? {side:snapshot.side,...point,crossCount:Math.max(100,point.crossCount),
    winCount:Math.max(100,point.winCount)} : null;
}

function forecastStats(stats) {
  if (!stats || !['YES','NO'].includes(stats.side) || !checkpoints.includes(stats.secondsLeft)) return {};
  const {side,secondsLeft,crossPercent,winPercent,crossCount,winCount} = stats;
  const valid = (n,p) => Number.isInteger(n) && n >= 100 && n <= SLOTS &&
    Number.isInteger(p) && p >= 0 && p <= 100;
  if (!valid(crossCount,crossPercent) || !valid(winCount,winPercent)) return {};
  return {btcCycleStats:{side,secondsLeft,crossPercent,winPercent,crossCount,winCount,
    use:'Rolling estimates only. Neither verified trade results nor execution authorization.'}};
}

function createBtcCycles(file) {
  let db, unavailable = false, current = null, live = null, curves;
  const rows = new Map();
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
    db.exec('PRAGMA trusted_schema=OFF; CREATE TABLE IF NOT EXISTS cycles ('+
      'id TEXT PRIMARY KEY, end INTEGER UNIQUE, target INTEGER, condition TEXT, prices TEXT, points TEXT, winner TEXT, resolved INTEGER)');
    for (const row of db.prepare('SELECT id,end,target,condition,points,winner,resolved FROM cycles ORDER BY end').all()) {
      if (row.points === null) {
        current = {...row,prices:JSON.parse(db.prepare('SELECT prices FROM cycles WHERE id=?').get(row.id).prices)};
      } else rows.set(row.id,{...row,points:JSON.parse(row.points)});
    }
    if (rows.size > SLOTS) throw Error('cycle limit exceeded');
  }

  function advance(now) {
    if (!current || now < current.end) return;
    const {id,end,condition,target} = current;
    const points = summarize(current);
    db.exec('BEGIN');
    db.prepare('UPDATE cycles SET points=? WHERE id=?').run(JSON.stringify(points),id);
    db.exec('DELETE FROM cycles WHERE id IN (SELECT id FROM cycles ORDER BY end DESC LIMIT -1 OFFSET '+SLOTS+'); COMMIT');
    rows.set(id,{id,end,condition,target,points});
    if (rows.size > SLOTS) rows.delete(rows.keys().next().value);
    current = live = curves = null;
  }

  function observe(event, spot, now) {
    advance(now);
    const end = Date.parse(event?.window?.end), start = end - WINDOW;
    const id = event?.roundKey;
    const observed = Date.parse(event?.observedAt);
    const read = Date.parse(event?.sourceHealth?.lastReadAt ?? event?.observedAt);
    live = null;
    if (!id || !event.terms || event.conflicts.length || start > now || end <= now ||
        !(observed >= start && observed <= now && now-observed < FRESH) ||
        !(read >= start && read <= now && now-read < FRESH) || rows.has(id)) return;
    if (!current) {
      open();
      const target = cents(event.threshold), condition = event.terms.condition;
      db.prepare("INSERT INTO cycles(id,end,target,condition,prices) VALUES(?,?,?,?,'[]')").run(id,end,target,condition);
      current = {id,end,target,condition,prices:[]};
    }
    const pairedBtc = event.acquisition?.status === 'paired' && event.spotContext &&
      event.spotContext.observedAt === spot?.observedAt && event.spotContext.price === spot?.price &&
      event.spotContext.lastSourceUpdateAt === spot?.lastSourceUpdateAt;
    if (id !== current.id || event.terms.condition !== current.condition ||
        (!pairedBtc && spot?.sourceEvidence?.kind !== 'robinhood-public-btc') || !sourceFresh(spot,now) ||
        !(Date.parse(spot.observedAt) <= now)) return;
    const source = Date.parse(spot.lastSourceUpdateAt), price = cents(spot.price);
    if (source < start || !Number.isSafeInteger(price) || price <= 0) return;
    const last = current.prices.at(-1);
    if (last && (source < last[1] || now < last[0])) return;
    if (!last || source > last[1]) {
      current.prices.push([now,source,price]);
      db.prepare('UPDATE cycles SET prices=? WHERE id=?').run(JSON.stringify(current.prices),id);
    } else if (last[2] !== price) return;
    live = {at:now,side:sideOf(price-current.target),expires:Math.min(source,read,observed)+FRESH};
  }

  function settle(result, now) {
    advance(now);
    const id = Market.roundKey(result.window,result.threshold,result.sourceUrl);
    const row = rows.get(id), at = Date.parse(result.observedAt);
    if (!row || result.condition !== row.condition || !['YES','NO'].includes(result.winner) ||
        !(at >= row.end && at <= now) || at < row.resolved) return;
    const winner = at === row.resolved && row.winner !== result.winner ? null : result.winner;
    if (winner === row.winner && at === row.resolved) return;
    db.prepare('UPDATE cycles SET winner=?,resolved=? WHERE id=?').run(winner,at,id);
    Object.assign(row,{winner,resolved:at});
    curves = null;
  }

  function snapshot(now, stopped) {
    const side = !stopped && live && current && now >= live.at && now < current.end && live.expires > now
      ? live.side : null;
    const remaining = current ? current.end - now : 0;
    const checkpointSeconds = !stopped && remaining >= 30000 && remaining <= 870000
      ? Math.ceil(remaining/30000)*30 : null;
    const recordedCycles = rows.size;
    curves ??= {YES:curve([...rows.values()],'YES'),NO:curve([...rows.values()],'NO')};
    return {recordedCycles,side,checkpointSeconds,points:curves[side || 'YES']};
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
  if (fs.existsSync(file)) guard(open)();
  return {observe:guard(observe),advance:guard(advance),settle:guard(settle),snapshot:guard(snapshot),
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
    if(index.status!=='observed'||typeof index.usd!=='number'||index.usd<=0||index.usd>=1e9
      ||Math.round(index.usd*100)/100!==index.usd||typeof spot.price!=='string'
      ||!/^\$(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2})(?:\.\d{2})?$/.test(spot.price)
      ||event.conflicts.length||event.pairs.length!==2||!event.pairs[0].quoteEvidence?.eventId
      ||event.pairs.some(p=>p.provenance!=='companion-public-book'
        ||p.quoteEvidence?.instrumentId!==event.exchangeContractId||p.quoteEvidence?.eventId!==event.pairs[0].quoteEvidence?.eventId
        ||p.quoteEvidence?.eventState!=='ARSENAL_EVENT_STATE_ACTIVE'
        ||p.quoteEvidence?.contractTradability!=='EVENT_CONTRACT_TRADABILITY_TRADABLE'
        ||!Number.isFinite(p.bid)||!Number.isFinite(p.ask)))return exclude('ambiguous');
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
    if(changed===null||now-changed>=FRESH)return exclude('stale');
    const sample={eventUsd:index.usd,spotUsd:cents(spot.price)/100,eventObservedAt:a.eventReadAt,spotObservedAt:a.spotReadAt};
    latest={sample,until:Math.min(end,Math.min(changed,...times)+FRESH)};
    const slot=Math.floor(read/60000),offset=slot*60000;
    // Ignore late arrivals and never carry a value through a gap.
    if(read-offset<FRESH&&spotRead>=offset&&spotRead-offset<FRESH&&slot===minute&&!bucket.sample){
      bucket.sample=sample;
      bucket.key=key;
    }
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

module.exports = {createBtcComparison, createBtcCycles, currentStats, forecastStats, summarize, curve};
