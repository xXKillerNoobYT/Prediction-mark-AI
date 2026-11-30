'use strict';
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const Public=require('../extension/public-records.js');
const {sanitizeIdentity}=require('./public-settlement.cjs');
const {cleanResearchRecord}=require('./research-store.cjs');
const {evaluateResearch}=require('./research-evaluation.cjs');
const BASENAME='records.isolwbox.jsonl',SHADOW=BASENAME+'.shadow.jsonl';
const SEGMENT=/^records\.isolwbox\.part-(\d{4})\.jsonl$/;
const LIMITS=Object.freeze({segments:3,maxSegments:64,maxBytes:32*1024*1024,hardBytes:128*1024*1024,
 records:25000,lines:100000,lineBytes:65536,directoryEntries:1024});
const PARTIAL_REASONS=new Set(['selected_source_byte_limit','line_limit','record_limit','shadow_revision_gap','conflicting_shadow_revisions',
 'invalid_shadow_coverage_patch','incomplete_source_tail','oversize_source_line','older_segments_not_selected','shadow_archive_missing',
 'rejected_records','legacy_availability_unknown','conflicting_forecast_references']);
const digest=value=>createHash('sha256').update(typeof value==='string'||Buffer.isBuffer(value)?value:JSON.stringify(value)).digest('hex');
const date=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const equalPath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
function directory(value){
 if(typeof value!=='string'||!path.isAbsolute(value)||value.startsWith('\\\\'))throw Error('unsafe_directory');
 const resolved=path.resolve(value),parts=[];let current=resolved;
 while(true){parts.push(current);const parent=path.dirname(current);if(parent===current)break;current=parent;}
 for(const item of parts.reverse()){const stat=fs.lstatSync(item);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('unsafe_directory');}
 if(!equalPath(fs.realpathSync(resolved),resolved))throw Error('unsafe_directory');return resolved;
}
function sameFile(a,b){return a.ino>0n&&a.ino===b.ino&&(a.dev===b.dev||process.platform==='win32'&&(a.dev===0n||b.dev===0n));}
function fileInfo(filename){const stat=fs.lstatSync(filename,{bigint:true});
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1n||!sameFile(stat,fs.statSync(filename,{bigint:true})))throw Error('unsafe_source_file');
 return stat;}
function freeze(value){if(value&&typeof value==='object'){for(const item of Object.values(value))freeze(item);if(!Object.isFrozen(value))Object.freeze(value);}return value;}
function pick(value,keys){return Object.fromEntries(keys.map(key=>[key,value?.[key]]));}
const coverage=value=>({...Object.fromEntries(['firstFreshAt','lastFreshAt','coveredUntil'].map(k=>[k,value?.[k]===null?null:date(value?.[k])])),maxGapMs:value?.maxGapMs});
function validCoverage(c,start,end){
 if(!Number.isInteger(c.maxGapMs)||c.maxGapMs<0||c.maxGapMs>900000)return false;
 const values=['firstFreshAt','lastFreshAt','coveredUntil'].map(k=>c[k]);if(values.every(v=>v===null))return true;
 const [first,last,until]=values.map(Date.parse);
 return values.every(v=>date(v)===v)&&start<=first&&first<=last&&last<end&&last<until&&until<=end&&until-last<=5000;
}
function shadowOrder(value){if(value===null)return null;
 const out=pick(value,['action','decisionId','side','quantity','limitCents','strength','probability','preparedAt','forecastInputAt','forecastExpiresAt','quoteSourceAt','wouldPrepare','exactLiveSubmission']);
 for(const key of ['preparedAt','forecastInputAt','forecastExpiresAt','quoteSourceAt'])out[key]=date(out[key]);
 out.fill=value?.fill?{...pick(value.fill,['priceCents','quoteCents','quantity']),at:date(value.fill.at),sourceAt:date(value.fill.sourceAt),assumption:'quote-crossing; queue, depth and actual execution unknown'}:null;return out;}
function shadowPolicy(value){const out=pick(value,['id','version','quantity','entryFeeCents','exitFeeCents','minRating','runningCostPerRoundCents','settlementFeeCents']);
 if(value?.runningCostEstimate)out.runningCostEstimate=pick(value.runningCostEstimate,['status','value','source','asOf','roundStart']);return out;}
