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
module.exports = {createBtcCycles, currentStats, forecastStats, summarize, curve};
