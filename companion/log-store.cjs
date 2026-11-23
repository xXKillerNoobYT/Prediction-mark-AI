'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {sanitize}=require('../extension/public-records.js');

const LIMITS=Object.freeze({fileBytes:10*1024*1024,totalBytes:32*1024*1024,files:32,segments:32,
  directoryEntries:1024,lines:50000,records:25000,recordBytes:64*1024,outputBytes:10*1024*1024});
const WRITE_SEGMENT_MAX=9999;
const LEGACY='records.jsonl';
function safeComputerName(value) {
  if (typeof value!=='string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value)
    || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value)) throw Error('unsafe computer name');
  return value.toLowerCase();
}
function machineName(filename) {
  const match=/^records\.([a-z0-9-]+)(?:\.part-\d{4})?\.jsonl$/i.exec(filename);
  if (!match) return null;
  try {return safeComputerName(match[1]);} catch {return null;}
}
function safeDirectory(directory,create=false) {
  let stat;
  try {stat=fs.lstatSync(directory);}catch(error){if(error.code!=='ENOENT')throw error;}
  if (!stat) {
    if (!create) return false;
    const parent=path.dirname(directory),parentStat=fs.lstatSync(parent);
    if (path.basename(directory)!=='runtime' || !parentStat.isDirectory() || parentStat.isSymbolicLink()
      || fs.realpathSync(parent)!==path.resolve(parent)) throw Error('unsafe log parent');
    fs.mkdirSync(directory,{mode:0o700});
    stat=fs.lstatSync(directory);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory)!==path.resolve(directory)) throw Error('unsafe log directory');
  return true;
}
function resolveLogFile(repositoryRoot=path.join(os.homedir(),'GitHub','Prediction-mark-AI'),computerName=os.hostname()) {
  if (typeof repositoryRoot!=='string' || !path.isAbsolute(repositoryRoot) || repositoryRoot.startsWith('\\\\')) throw Error('invalid repository root');
  const root=fs.realpathSync(repositoryRoot);
  if (path.basename(root).toLowerCase()!=='prediction-mark-ai' || !fs.existsSync(path.join(root,'.git'))
    || !fs.statSync(path.join(root,'.git')).isDirectory() || !fs.existsSync(path.join(root,'README.md'))) throw Error('log destination must be the original project repository');
  const directory=path.join(root,'runtime');
  safeDirectory(directory);
  return path.join(directory,`records.${safeComputerName(computerName)}.jsonl`);
}
function entries(directory) {
  const result=[];const handle=fs.opendirSync(directory);
  try {
    let entry;
    while ((entry=handle.readSync())) {
      if (result.length>=LIMITS.directoryEntries) throw Error('log directory entry limit');
      result.push(entry.name);
    }
  } finally {handle.closeSync();}
  return result;
}
function sameFile(a,b) {
  // This Windows host omits the path-stat volume ID (0), while fstat reports it.
  // Exact file IDs still have to match inside the rechecked, non-reparse directory.
  return a.ino>0n && a.ino===b.ino && (a.dev===b.dev
    || (process.platform==='win32' && (a.dev===0n || b.dev===0n)));
}
function appendFile(logFile,record) {
  const directory=path.dirname(logFile),name=path.basename(logFile);
  safeDirectory(directory,true);
  const names=entries(directory),aliases=names.filter(value=>value.toLowerCase()===name.toLowerCase());
  if (aliases.some(value=>value!==name) || aliases.length>1) throw Error('ambiguous log filename');
  let before;
  try {before=fs.lstatSync(logFile,{bigint:true});}catch(error){if(error.code!=='ENOENT')throw error;}
  if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink!==1n)) throw Error('unsafe log file');
  if (!before && names.length>=LIMITS.directoryEntries) throw Error('log directory entry limit');
  const text=JSON.stringify(sanitize(record))+'\n';
  if (Buffer.byteLength(text)>LIMITS.recordBytes) throw Error('record too large');
  const flags=fs.constants.O_WRONLY|fs.constants.O_APPEND|(fs.constants.O_NOFOLLOW||0)
    |(before?0:fs.constants.O_CREAT|fs.constants.O_EXCL);
  const fd=fs.openSync(logFile,flags,0o600);
  try {
    const stat=fs.fstatSync(fd,{bigint:true});
    safeDirectory(directory);
    const current=fs.lstatSync(logFile,{bigint:true});
    if (!stat.isFile() || stat.nlink!==1n || current.isSymbolicLink() || !sameFile(stat,current)
      || (before&&!sameFile(stat,before))
      || stat.size+BigInt(Buffer.byteLength(text))>BigInt(LIMITS.fileBytes)) throw Error('log full or unsafe');
    fs.writeFileSync(fd,text);
  } finally {fs.closeSync(fd);}
}
function appendRecord(logFile,record) {
  const directory=path.dirname(logFile),name=path.basename(logFile),computer=machineName(name);
  if(!computer||name!==`records.${computer}.jsonl`){appendFile(logFile,record);return logFile;}
  safeDirectory(directory,true);
  const names=entries(directory),prefix=`records.${computer}.part-`;
  const candidates=names.filter(value=>value.toLowerCase()===name||value.toLowerCase().startsWith(prefix)&&/^\d{4}\.jsonl$/i.test(value.slice(prefix.length)));
  if(candidates.some(value=>value!==value.toLowerCase())||new Set(candidates.map(value=>value.toLowerCase())).size!==candidates.length)throw Error('ambiguous log filename');
  const index=value=>value===name?0:Number(value.slice(prefix.length,prefix.length+4));
  if(candidates.some(value=>index(value)>WRITE_SEGMENT_MAX||value!==name&&index(value)<1))throw Error('invalid log segment');
  candidates.sort((a,b)=>index(b)-index(a));
  let target=candidates[0]||name;
  const size=Buffer.byteLength(JSON.stringify(sanitize(record))+'\n');
  if(size>LIMITS.recordBytes)throw Error('record too large');
  if(candidates.length){
    const stat=fs.lstatSync(path.join(directory,target));
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw Error('unsafe log file');
    if(stat.size+size>LIMITS.fileBytes){
      const next=index(target)+1;
      if(next>WRITE_SEGMENT_MAX)throw Error('log segment capacity reached');
      target=`${prefix}${String(next).padStart(4,'0')}.jsonl`;
    }
  }
  const destination=path.join(directory,target);appendFile(destination,record);return destination;
}
function payloadKey(record) {
  return crypto.createHash('sha256').update(JSON.stringify({...record,evidenceReceivedAt:undefined})).digest('hex');
}
function readArchive(logFile,now) {
  if (!Number.isFinite(now)) throw Error('invalid archive time');
  const loadedAt=new Date(now).toISOString(),directory=path.dirname(logFile),own=path.basename(logFile);
  const sources=[],unique=new Map();
  let bytesRead=0,linesRead=0,outputBytes=0,skippedRecordCount=0,duplicateRecordCount=0,excludedFileCount=0,futureRecordCount=0;
  if (!safeDirectory(directory)) return {records:[],restoreRecords:[],metadata:{loadedAt,logSources:[],skippedRecordCount:0,duplicateRecordCount:0,excludedFileCount:0,futureRecordCount:0,referenceConflicts:[],historyWithheldRecordCount:0,archiveLimits:{...LIMITS},archivePartial:false}};
  const all=entries(directory);
  const aggregate=path.basename(directory)==='runtime' && (own===LEGACY || machineName(own));
  const candidates=aggregate ? all.filter(name=>name.toLowerCase()===LEGACY || machineName(name)) : all.filter(name=>name===own);
  const ownComputer=machineName(own),segment=name=>Number(/\.part-(\d{4})\.jsonl$/.exec(name)?.[1]||0);
  candidates.sort((a,b)=>{
    const aOwn=ownComputer&&machineName(a)===ownComputer,bOwn=ownComputer&&machineName(b)===ownComputer;
    return aOwn&&bOwn?segment(b)-segment(a):aOwn?-1:bOwn?1:a===own?-1:b===own?1:a===LEGACY?-1:b===LEGACY?1:a.localeCompare(b,'en');
  });
  const aliases=new Map();
  for (const name of candidates) {const key=name.toLowerCase();aliases.set(key,(aliases.get(key)||0)+1);}
  for (const [index,filename] of candidates.entries()) {
    const computerName=machineName(filename);
    const source={filename,computerName,kind:filename===LEGACY?'legacy':filename===own||computerName&&computerName===ownComputer?'this_computer':'shared_computer',
      status:'loaded',bytesRead:0,recordCount:0,skippedRecordCount:0,originalReceiptFrom:null,originalReceiptTo:null};
    if (index>=LIMITS.files) {excludedFileCount++;continue;}
    sources.push(source);
    const file=path.join(directory,filename);
    let fd;
    try {
      const stat=fs.lstatSync(file,{bigint:true});
      if (filename!==filename.toLowerCase() || aliases.get(filename.toLowerCase())>1
        || !stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1n) {source.status='unsafe_or_ambiguous';excludedFileCount++;continue;}
      if (stat.size>BigInt(LIMITS.fileBytes) || bytesRead+Number(stat.size)>LIMITS.totalBytes) {source.status='size_limit';excludedFileCount++;continue;}
      fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
      const opened=fs.fstatSync(fd,{bigint:true});
      if (!opened.isFile() || opened.nlink!==1n || !sameFile(opened,stat) || opened.size>stat.size) throw Error('log changed before read');
      const buffer=Buffer.alloc(Number(opened.size));let offset=0;
      while (offset<buffer.length) {const n=fs.readSync(fd,buffer,offset,buffer.length-offset,null);if(!n)break;offset+=n;}
      source.bytesRead=offset;bytesRead+=offset;
      for (const line of buffer.subarray(0,offset).toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (++linesRead>LIMITS.lines) {source.status='record_limit';source.skippedRecordCount++;skippedRecordCount++;break;}
        try {
          if (Buffer.byteLength(line)>LIMITS.recordBytes) throw Error('line too large');
          const clean=sanitize(JSON.parse(line));
          const times=[clean.at,clean.evidenceReceivedAt,clean.observation?.observedAt,clean.spot?.observedAt,
            clean.observation?.spotContext?.observedAt,clean.observation?.window?.start,clean.forecast?.inputAsOf,
            clean.forecast?.inputObservation?.observedAt,clean.forecast?.inputObservation?.spotContext?.observedAt,
            clean.forecast?.inputObservation?.window?.start].filter(Boolean);
          if (times.some(value=>Date.parse(value)>now)) {futureRecordCount++;throw Error('future record');}
          const key=payloadKey(clean),existing=unique.get(key);
          source.recordCount++;
          if (clean.evidenceReceivedAt) {
            if (!source.originalReceiptFrom||clean.evidenceReceivedAt<source.originalReceiptFrom)source.originalReceiptFrom=clean.evidenceReceivedAt;
            if (!source.originalReceiptTo||clean.evidenceReceivedAt>source.originalReceiptTo)source.originalReceiptTo=clean.evidenceReceivedAt;
          }
          const effective=source.kind==='this_computer' && clean.evidenceReceivedAt
            ? new Date(Math.max(...times.map(value=>Date.parse(value)))).toISOString() : loadedAt;
          if (existing) {
            duplicateRecordCount++;existing.sources.add(filename);
            if (effective<existing.knownAt) existing.knownAt=effective;
            if (clean.evidenceReceivedAt && (!existing.record.evidenceReceivedAt || clean.evidenceReceivedAt<existing.record.evidenceReceivedAt)) existing.record=clean;
            continue;
          }
          unique.set(key,{record:clean,key,knownAt:effective,sources:new Set([filename])});
        } catch {skippedRecordCount++;source.skippedRecordCount++;}
      }
    } catch {source.status='unreadable';excludedFileCount++;}
    finally {if(fd!==undefined)fs.closeSync(fd);}
  }
  const ordered=[...unique.values()].sort((a,b)=>a.record.at.localeCompare(b.record.at)||a.key.localeCompare(b.key));
  const references=new Map();
  for (const value of ordered) if (['signal','forecast'].includes(value.record.type) && value.record.reference) {
    const items=references.get(value.record.reference)||new Map();
    const identity=value.record.type==='signal' ? JSON.stringify({type:'signal',action:value.record.action,method:value.record.method}) : value.key;
    const sameIdentity=items.get(identity)||[];sameIdentity.push(value);items.set(identity,sameIdentity);
    references.set(value.record.reference,items);
  }
  const ambiguous=new Set([...references].filter(([,items])=>items.size>1).map(([reference])=>reference));
  const referenceConflicts=[...ambiguous].sort().slice(0,128).map(reference=>({reference,
    sources:[...new Set([...references.get(reference).values()].flat().flatMap(value=>[...value.sources]))].sort(),
    distinctRecordCount:references.get(reference).size}));
  const values=[];
  for (const value of ordered.slice().reverse()) {
    const size=Buffer.byteLength(JSON.stringify({...value.record,evidenceReceivedAt:value.knownAt}));
    if (values.length>=LIMITS.records || outputBytes+size>LIMITS.outputBytes) {
      skippedRecordCount++;
      for(const source of sources)if(value.sources.has(source.filename)){source.status='record_limit';source.skippedRecordCount++;}
    } else {values.push(value);outputBytes+=size;}
  }
  values.reverse();
  const restoreRecords=values.filter(value=>!ambiguous.has(value.record.reference))
    .map(value=>({...value.record,evidenceReceivedAt:value.knownAt}));
  const historyWithheldRecordCount=values.length-restoreRecords.length;
  return {records:values.map(value=>({...value.record,evidenceReceivedAt:value.knownAt})),restoreRecords,metadata:{loadedAt,logSources:sources,
    skippedRecordCount,duplicateRecordCount,excludedFileCount,futureRecordCount,referenceConflicts,
    referenceConflictCount:ambiguous.size,historyWithheldRecordCount,archiveLimits:{...LIMITS},
    archivePartial:skippedRecordCount>0 || excludedFileCount>0 || historyWithheldRecordCount>0}};
}
module.exports={LIMITS,WRITE_SEGMENT_MAX,safeComputerName,resolveLogFile,appendRecord,readArchive,payloadKey};