function shadowSettlement(value,identity,asOf){
 if(value===null)return null;
 const out=pick(value,['status','reason','identityFingerprint','observedAt','resolutionTime','settlementTime','value','winner','source','derivation']);
 for(const key of ['observedAt','resolutionTime','settlementTime'])out[key]=date(out[key]);
 if(out.reason!==null||!identity)return null;
 const check={id:digest(['0'.repeat(64),identity.window.start]),cohortId:'0'.repeat(64),...identity.window,
  start:identity.window.start,end:identity.window.end,at:asOf,identity,policy:{id:'price-aware-action-v1',version:1,quantity:1,entryFeeCents:2,exitFeeCents:2,minRating:7,runningCostPerRoundCents:2,settlementFeeCents:2},
  entry:null,exit:null,settlement:out,partialStart:false,hasGap:true,observedData:false,coverage:{}};
 const result=evaluateResearch({shadow:{mode:'shadow',status:'recording',asOf,rounds:[check]},asOf});
 if(result.rejected.rounds||result.performance.cycles[0]?.settlementEvidence!=='identity_bound_robinhood_reported')return null;return out;
}
function sanitizeShadow(raw,asOf){
 if(raw?.version!==1)return null;const value=raw.value;
 if(raw.type==='research_plan'||raw.type==='research_study'){const clean=cleanResearchRecord(raw.type,value);
  return clean&&Date.parse(clean.recordedAt||clean.createdAt)<=Date.parse(asOf)?{version:1,type:raw.type,value:clean}:null;}
 if(raw.type==='coverage'){
  const c=coverage(value?.coverage),at=date(value?.at);
  if(!/^[a-f0-9]{64}$/.test(value?.id||'')||!Number.isInteger(value.revision)||value.revision<1||!at||at>asOf||typeof value.hasGap!=='boolean'
   ||!Number.isFinite(c.maxGapMs)||c.maxGapMs<0||!['firstFreshAt','lastFreshAt','coveredUntil'].every(k=>c[k]===null||!!date(c[k])))return null;
  return {version:1,type:'coverage',value:{id:value.id,revision:value.revision,at,coverage:c,hasGap:value.hasGap}};
 }
 if(raw.type!=='round')return null;
 const out=pick(value,['id','cohortId','revision','start','end','at','partialStart','observedData','hasGap']);
 for(const key of ['start','end','at'])out[key]=date(out[key]);
 out.policy=shadowPolicy(value?.policy);out.identity=value?.identity===null?null:sanitizeIdentity(value?.identity);
 if(value?.identity!==null&&!out.identity)return null;
 out.coverage=coverage(value?.coverage);out.entry=shadowOrder(value?.entry);out.exit=shadowOrder(value?.exit);
 out.settlement=value?.settlement===null?null:shadowSettlement(value?.settlement,out.identity,asOf);
 if(value?.settlement!==null&&!out.settlement||!Number.isInteger(out.revision)||out.revision<1||out.revision>10000
  ||!validCoverage(out.coverage,Date.parse(out.start),Date.parse(out.end)))return null;
 if(out.policy.runningCostEstimate){const e=out.policy.runningCostEstimate;
  if(!['assumed','calculated'].includes(e.status)||!['user-baseline-per-round','previous-three-completed-rounds'].includes(e.source)
   ||!Number.isFinite(e.value)||e.value<0||e.value>1000000||e.asOf!==null&&!date(e.asOf)||e.roundStart!==null&&!date(e.roundStart))return null;
  e.asOf=e.asOf===null?null:date(e.asOf);e.roundStart=e.roundStart===null?null:date(e.roundStart);}
 const result=evaluateResearch({shadow:{mode:'shadow',status:'recording',asOf,rounds:[out]},asOf});
 return result.rejected.rounds?null:{version:1,type:'round',value:out};
}
async function readPrefix(filename,before,onLine){
 directory(path.dirname(filename));const fd=fs.openSync(filename,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
 let carry=Buffer.alloc(0),discard=false,tailBytes=0,bytesRead=0,lines=0,oversize=0;const hash=createHash('sha256');
 try{
  const opened=fs.fstatSync(fd,{bigint:true});if(!sameFile(before,opened)||opened.nlink!==1n||opened.size<before.size)throw Error('source_changed');
  if(before.size>0n){const stream=fs.createReadStream(filename,{fd,autoClose:false,start:0,end:Number(before.size)-1,highWaterMark:65536});
   for await(const chunk of stream){hash.update(chunk);bytesRead+=chunk.length;let from=0;
    for(let at=chunk.indexOf(10);at!==-1;at=chunk.indexOf(10,from)){
     const part=chunk.subarray(from,at);lines++;
     if(!discard){const size=carry.length+part.length;if(size>LIMITS.lineBytes)oversize++;
      else await onLine(Buffer.concat([carry,part]).toString('utf8').replace(/\r$/,''));}
     carry=Buffer.alloc(0);discard=false;from=at+1;
    }
    const rest=chunk.subarray(from);tailBytes+=rest.length;
    if(!discard&&carry.length+rest.length>LIMITS.lineBytes){oversize++;discard=true;carry=Buffer.alloc(0);}else if(!discard)carry=Buffer.concat([carry,rest]);
    if(from>0)tailBytes=rest.length;
   }
  }
  const after=fs.fstatSync(fd,{bigint:true}),current=fileInfo(filename);directory(path.dirname(filename));
  if(bytesRead!==Number(before.size)||!sameFile(before,after)||!sameFile(before,current)||after.size<before.size)throw Error('source_changed');
  return {prefixBytes:bytesRead,sha256:hash.digest('hex'),completeLines:lines,tailBytes,oversizeLines:oversize};
 }finally{fs.closeSync(fd);}
}
function validTime(record,asOf){
 const times=[record.at,record.evidenceReceivedAt,record.forecast?.inputAsOf];
 function spot(s){if(!s)return;times.push(s.observedAt,s.lastReadAt,s.lastSourceUpdateAt,s.sourceEvidence?.sourceUpdatedAt,s.sourceEvidence?.receivedAt);}
 for(const o of [record.observation,record.forecast?.inputObservation])if(o){
  times.push(o.observedAt,o.window?.start,...Object.values(o.sourceHealth||{}).filter(v=>typeof v==='string'&&date(v)),
   o.acquisition?.capturedAt,o.acquisition?.eventReadAt,o.acquisition?.spotReadAt);spot(o.spotContext);
  for(const pair of o.pairs||[]){times.push(pair.observedAt);const e=pair.quoteEvidence||{};
   for(const key of ['sourceUpdatedAt','receivedAt','validatedAt','identityVerifiedAt','metadataReceivedAt','domCorroboratedAt','bidVenueTimestamp','askVenueTimestamp'])times.push(e[key]);}
 }
 spot(record.spot);
 return times.filter(Boolean).every(t=>Date.parse(t)<=Date.parse(asOf));}
async function captureDataset({runtimeDir,asOf=new Date().toISOString(),segments=LIMITS.segments,maxBytes=LIMITS.maxBytes,maxRecords=LIMITS.records,includeShadow=true}={}){
 const root=directory(runtimeDir),at=date(asOf);if(!at||!Number.isInteger(segments)||segments<1||segments>LIMITS.maxSegments
  ||!Number.isInteger(maxBytes)||maxBytes<1024||maxBytes>LIMITS.hardBytes||!Number.isInteger(maxRecords)||maxRecords<1||maxRecords>100000)throw Error('invalid_capture_options');
 const names=fs.readdirSync(root);if(names.length>LIMITS.directoryEntries)throw Error('directory_entry_limit');
 const publicNames=names.filter(n=>n===BASENAME||SEGMENT.test(n));
 if(!publicNames.includes(BASENAME)||publicNames.some(n=>SEGMENT.test(n)&&Number(SEGMENT.exec(n)[1])===0)
  ||names.some(n=>n!==n.toLowerCase()&&(n.toLowerCase()===BASENAME||SEGMENT.test(n.toLowerCase())||n.toLowerCase()===SHADOW)))throw Error('canonical_public_basename_required');
 fileInfo(path.join(root,BASENAME));
 const ordered=publicNames.sort((a,b)=>Number(SEGMENT.exec(b)?.[1]||0)-Number(SEGMENT.exec(a)?.[1]||0));
 const selected=ordered.slice(0,segments),partial=new Set(),sources=[],records=new Map(),shadowRounds=new Map(),plans=new Map(),studies=new Map();
 const counts={acceptedRecords:0,duplicates:0,invalidRecords:0,futureRecords:0,legacyAvailability:0,shadowRejected:0,shadowRecords:0,lines:0};
 const requests=[...(includeShadow&&names.includes(SHADOW)?[{basename:SHADOW,kind:'shadow'}]:[]),...selected.map(basename=>({basename,kind:'public'}))];
 const frozen=requests.map(source=>({...source,stat:fileInfo(path.join(root,source.basename))})),quarantined=new Set(),shadowSeen=new Set();
 let used=0;
 for(const source of frozen){
  const fileId={inode:String(source.stat.ino),device:String(source.stat.dev)},frozenBytes=Number(source.stat.size);
  if(used+frozenBytes>maxBytes){partial.add('selected_source_byte_limit');sources.push({basename:source.basename,kind:source.kind,status:'excluded_byte_limit',fileId,frozenBytes,prefixBytes:0});continue;}
  used+=Number(source.stat.size);let accepted=0,rejected=0;
  const receipt=await readPrefix(path.join(root,source.basename),source.stat,line=>{
   if(!line.trim())return;
   if(++counts.lines>LIMITS.lines){partial.add('line_limit');return;}
   try{const raw=JSON.parse(line);
    if(source.kind==='public'){
     const clean=Public.sanitize(raw);if(!validTime(clean,at)){counts.futureRecords++;return;}
     const key=digest({...clean,evidenceReceivedAt:undefined});
     if(records.has(key)){const old=records.get(key);counts.duplicates++;
      if(clean.evidenceReceivedAt&&(!old.evidenceReceivedAt||clean.evidenceReceivedAt<old.evidenceReceivedAt))records.set(key,clean);return;}
     if(records.size>=maxRecords){partial.add('record_limit');return;}
     records.set(key,clean);accepted++;if(!clean.evidenceReceivedAt)counts.legacyAvailability++;
    }else{
     if(raw?.type==='cohort')return;
     const clean=sanitizeShadow(raw,at);if(!clean){counts.shadowRejected++;rejected++;return;}
     const value=clean.value,signature=digest(clean);if(shadowSeen.has(signature)){counts.duplicates++;return;}shadowSeen.add(signature);
     if(clean.type==='round'){
      if(quarantined.has(value.id))return;
      const old=shadowRounds.get(value.id);
      if(old&&value.revision===old.revision){if(digest(old)===digest(value)){counts.duplicates++;return;}
       quarantined.add(value.id);shadowRounds.delete(value.id);partial.add('conflicting_shadow_revisions');return;}
      if(old&&value.revision!==old.revision+1||!old&&value.revision!==1)partial.add('shadow_revision_gap');
      if(old&&(value.cohortId!==old.cohortId||digest(value.policy)!==digest(old.policy)
       ||old.identity&&value.identity?.fingerprint!==old.identity.fingerprint)){
       quarantined.add(value.id);shadowRounds.delete(value.id);partial.add('conflicting_shadow_revisions');return;}
      if(!old||value.revision>old.revision)shadowRounds.set(value.id,value);
     }else if(clean.type==='coverage'){
      if(quarantined.has(value.id))return;
      const old=shadowRounds.get(value.id);if(!old||value.revision!==old.revision+1){partial.add('shadow_revision_gap');return;}
      if(!validCoverage(value.coverage,Date.parse(old.start),Date.parse(old.end))||old.hasGap&&!value.hasGap
       ||old.coverage.firstFreshAt!==value.coverage.firstFreshAt||Date.parse(value.at)<Date.parse(old.at)
       ||Date.parse(value.coverage.lastFreshAt)<Date.parse(old.coverage.lastFreshAt)
       ||Date.parse(value.coverage.coveredUntil)<Date.parse(old.coverage.coveredUntil)||value.coverage.maxGapMs<old.coverage.maxGapMs){
       partial.add('invalid_shadow_coverage_patch');counts.shadowRejected++;return;}
      shadowRounds.set(value.id,{...old,...value});
     }else (clean.type==='research_plan'?plans:studies).set(value.id,value);
     counts.shadowRecords++;accepted++;
    }
   }catch{if(source.kind==='public')counts.invalidRecords++;else counts.shadowRejected++;rejected++;}
  });
  if(receipt.tailBytes)partial.add('incomplete_source_tail');if(receipt.oversizeLines)partial.add('oversize_source_line');
  sources.push({basename:source.basename,kind:source.kind,status:'captured',fileId,frozenBytes,...receipt,acceptedRecords:accepted,rejectedRecords:rejected});
 }
 if(ordered.length>selected.length)partial.add('older_segments_not_selected');if(includeShadow&&!names.includes(SHADOW))partial.add('shadow_archive_missing');
 if(counts.invalidRecords||counts.shadowRejected)partial.add('rejected_records');
 const values=[...records.values()].sort((a,b)=>a.at.localeCompare(b.at)||digest(a).localeCompare(digest(b)));
 const references=new Map();for(const record of values)if(record.type==='forecast'){
  const prior=references.get(record.reference);references.set(record.reference,prior===undefined?digest(record):prior===digest(record)?prior:null);}
 const conflicts=[...references].filter(([,value])=>value===null).map(([key])=>key);if(conflicts.length)partial.add('conflicting_forecast_references');
 const safeRecords=values.filter(r=>r.type!=='forecast'||!conflicts.includes(r.reference));counts.acceptedRecords=safeRecords.length;
 counts.legacyAvailability=safeRecords.filter(r=>!r.evidenceReceivedAt).length;
 if(counts.legacyAvailability)partial.add('legacy_availability_unknown');
 const envelope={schemaVersion:'public-backtest-dataset/v1',asOf:at,sourcePolicy:'exact-local-public-basename-and-prefix/v1',
  selection:{strategy:'recent_segments',availablePublicFiles:ordered.length,selectedPublicFiles:selected,excludedPublicFiles:ordered.slice(segments),
   requestedSegments:segments,maxBytes,maxRecords,shadowRequested:includeShadow},sources,counts,
  status:partial.size?'partial':'complete_selected_prefixes',partialReasons:[...partial].sort(),
  records:safeRecords,shadow:{rounds:[...shadowRounds.values()].sort((a,b)=>a.start.localeCompare(b.start)||a.cohortId.localeCompare(b.cohortId)),
   plans:[...plans.values()],studies:[...studies.values()]},
  privacy:'sanitized-public-research-only',integrityBasis:'captured-byte-prefix-hash; not independent arrival-time attestation',executionEnabled:false,modelCalls:0};
 return freeze({...envelope,fingerprint:digest(envelope)});
}
function validateDataset(value){
 const {fingerprint,...body}=value||{};
 const keys=(v,allowed)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>allowed.includes(k));
 const count=v=>Number.isInteger(v)&&v>=0,hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
 const publicName=n=>n===BASENAME||SEGMENT.test(n)&&Number(SEGMENT.exec(n)[1])>0;
 if(value?.schemaVersion!=='public-backtest-dataset/v1'||!date(value.asOf)||value.executionEnabled!==false||value.modelCalls!==0
  ||value.privacy!=='sanitized-public-research-only'||fingerprint!==digest(body)||!Array.isArray(value.records)||value.records.length>100000
  ||!Array.isArray(value.shadow?.rounds)||value.shadow.rounds.length>10000
  ||!keys(value,['schemaVersion','asOf','sourcePolicy','selection','sources','counts','status','partialReasons','records','shadow','privacy','integrityBasis','executionEnabled','modelCalls','fingerprint'])
  ||value.sourcePolicy!=='exact-local-public-basename-and-prefix/v1'||value.integrityBasis!=='captured-byte-prefix-hash; not independent arrival-time attestation'
  ||!['partial','complete_selected_prefixes'].includes(value.status)||!Array.isArray(value.partialReasons)
  ||!value.partialReasons.every(r=>PARTIAL_REASONS.has(r))
  ||(value.status==='partial')!==(value.partialReasons.length>0)
  ||!keys(value.selection,['strategy','availablePublicFiles','selectedPublicFiles','excludedPublicFiles','requestedSegments','maxBytes','maxRecords','shadowRequested'])
  ||value.selection.strategy!=='recent_segments'||!count(value.selection.availablePublicFiles)
  ||!['selectedPublicFiles','excludedPublicFiles'].every(k=>Array.isArray(value.selection[k])&&value.selection[k].length<=LIMITS.directoryEntries
    &&value.selection[k].every(publicName)&&new Set(value.selection[k]).size===value.selection[k].length)
  ||!count(value.selection.requestedSegments)||value.selection.requestedSegments<1||value.selection.requestedSegments>LIMITS.maxSegments
  ||!count(value.selection.maxBytes)||value.selection.maxBytes<1024||value.selection.maxBytes>LIMITS.hardBytes
  ||!count(value.selection.maxRecords)||value.selection.maxRecords<1||value.selection.maxRecords>100000
  ||typeof value.selection.shadowRequested!=='boolean'||!Array.isArray(value.sources)||value.sources.length>LIMITS.maxSegments+1
  ||!keys(value.counts,['acceptedRecords','duplicates','invalidRecords','futureRecords','legacyAvailability','shadowRejected','shadowRecords','lines'])
  ||!Object.values(value.counts).every(count)||value.counts.acceptedRecords!==value.records.length
  ||!keys(value.shadow,['rounds','plans','studies'])||!Array.isArray(value.shadow.plans)||!Array.isArray(value.shadow.studies))throw Error('dataset_integrity_failed');
 for(const s of value.sources)if(!keys(s,['basename','kind','status','fileId','frozenBytes','prefixBytes','sha256','completeLines','tailBytes','oversizeLines','acceptedRecords','rejectedRecords'])
  ||!(s.kind==='public'&&publicName(s.basename)||s.kind==='shadow'&&s.basename===SHADOW)
  ||!['captured','excluded_byte_limit'].includes(s.status)||!keys(s.fileId,['inode','device'])
  ||!['inode','device'].every(k=>typeof s.fileId[k]==='string'&&/^\d+$/.test(s.fileId[k]))||s.fileId.inode==='0'
  ||!count(s.frozenBytes)||!count(s.prefixBytes)||s.prefixBytes>s.frozenBytes
  ||s.status==='captured'&&(!hex(s.sha256)||s.prefixBytes!==s.frozenBytes||!['completeLines','tailBytes','oversizeLines','acceptedRecords','rejectedRecords'].every(k=>count(s[k])))
  ||s.status==='excluded_byte_limit'&&(s.prefixBytes!==0||s.sha256!==undefined))throw Error('dataset_integrity_failed');
 for(const raw of value.records){
  const clean=Public.sanitize(raw);
  if(raw.type==='forecast'){
   const input=clean.forecast.inputObservation,{displayThreshold,...terms}=input.terms||{};
   const legacyContractFingerprint=JSON.stringify({roundKey:input.roundKey,sourceUrl:input.sourceUrl,
    threshold:input.threshold,terms:input.terms?terms:input.terms});
   if(raw.forecast.contractFingerprint===legacyContractFingerprint)clean.forecast.contractFingerprint=legacyContractFingerprint;
  }
  if(JSON.stringify(clean)!==JSON.stringify(raw)||!validTime(raw,value.asOf))throw Error('dataset_integrity_failed');
 }
 for(const round of value.shadow.rounds){const clean=sanitizeShadow({version:1,type:'round',value:round},value.asOf);
  if(!clean||JSON.stringify(clean.value)!==JSON.stringify(round))throw Error('dataset_integrity_failed');}
 for(const [kind,list]of [['research_plan',value.shadow.plans],['research_study',value.shadow.studies]])for(const record of list){const clean=sanitizeShadow({version:1,type:kind,value:record},value.asOf);
  if(!clean||JSON.stringify(clean.value)!==JSON.stringify(record))throw Error('dataset_integrity_failed');}
 return value;
}
function loadDataset(filename){if(path.basename(filename)!=='dataset.json')throw Error('dataset_basename_required');directory(path.dirname(filename));
 const stat=fileInfo(filename);if(stat.size>BigInt(LIMITS.hardBytes))throw Error('dataset_size_limit');
 const fd=fs.openSync(filename,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));try{
  if(!sameFile(stat,fs.fstatSync(fd,{bigint:true})))throw Error('source_changed');
  const value=JSON.parse(fs.readFileSync(fd,'utf8'));if(!sameFile(stat,fileInfo(filename))||fs.fstatSync(fd,{bigint:true}).size!==stat.size)throw Error('source_changed');
  return freeze(validateDataset(value));}finally{fs.closeSync(fd);}}
module.exports={BASENAME,SHADOW,LIMITS,captureDataset,validateDataset,loadDataset,sanitizeShadow,digest,freeze,directory,fileInfo};
