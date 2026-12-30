'use strict';
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const Public=require('../extension/public-records.js');
const Market=require('../extension/market.js');
const Auto=require('../extension/auto-policy.js');
const {sanitizeIdentity,identityFromObservation}=require('./public-settlement.cjs');
const {cleanResearchRecord}=require('./research-store.cjs');
const Q=900000,MAX_ROUNDS=128,MAX_FILE=32*1024*1024;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const iso=value=>typeof value==='string'&&value.length<=40&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const stamp=value=>new Date(value).toISOString();
const money=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=1000000?value:null;
const cost=value=>value&&typeof value==='object'?['known','assumed'].includes(value.status)?money(value.value):null:money(value);
const clone=value=>JSON.parse(JSON.stringify(value));
const HEX=/^[a-f0-9]{64}$/;
function costEstimate(value){
  if(!value||!['assumed','calculated'].includes(value.status)||money(value.value)===null
    ||!['user-baseline-per-round','previous-three-completed-rounds'].includes(value.source))return null;
  if(value.source==='user-baseline-per-round'&&(value.status!=='assumed'||value.value!==2))return null;
  if(value.source==='previous-three-completed-rounds'&&value.status!=='calculated')return null;
  const asOf=value.asOf===null?null:iso(value.asOf),roundStart=value.roundStart===null?null:iso(value.roundStart);
  if(value.asOf!==null&&!asOf||value.roundStart!==null&&!roundStart)return null;
  return {status:value.status,value:value.value,source:value.source,asOf,roundStart};
}
function policy(costs={},estimate=null,id=Auto.POLICY){
  const runningCostEstimate=costEstimate(estimate);
  return {id,version:1,label:'Reference shadow: one hypothetical contract and one entry per round',minRating:7,quantity:1,
    entryFeeCents:2,exitFeeCents:2,runningCostPerRoundCents:runningCostEstimate?.value??cost(costs?.runningCostPerRoundCents),
    settlementFeeCents:cost(costs?.settlementFeeCents),runningCostEstimate};
}
function cleanPolicy(value){
  if(!['price-aware-action-v1','ev-entry-action-v2','ev-entry-action-v3'].includes(value?.id)||value.version!==1||value.minRating!==7||value.quantity!==1||value.entryFeeCents!==2||value.exitFeeCents!==2)return null;
  return policy(value,value.runningCostEstimate,value.id);
}
function cleanCoverage(value,start,end){
  if(!value||!Number.isFinite(value.maxGapMs)||value.maxGapMs<0||value.maxGapMs>Q)return null;
  const firstFreshAt=value.firstFreshAt===null?null:iso(value.firstFreshAt),lastFreshAt=value.lastFreshAt===null?null:iso(value.lastFreshAt),
    coveredUntil=value.coveredUntil===null?null:iso(value.coveredUntil);
  if(firstFreshAt===null||lastFreshAt===null||coveredUntil===null)return value.firstFreshAt===null&&value.lastFreshAt===null&&value.coveredUntil===null
    ?{firstFreshAt:null,lastFreshAt:null,coveredUntil:null,maxGapMs:value.maxGapMs}:null;
  if(Date.parse(firstFreshAt)<start||Date.parse(lastFreshAt)<Date.parse(firstFreshAt)||Date.parse(lastFreshAt)>=end
    ||Date.parse(coveredUntil)<=Date.parse(lastFreshAt)||Date.parse(coveredUntil)>end||Date.parse(coveredUntil)-Date.parse(lastFreshAt)>5000)return null;
  return {firstFreshAt,lastFreshAt,coveredUntil,maxGapMs:value.maxGapMs};
}
function cleanOrder(value,action,start,end){
  if(value===null)return null;
  // The reference policy applies the 7/10 minimum to entries only.
  const minStrength=action==='CLOSE'?1:7;
  if(!value||value.action!==action||!HEX.test(value.decisionId||'')||!['YES','NO'].includes(value.side)||value.quantity!==1
    ||!Number.isInteger(value.limitCents)||value.limitCents<1||value.limitCents>99||!Number.isInteger(value.strength)||value.strength<minStrength||value.strength>10
    ||!Number.isFinite(value.probability)||value.probability<0||value.probability>1)return undefined;
  const times=Object.fromEntries(['preparedAt','forecastInputAt','forecastExpiresAt','quoteSourceAt'].map(key=>[key,iso(value[key])]));
  if(Object.values(times).some(t=>!t)||Date.parse(times.preparedAt)<start||Date.parse(times.preparedAt)>=end
    ||Date.parse(times.forecastInputAt)>Date.parse(times.preparedAt)||Date.parse(times.forecastExpiresAt)<=Date.parse(times.preparedAt)
    ||Date.parse(times.quoteSourceAt)>Date.parse(times.preparedAt)||Date.parse(times.preparedAt)-Date.parse(times.quoteSourceAt)>=5000)return undefined;
  let fill=null;
  if(value.fill){
    const at=iso(value.fill.at),sourceAt=iso(value.fill.sourceAt),quoteCents=money(value.fill.quoteCents);
    if(!at||!sourceAt||Date.parse(at)<Date.parse(times.preparedAt)||Date.parse(at)>=end||Date.parse(sourceAt)<Date.parse(times.quoteSourceAt)
      ||Date.parse(sourceAt)>Date.parse(at)||Date.parse(at)-Date.parse(sourceAt)>=5000||quoteCents===null||quoteCents>100
      ||action==='BUY'&&quoteCents>value.limitCents||action==='CLOSE'&&quoteCents<value.limitCents)return undefined;
    fill={at,sourceAt,quoteCents,priceCents:value.limitCents,quantity:1,assumption:'quote-crossing; queue, depth and actual execution unknown'};
  }
  return {action,decisionId:value.decisionId,side:value.side,quantity:1,limitCents:value.limitCents,strength:value.strength,
    probability:value.probability,...times,wouldPrepare:true,exactLiveSubmission:false,fill};
}
function cleanSettlement(value,identity){
  if(value===null)return null;
  if(!identity||value?.status!=='settled'||value.identityFingerprint!==identity.fingerprint
    ||value.source!=='robinhood-reported-settlement-value'||value.derivation!=='exact-about-at-or-above'
    ||!/^\d{1,12}(?:\.\d{1,8})?$/.test(value.value||''))return undefined;
  const observedAt=iso(value.observedAt),settlementTime=iso(value.settlementTime),resolutionTime=iso(value.resolutionTime);
  if(!observedAt||!settlementTime||resolutionTime!==identity.window.end||Date.parse(settlementTime)<Date.parse(resolutionTime)
    ||Date.parse(settlementTime)>Date.parse(observedAt))return undefined;
  const units=v=>{const [w,d='']=v.replace(/,/g,'').split('.');return BigInt(w)*100000000n+BigInt(d.padEnd(8,'0'));};
  const winner=units(value.value)>=units(identity.threshold)?'YES':'NO';if(value.winner!==winner)return undefined;
  return {status:'settled',reason:null,identityFingerprint:identity.fingerprint,observedAt,resolutionTime,settlementTime,
    value:value.value,winner,source:value.source,derivation:value.derivation};
}
function cleanRound(value){
  if(!value||!HEX.test(value.cohortId||''))return null;
  const start=iso(value.start),end=iso(value.end),at=iso(value.at),p=cleanPolicy(value.policy);
  if(!start||!end||!at||Date.parse(start)%Q!==0||Date.parse(end)-Date.parse(start)!==Q||!p
    ||value.id!==hash([value.cohortId,start])||!Number.isInteger(value.revision)||value.revision<1||value.revision>10000
    ||typeof value.observedData!=='boolean'||typeof value.hasGap!=='boolean'||typeof value.partialStart!=='boolean'
    ||!Number.isInteger(value.resolutionAttempts)||value.resolutionAttempts<0||value.resolutionAttempts>6)return null;
  const identity=value.identity===null?null:sanitizeIdentity(value.identity);
  if(value.identity!==null&&(!identity||identity.window.start!==start||identity.window.end!==end))return null;
  const entry=cleanOrder(value.entry,'BUY',Date.parse(start),Date.parse(end)),exit=cleanOrder(value.exit,'CLOSE',Date.parse(start),Date.parse(end));
  const settlement=cleanSettlement(value.settlement,identity);
  if(entry===undefined||exit===undefined||settlement===undefined||entry&&!identity||exit&&(!entry?.fill||exit.side!==entry.side)
    ||exit&&Date.parse(exit.preparedAt)<Date.parse(entry.fill.at))return null;
  const nextResolutionAt=value.nextResolutionAt===null?null:iso(value.nextResolutionAt);
  if(value.nextResolutionAt!==null&&!nextResolutionAt)return null;
  const coverage=cleanCoverage(value.coverage,Date.parse(start),Date.parse(end));if(!coverage)return null;
  const reasons=['watching','public_inputs_unavailable','session_paused','identity_conflict','settlement_pending','settlement_unverified','settlement_unavailable','resolved'];
  if(!reasons.includes(value.reason))return null;
  return {id:value.id,cohortId:value.cohortId,revision:value.revision,start,end,at,policy:p,partialStart:value.partialStart,
    observedData:value.observedData,hasGap:value.hasGap,coverage,identity,entry,exit,settlement,resolutionAttempts:value.resolutionAttempts,
    nextResolutionAt,reason:value.reason};
}
function cleanCohort(value){
  const startedAt=iso(value?.startedAt),deadline=value?.deadline===null?null:iso(value?.deadline),p=cleanPolicy(value?.policy);
  if(!startedAt||!p||!HEX.test(value.sessionKey||'')||!HEX.test(value.id||'')||value.deadline!==null&&!deadline
    ||deadline&&Date.parse(deadline)<=Date.parse(startedAt)||value.id!==hash([value.sessionKey,startedAt]))return null;
  return {id:value.id,sessionKey:value.sessionKey,startedAt,deadline,policy:p};
}
function economics(round,at){
  const ended=Date.parse(round.end)<=at,entry=round.entry?.fill,exit=round.exit?.fill;
  const outcome=entry&&round.settlement?(round.settlement.winner===round.entry.side?'win':'loss'):null;
  const payout=entry&&!exit&&outcome!==null?(outcome==='win'?100:0):null;
  const gross=exit?exit.priceCents-entry.priceCents:entry?payout===null?null:payout-entry.priceCents:ended?0:null;
  const settlementFee=entry&&!exit&&outcome!==null?round.policy.settlementFeeCents:0;
  const fees=(entry?2:0)+(exit?2:0)+(settlementFee??0),running=round.policy.runningCostPerRoundCents;
  const complete=ended&&gross!==null&&running!==null&&settlementFee!==null;
  const net=complete?gross-fees-running:null;
  const phase=exit?'closed':entry?outcome?'settled':ended?'unresolved':'held':round.entry?ended?'unfilled':'resting':ended?round.observedData?'skipped':'gap':'watching';
  return {phase,settlementOutcome:outcome,grossPnlCents:gross,feesCents:entry&&!exit&&outcome!==null&&settlementFee===null?null:fees,
    runningCostCents:running,netAfterAllCostsCents:net,profitable:net===null?null:net>0,completed:ended};
}
function createShadowLedger({filePath,now=Date.now,settlementReader=null,onSettlement=null}={}){
  if(typeof filePath!=='string'||!filePath.endsWith('.shadow.jsonl'))throw Error('shadow file path required');
  let cohort=null,error=null,closed=false,pending=null,lastClock=null;
  const rounds=new Map(),seen=new Set(),researchPlans=new Map(),researchStudies=new Map(),researchReferences=new Map();
  // A hundred filled orders can span many more than 128 market windows.
  // Rebuild the public facts from validated records before simulated rounds age out.
  const results=new Map();
  function settlementHistory(at=now()){
    if(error||closed||!Number.isFinite(at))return null;
    return [...results.values()].filter(row=>Date.parse(row.observedAt)<=at).map(clone);
  }
  function retain(){while(rounds.size>MAX_ROUNDS)rounds.delete(rounds.keys().next().value);}
  function cleanCoverageRecord(value){
    const old=rounds.get(value?.id),at=iso(value?.at);
    const coverage=old&&cleanCoverage(value?.coverage,Date.parse(old.start),Date.parse(old.end));
    if(!old||!at||!coverage||!Number.isInteger(value.revision)||value.revision!==old.revision+1||typeof value.hasGap!=='boolean'
      ||old.hasGap&&!value.hasGap||old.coverage.firstFreshAt!==coverage.firstFreshAt
      ||Date.parse(coverage.lastFreshAt)<Date.parse(old.coverage.lastFreshAt)||coverage.maxGapMs<old.coverage.maxGapMs)return null;
    return {id:value.id,revision:value.revision,at,coverage,hasGap:value.hasGap};
  }
  function apply(record,replay=false){
    if(record?.version!==1||!['cohort','round','coverage','research_plan','research_study'].includes(record.type))throw Error('invalid shadow record');
    const key=hash(record);if(seen.has(key))return false;
    const research=record.type.startsWith('research_');
    const value=research?cleanResearchRecord(record.type,record.value):record.type==='cohort'?cleanCohort(record.value):record.type==='coverage'?cleanCoverageRecord(record.value):cleanRound(record.value);
    if(!value||!isDeepStrictEqual(record,{version:1,type:record.type,value}))throw Error('invalid shadow record');
    if(research){const records=record.type==='research_plan'?researchPlans:researchStudies,old=records.get(value.id);
      if(old&&!isDeepStrictEqual(old,value))throw Error('research revision conflict');records.set(value.id,value);
      if(record.type==='research_plan'){const original=researchReferences.get(value.forecastReference);
        if(original&&original!==value.id)throw Error('research reference conflict');researchReferences.set(value.forecastReference,value.id);}
      while(records.size>(record.type==='research_plan'?128:32))records.delete(records.keys().next().value);
    }else if(record.type==='cohort')cohort=value;
    else if(record.type==='coverage')rounds.set(value.id,{...rounds.get(value.id),...value});
    else{
      const old=rounds.get(value.id);
      if(value.revision!==(old?.revision||0)+1||old&&(old.cohortId!==value.cohortId
        ||JSON.stringify(old.policy)!==JSON.stringify(value.policy)||old.identity&&value.identity?.fingerprint!==old.identity.fingerprint))throw Error('shadow revision conflict');
      if(value.settlement){
        const {window,sourceUrl,threshold,condition}=value.identity;
        const roundKey=Market.roundKey(window,threshold,sourceUrl);
        const {winner,observedAt}=value.settlement;
        if(roundKey&&value.start===window.start&&value.end===window.end){
          // Keep contradictions visible to the join. Never choose the last result by arrival time.
          const result={roundKey,sourceUrl,window,threshold,condition,winner,observedAt};
          results.set(JSON.stringify([roundKey,condition,winner]),result);
          onSettlement?.(result);
        }
      }
      rounds.set(value.id,value);retain();
    }
    lastClock=Math.max(lastClock??-Infinity,Date.parse(value.at||value.startedAt||value.recordedAt||value.createdAt));
    if(replay)seen.add(key);return true;
  }
  try{
    if(fs.existsSync(filePath)){
      if(fs.statSync(filePath).size>MAX_FILE)throw Error('shadow archive limit');
      const text=fs.readFileSync(filePath,'utf8');if(text&&!text.endsWith('\n'))throw Error('incomplete shadow record');
      for(const line of text.split('\n').filter(Boolean)){if(line.length>16384)throw Error('shadow record limit');apply(JSON.parse(line),true);}
    }
  }catch{error='archive_unavailable';}
  function persist(type,value){
    if(error||closed)return false;
    try{
      const clean=type.startsWith('research_')?cleanResearchRecord(type,value):type==='cohort'?cleanCohort(value):type==='coverage'?cleanCoverageRecord(value):cleanRound(value);
      if(!clean||!isDeepStrictEqual(clean,value))throw Error('invalid shadow record');
      const record={version:1,type,value:clean},line=JSON.stringify(record)+'\n';
      if(Buffer.byteLength(line)>16384)throw Error('invalid shadow record');
      fs.mkdirSync(path.dirname(filePath),{recursive:true});
      if(fs.existsSync(filePath)&&fs.statSync(filePath).size+Buffer.byteLength(line)>MAX_FILE)throw Error('shadow archive limit');
      fs.appendFileSync(filePath,line,{encoding:'utf8',mode:0o600});apply(record);return true;
    }catch{error='archive_unavailable';return false;}
  }
  function save(round,at){
    if(lastClock!==null&&at<lastClock){error='clock_regressed';return false;}
    const old=rounds.get(round.id),next={...round,revision:(old?.revision||0)+1,at:stamp(at)};
    if(old&&JSON.stringify({...old,revision:0,at:null})===JSON.stringify({...next,revision:0,at:null}))return true;
    if(old&&isDeepStrictEqual({...old,revision:0,at:null,coverage:null,hasGap:false},{...next,revision:0,at:null,coverage:null,hasGap:false})){
      return persist('coverage',{id:next.id,revision:next.revision,at:next.at,coverage:next.coverage,hasGap:next.hasGap});
    }
    return persist('round',next);
  }
  function advance(at,currentPolicy=null,includeCurrent=true){
    if(!cohort)return;
    const stop=Math.min(includeCurrent?at:Math.floor(at/Q)*Q-1,cohort.deadline?Date.parse(cohort.deadline)-1:at),first=Math.floor(Date.parse(cohort.startedAt)/Q)*Q;
    if(stop<first)return;
    const latest=Math.floor(stop/Q)*Q,from=Math.max(first,latest-10*Q);
    for(let start=from;start<=latest;start+=Q){
      const id=hash([cohort.id,stamp(start)]);if(rounds.has(id))continue;
      const fallback={status:'assumed',value:2,source:'user-baseline-per-round',asOf:null,roundStart:null};
      save({id,cohortId:cohort.id,start:stamp(start),end:stamp(start+Q),policy:start===Math.floor(at/Q)*Q&&currentPolicy?currentPolicy:policy(cohort.policy,fallback,cohort.policy.id),
        partialStart:start<=Date.parse(cohort.startedAt)&&Date.parse(cohort.startedAt)>start,
        observedData:false,hasGap:start<Math.floor(at/Q)*Q,coverage:{firstFreshAt:null,lastFreshAt:null,coveredUntil:null,maxGapMs:0},identity:null,entry:null,exit:null,settlement:null,
        resolutionAttempts:0,nextResolutionAt:null,reason:'watching'},at);
    }
  }
  function observe(input={},at=now()){
    if(closed||error||!Number.isFinite(at))return status(at);
    if(lastClock!==null&&at<lastClock){error='clock_regressed';return status(at);}lastClock=at;
    const deadline=input.sessionDeadline===null||input.sessionDeadline===undefined?null:iso(input.sessionDeadline);
    if(input.sessionDeadline!=null&&!deadline)return status(at);
    const suppliedEstimate=costEstimate(input.runningCostEstimate);
    const validEstimate=suppliedEstimate&&(!suppliedEstimate.asOf||Date.parse(suppliedEstimate.asOf)<=at)
      &&(!suppliedEstimate.roundStart||Date.parse(suppliedEstimate.roundStart)===Math.floor(at/Q)*Q)?suppliedEstimate:null;
    const roundPolicy=policy(input.decisionCosts,validEstimate);
    const sessionKey=hash(input.sessionId?['session',String(input.sessionId),Auto.POLICY]:['deadline',deadline,Auto.POLICY]);
    if(input.jevRunning===true&&input.observerRunning===true&&(!deadline||at<Date.parse(deadline))
      &&(!cohort||cohort.sessionKey!==sessionKey)){
      advance(at,null,false);
      const startedAt=stamp(at);persist('cohort',{id:hash([sessionKey,startedAt]),sessionKey,startedAt,deadline,policy:roundPolicy});
    }
    if(cohort&&cohort.policy.id!==Auto.POLICY)return status(at);
    advance(at,roundPolicy);
    if(!cohort||cohort.deadline&&at>=Date.parse(cohort.deadline))return status(at);
    const current=rounds.get(hash([cohort.id,stamp(Math.floor(at/Q)*Q)]));if(!current)return status(at);
    const round=clone(current);let observation=null,spot=null;
    try{observation=Public.sanitizeObservation(input.observation);spot=Public.sanitizeSpot(input.spot);}catch{}
    const running=input.jevRunning===true&&input.observerRunning===true;
    const quotes=Public.quoteStatuses(observation,at,5000);
    const quoteExpiries=Object.values(quotes).filter(q=>q.bidStatus==='fresh'||q.askStatus==='fresh')
      .map(q=>Date.parse(q.observedAt)+5000);
    const pair=observation?.acquisition;
    const sourceTimes=[observation?.observedAt,observation?.sourceHealth?.lastReadAt,observation?.sourceHealth?.lastSourceUpdateAt,
      spot?.observedAt,spot?.lastReadAt,spot?.lastSourceUpdateAt,pair?.eventReadAt,pair?.spotReadAt,pair?.capturedAt].map(Date.parse);
    const coveredUntil=Math.min(Date.parse(round.end),...sourceTimes.map(time=>time+5000),quoteExpiries.length?Math.max(...quoteExpiries):-Infinity);
    const ready=running&&observation&&Public.snapshot(observation,spot,false,'ok',at).liveUsable===true
      &&Number.isFinite(coveredUntil)&&coveredUntil>at;
    const identity=ready?identityFromObservation(observation):null;
    if(!ready||!identity){round.hasGap=true;round.reason=running?'public_inputs_unavailable':'session_paused';save(round,at);return status(at);}
    if(identity.window.start!==round.start||round.identity&&round.identity.fingerprint!==identity.fingerprint){
      round.hasGap=true;round.reason='identity_conflict';save(round,at);return status(at);
    }
    if(round.reason==='identity_conflict')return status(at);
    round.identity=identity;round.observedData=true;round.reason='watching';
    const previousCoverage=Date.parse(round.coverage.coveredUntil),first=round.coverage.firstFreshAt;
    const gap=first?Math.max(0,at-previousCoverage):Math.max(0,at-Date.parse(round.start));
    round.coverage={firstFreshAt:first||stamp(at),lastFreshAt:stamp(at),coveredUntil:stamp(coveredUntil),
      maxGapMs:Math.max(round.coverage.maxGapMs,gap)};
    round.hasGap||=gap>0;
    function fill(order){
      if(!order||order.fill)return;
      const q=quotes[order.side],value=order.action==='BUY'?q?.ask:q?.bid,source=Date.parse(q?.observedAt);
      if((order.action==='BUY'?q?.askStatus:q?.bidStatus)!=='fresh'||!Number.isFinite(value)||source<Date.parse(order.quoteSourceAt)||source>Date.parse(observation.observedAt)
        ||order.action==='BUY'&&(at<=Date.parse(order.preparedAt)||source<=Date.parse(order.quoteSourceAt))
        ||at>Date.parse(order.preparedAt)&&source<=Date.parse(order.quoteSourceAt)
        ||at-source>=5000||order.action==='BUY'&&value>order.limitCents||order.action==='CLOSE'&&value<order.limitCents)return;
      order.fill={at:stamp(at),sourceAt:stamp(source),quoteCents:value,priceCents:order.limitCents,quantity:1,
        assumption:'quote-crossing; queue, depth and actual execution unknown'};
    }
    fill(round.entry);fill(round.exit);
    const held=!!round.entry?.fill&&!round.exit?.fill;
    if(!round.entry||held&&!round.exit){
      const position=held?{state:'held',side:round.entry.side,quantity:1,availableCloseQuantity:1,
        averageEntryCents:round.entry.fill.priceCents,entryFeesCents:2}:{state:'none'};
      const model=Auto.buildScenarios({forecast:input.forecast,observation,spot,running,jevRunning:running,position,threshold:7,
        sessionDeadline:cohort.deadline,runningCostEstimate:round.policy.runningCostEstimate,settlementFeeCents:round.policy.settlementFeeCents},at);
      const action=held?'CLOSE':'BUY',candidate=Auto.select(Object.values(model.sides).flat().filter(p=>p.action===action),{minRating:7},at);
      if(candidate){
        const order={action,decisionId:hash(candidate.id),side:candidate.side,quantity:1,limitCents:candidate.limits.recommendedCents,
          strength:candidate.strength,probability:candidate.probability,preparedAt:stamp(at),forecastInputAt:iso(candidate.inputAsOf),
          forecastExpiresAt:iso(candidate.expiresAt),quoteSourceAt:iso(candidate.currentQuoteObservedAt),wouldPrepare:true,exactLiveSubmission:false,fill:null};
        fill(order);
        // Reject an invalid simulation before it reaches the archive. Keep verified
        // observations and any earlier fills, including one from this same tick.
        const field=action==='BUY'?'entry':'exit',proposed={...round,[field]:order};
        if(isDeepStrictEqual(cleanRound(proposed),proposed))round[field]=order;
      }
    }
    save(round,at);return status(at);
  }
  function rows(at){return [...rounds.values()].filter(r=>r.cohortId===cohort?.id).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));}
  function status(at=now()){
    const list=rows(at),ended=list.filter(r=>Date.parse(r.end)<=at).slice(-10),current=list.filter(r=>Date.parse(r.start)<=at&&Date.parse(r.end)>at);
    const values=ended.map(r=>economics(r,at)),sum=key=>values.length&&values.every(v=>v[key]!==null)?values.reduce((n,v)=>n+v[key],0):null;
    return {version:1,mode:'shadow',status:error?'blocked':closed?'closed':!cohort?'waiting':cohort.deadline&&at>=Date.parse(cohort.deadline)?'completed':'recording',
      reason:error||(!cohort?'waiting_for_running_session':null),asOf:Number.isFinite(at)?stamp(at):null,policy:current.at(-1)?.policy||ended.at(-1)?.policy||cohort?.policy||policy(),
      assumptions:['Hypothetical reference policy, not actual holdings, orders or fills','One entry per round; modeled entry fills require a later fresh ask within the limit; queue and depth unknown',
        'Each quarter freezes its prior-three-round average or the declared 2 cent baseline; skipped, unfilled and paused quarters are charged once; actual provider charges are separate',
        'No queue priority, depth, guaranteed execution or exact armed-session parity'],
      metrics:{netAfterAllCostsCents:sum('netAfterAllCostsCents'),grossPnlCents:sum('grossPnlCents'),feesCents:sum('feesCents'),runningCostCents:sum('runningCostCents'),
        settlementWins:values.filter(v=>v.settlementOutcome==='win').length,settlementLosses:values.filter(v=>v.settlementOutcome==='loss').length,
        profitableRounds:values.filter(v=>v.profitable===true).length,unknownRounds:values.filter(v=>v.netAfterAllCostsCents===null).length,completedRounds:ended.length},
      coverageComplete:ended.length>0&&ended.every(r=>!r.partialStart&&!r.hasGap&&r.observedData&&Date.parse(r.coverage.coveredUntil)>=Date.parse(r.end)),
      tenRoundComplete:ended.length===10&&ended.every(r=>!r.partialStart&&!r.hasGap&&r.observedData&&Date.parse(r.coverage.coveredUntil)>=Date.parse(r.end))&&values.every(v=>v.netAfterAllCostsCents!==null),
      rounds:[...ended,...current].map(r=>({...clone(r),...economics(r,at)}))};
  }
  async function resolvePending(){
    if(pending)return pending;if(closed||error||!settlementReader?.read)return status();
    pending=(async()=>{
      const at=now();if(lastClock!==null&&at<lastClock){error='clock_regressed';return status(at);}advance(at,null,false);
      // Select due work before limiting each pass. A burst of recent unresolved
      // contracts must not permanently hide older settlements.
      const due=r=>Date.parse(r.nextResolutionAt||r.end);
      const candidates=[...rounds.values()].filter(r=>r.identity&&!r.settlement&&Date.parse(r.end)<=at&&due(r)<=at)
        .sort((a,b)=>due(a)-due(b)).slice(0,10);
      for(const old of candidates){
        if(closed||error)break;
        const r=rounds.get(old.id);if(!r||r.settlement||due(r)>now())continue;
        // Six is the persisted rapid-retry ceiling. Keep the same archive
        // schema and fall back to hourly checks while resolution remains open.
        const attempts=Math.min(6,r.resolutionAttempts+1);
        const delay=attempts===6?3600000:Math.min(300000,10000*2**r.resolutionAttempts);
        const at=now(),reserved={...r,resolutionAttempts:attempts,nextResolutionAt:stamp(at+delay),reason:'settlement_pending'};
        if(!save(reserved,at))break;
        let reply;try{reply=await settlementReader.read(clone(r.identity));}catch{reply=null;}
        if(closed||error)break;
        const latest=clone(rounds.get(r.id)),settlement=cleanSettlement(reply?.status==='settled'?reply:null,r.identity);
        if(settlement&&Date.parse(settlement.observedAt)<=now()){latest.settlement=settlement;latest.reason='resolved';latest.nextResolutionAt=null;}
        else latest.reason=reply?.status==='unknown'?'settlement_unverified':'settlement_unavailable';
        save(latest,now());
      }
      return status();
    })().finally(()=>{pending=null;});return pending;
  }
  function research(at=now()){return {plans:[...researchPlans.values()].filter(v=>Date.parse(v.recordedAt)<=at).map(clone),
    studies:[...researchStudies.values()].filter(v=>Date.parse(v.createdAt)<=at).map(clone),planRetentionLimit:128,studyRetentionLimit:32,olderRecordsRemainInArchive:true};}
  function recordResearch(type,value){
    const clean=cleanResearchRecord(type,value),at=Date.parse(clean?.recordedAt||clean?.createdAt);
    if(!clean||!Number.isFinite(at)||at>now()||lastClock!==null&&at<lastClock)return false;
    const records=type==='research_plan'?researchPlans:researchStudies,old=records.get(clean.id);
    if(type==='research_plan'&&researchReferences.has(clean.forecastReference)&&researchReferences.get(clean.forecastReference)!==clean.id)return false;
    if(old)return isDeepStrictEqual(old,clean);return persist(type,clean);
  }
  function entryHistory(){
    return [...rounds.values()].filter(r=>r.entry?.fill && r.reason!=='identity_conflict')
      .map(({identity,entry,policy})=>clone({identity,entry,policy}));
  }
  return {observe,status,research,recordResearch,settlementHistory,entryHistory,export(at=now()){return {...status(at),history:[...rounds.values()].map(r=>({...clone(r),...economics(r,at)})),research:research(at)};},resolvePending,
    close(){closed=true;settlementReader?.close?.();}};
}
module.exports={createShadowLedger,roundEconomics:economics};
