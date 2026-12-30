const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {safeComputerName,resolveLogFile,appendRecord,readArchive,LIMITS,WRITE_SEGMENT_MAX}=require('../companion/log-store.cjs');
const {createServer,recordedExport}=require('../companion/server.cjs');
const {createHistory}=require('../companion/market-context.cjs');
const {forecastRequest}=require('../companion/forecast.cjs');
const PublicRecords=require('../extension/public-records.js');
const ExportData=require('../extension/export-data.js');
const T=Date.parse('2026-11-14T23:34:00Z');
const iso=value=>new Date(value).toISOString();
function directory(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'machine-logs-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'Prediction-mark-AI');
  fs.mkdirSync(path.join(root,'.git'),{recursive:true});fs.writeFileSync(path.join(root,'README.md'),'fixture');
  fs.mkdirSync(path.join(root,'runtime'));
  return {dir,root,runtime:path.join(root,'runtime')};
}
function spot(time,price='$63,800.00',receipt=time) {
  return {type:'spot',at:iso(time),evidenceReceivedAt:iso(receipt),spot:{price,observedAt:iso(time)}};
}
function write(file,records) {fs.writeFileSync(file,records.map(value=>typeof value==='string'?value:JSON.stringify(value)).join('\n')+'\n');}
function forecast(time,reference,probabilityYes=.6) {
  const o=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/log-fixture',observedAt:iso(time),
    title:'BTC 15 min · 6:30–6:45 PM EST',window:{start:'2026-11-14T23:30:00Z',end:'2026-11-14T23:45:00Z'},
    pairs:[{side:'YES',threshold:'63,713.28',condition:'or above',bid:32,ask:33}],spotContext:{price:'$63,800.00',observedAt:iso(time)}});
  return {type:'forecast',at:iso(time),evidenceReceivedAt:iso(time),reference,forecast:{
    probabilityYes,actionConfidence:.7,strength:6,model:'typesafe/jev-1.14',inputHash:'a'.repeat(64),reportedCost:0,
    inputObservation:o,inputAsOf:iso(time),roundKey:o.roundKey,expiresAt:iso(time+30000),recommendation:{action:'WAIT'}}};
}

test('raw fractional score evidence survives append restore and export without entering model history',async t=>{
  const {root}=directory(t),file=resolveLogFile(root,'host-a'),record=forecast(T,'e'.repeat(64));
  const strengthEvidence={score:5.25,confidence:.4,
    probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[String(i),i===5?.75:i===6?.25:0]))};
  record.forecast.strengthEvidence={...strengthEvidence,privateValue:'PRIVATE_CANARY'};
  appendRecord(file,record);
  const archive=readArchive(file,T+1000);
  assert.deepEqual(archive.records[0].forecast.strengthEvidence,strengthEvidence);
  const exported=recordedExport(file,T+1000);
  const loaded=await ExportData.loadExport(async()=>new Response(JSON.stringify(exported)),{get(){throw Error('no fallback');}},()=>T+1000);
  assert.deepEqual(loaded.records[0].forecast.strengthEvidence,strengthEvidence);
  assert.doesNotMatch(ExportData.jsonl(loaded),/PRIVATE_CANARY|privateValue/);
  const history=createHistory();for(const value of archive.restoreRecords)history.ingest(value);
  const context=history.packet(null,null,T+1000),request=forecastRequest(context);
  assert.equal(context.roundHistory.forecastsAtIssuance.length,1);
  assert.equal(request.state.roundHistory,undefined);
  assert.doesNotMatch(JSON.stringify(request.state),/strengthEvidence|"probabilities"/);
});

test('host labels reject path aliases, reserved names and truncation collisions; case aliases fail closed',t=>{
  assert.equal(safeComputerName('HOST-A'),'host-a');assert.notEqual(safeComputerName('host-a'),safeComputerName('host-b'));
  for(const name of ['', '.', '..','../host','host/name','host\\name','host:name','host name','host.','-host','host-',
    'CON','com1','LPT9','nul','é','a'.repeat(64)])assert.throws(()=>safeComputerName(name),/unsafe/);
  const {root,runtime}=directory(t);const own=resolveLogFile(root,'host-a');
  write(path.join(runtime,'records.HOST-A.jsonl'),[spot(T)]);
  assert.throws(()=>appendRecord(own,spot(T+1)),/ambiguous/);
  const archive=readArchive(own,T+1000);assert.equal(archive.records.length,0);
  assert.equal(archive.metadata.logSources[0].status,'unsafe_or_ambiguous');
});

test('two host servers append only their own files and preserve every legacy byte',async t=>{
  const servers=[];
  t.after(()=>Promise.all(servers.map(server=>new Promise(resolve=>server.close(resolve)))));
  const {root,runtime}=directory(t);const legacy=path.join(runtime,'records.jsonl');
  const original=JSON.stringify(spot(T-1000))+'\r\n';fs.writeFileSync(legacy,original);
  const files=[resolveLogFile(root,'host-a'),resolveLogFile(root,'host-b')];
  for(const [index,logFile] of files.entries()) {
    const id=(index?'b':'a').repeat(32);const server=createServer({extensionId:id,logFile,now:()=>T+1000});
    servers.push(server);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const response=await fetch(`http://127.0.0.1:${server.address().port}/records`,{method:'POST',
      headers:{Origin:'chrome-extension://'+id,'Content-Type':'application/json','X-Market-Observer':'1',Connection:'close'},
      body:JSON.stringify(spot(T+index))});assert.equal(response.status,201);
  }
  assert.equal(fs.readFileSync(legacy,'utf8'),original);
  assert.equal(JSON.parse(fs.readFileSync(files[0],'utf8')).spot.observedAt,iso(T));
  assert.equal(JSON.parse(fs.readFileSync(files[1],'utf8')).spot.observedAt,iso(T+1));
  const archive=readArchive(files[0],T+2000);assert.equal(archive.records.length,3);
  assert.deepEqual(archive.metadata.logSources.map(value=>value.kind),['this_computer','legacy','shared_computer']);
});

test('aggregate order and sanitized dedup are deterministic while same-time conflicting prices survive',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  const foreign=path.join(runtime,'records.host-b.jsonl'),legacy=path.join(runtime,'records.jsonl');
  write(own,[spot(T+2000),spot(T,'$63,800.00',T+1000)]);
  write(foreign,[{...spot(T,'$63,800.00',T-1000),balance:'private-balance'},spot(T,'$63,900.00'),'{bad']);
  write(legacy,[spot(T-1000)]);
  const first=readArchive(own,T+3000);
  assert.equal(first.records.length,4);assert.equal(first.metadata.duplicateRecordCount,1);
  assert.equal(first.metadata.skippedRecordCount,1);
  assert.deepEqual(first.records.map(record=>record.at),[iso(T-1000),iso(T),iso(T),iso(T+2000)]);
  assert.equal(first.records.find(value=>value.spot.price==='$63,800.00'&&value.at===iso(T)).evidenceReceivedAt,iso(T+1000));
  assert.doesNotMatch(JSON.stringify(first),/private-balance|balance/);
  write(own,[spot(T,'$63,800.00',T+1000),spot(T+2000)]);
  write(foreign,['{bad',spot(T,'$63,900.00'),spot(T,'$63,800.00',T-1000)]);
  assert.deepEqual(readArchive(own,T+3000).records,first.records);
  const h=createHistory();for(const record of first.restoreRecords)h.ingest(record);
  assert.deepEqual(h.packet(null,null,T+3000).priceHistory.ambiguousSpotTimestamps,[iso(T)]);
});

test('shared and legacy evidence cannot become known before local import, including export and reimport',async t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  write(path.join(runtime,'records.host-b.jsonl'),[spot(T-1000,'$63,800.00',T-900),spot(T-1000,'$63,800.00',T-800)]);
  write(path.join(runtime,'records.jsonl'),[spot(T-2000)]);
  const archive=readArchive(own,T);
  assert.ok(archive.records.every(value=>value.evidenceReceivedAt===iso(T)));
  assert.equal(archive.metadata.duplicateRecordCount,1);
  const h=createHistory();for(const record of archive.restoreRecords)h.ingest(record);
  assert.equal(h.packet(null,null,T-1).priceHistory.lastMinuteSamples.length,0);
  assert.equal(h.packet(null,null,T).priceHistory.lastMinuteSamples.length,2);
  const exported=recordedExport(own,T);
  const loaded=await ExportData.loadExport(async()=>new Response(JSON.stringify(exported)),{get(){throw Error('no fallback');}},()=>T);
  assert.deepEqual(loaded.metadata.logSources,exported.metadata.logSources);
  assert.equal(loaded.metadata.duplicateRecordCount,1);
  assert.match(ExportData.csv(loaded),/log_sources_json/);
  assert.match(ExportData.jsonl(loaded),/records.host-b.jsonl/);
  assert.equal(loaded.metadata.logSources.find(value=>value.kind==='shared_computer').originalReceiptFrom,iso(T-900));
  const copied=path.join(runtime,'records.host-c.jsonl');write(copied,loaded.records);
  const reimported=readArchive(resolveLogFile(root,'host-d'),T+1000);
  assert.ok(reimported.records.every(value=>value.evidenceReceivedAt===iso(T+1000)));
  assert.deepEqual(reimported.records.map(value=>value.at),archive.records.map(value=>value.at));
});

test('reference collisions preserve export records and source provenance but withhold ambiguous history links',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a'),reference='f'.repeat(64);
  write(own,[forecast(T,reference)]);
  write(path.join(runtime,'records.host-b.jsonl'),[forecast(T,reference,.2),
    {type:'user_reported_outcome',at:iso(T+1000),reference,outcome:'loss'}]);
  const archive=readArchive(own,T+2000);
  assert.equal(archive.records.length,3);assert.equal(archive.restoreRecords.length,0);
  assert.equal(archive.metadata.referenceConflictCount,1);assert.equal(archive.metadata.historyWithheldRecordCount,3);
  assert.deepEqual(archive.metadata.referenceConflicts[0].sources,['records.host-a.jsonl','records.host-b.jsonl']);
  write(own,[{type:'signal',at:iso(T),reference,action:'WAIT'},{type:'signal',at:iso(T+1),reference,action:'WAIT'}]);
  fs.unlinkSync(path.join(runtime,'records.host-b.jsonl'));
  assert.equal(readArchive(own,T+2000).metadata.referenceConflictCount,0);
});

test('aggregate loader enforces file, byte and future-data bounds without rewriting sources',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  write(own,[spot(T),spot(T+1000000)]);const before=fs.readFileSync(own);
  for(let i=0;i<34;i++)write(path.join(runtime,`records.computer-${String(i).padStart(2,'0')}.jsonl`),[]);
  let archive=readArchive(own,T+1);
  assert.equal(archive.metadata.logSources.length,LIMITS.files);assert.ok(archive.metadata.excludedFileCount>=3);
  assert.equal(archive.metadata.futureRecordCount,1);assert.equal(archive.records.length,1);
  assert.deepEqual(fs.readFileSync(own),before);
  fs.truncateSync(own,LIMITS.fileBytes+1);archive=readArchive(own,T+1);
  assert.equal(archive.metadata.logSources[0].status,'size_limit');assert.equal(archive.metadata.archivePartial,true);
});

test('linked source files and runtime directory escapes are refused',t=>{
  const {dir,root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  const outside=path.join(dir,'outside.jsonl');write(outside,[spot(T)]);
  fs.linkSync(outside,own);
  assert.throws(()=>appendRecord(own,spot(T+1)),/unsafe/);
  assert.equal(readArchive(own,T+1).metadata.logSources[0].status,'unsafe_or_ambiguous');
  fs.unlinkSync(own);fs.rmdirSync(runtime);
  try {fs.symlinkSync(dir,runtime,'junction');}
  catch(error){if(['EPERM','EACCES','ENOTSUP'].includes(error.code)){t.diagnostic('Directory-link creation unavailable; hardlink guard exercised');return;}throw error;}
  assert.throws(()=>resolveLogFile(root,'host-a'),/unsafe/);
  assert.throws(()=>appendRecord(own,spot(T+1)),/unsafe/);
});

test('aggregate total-byte admission is bounded before reads',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  for(let i=0;i<4;i++) {
    const file=path.join(runtime,`records.large-${i}.jsonl`);fs.writeFileSync(file,'');fs.truncateSync(file,9*1024*1024);
  }
  const archive=readArchive(own,T);
  assert.equal(archive.metadata.logSources.reduce((total,source)=>total+source.bytesRead,0),27*1024*1024);
  assert.equal(archive.metadata.logSources.filter(source=>source.status==='size_limit').length,1);
  assert.equal(archive.metadata.archivePartial,true);
});

test('record-cap selection keeps the same latest records regardless of source line order',t=>{
  const {root}=directory(t),own=resolveLogFile(root,'host-a');
  const records=Array.from({length:LIMITS.records+2},(_,i)=>spot(T-50000+i));
  write(own,records);const forward=readArchive(own,T);
  write(own,records.reverse());const backward=readArchive(own,T);
  assert.equal(forward.records.length,LIMITS.records);assert.equal(forward.metadata.skippedRecordCount,2);
  assert.equal(forward.records[0].at,iso(T-49998));assert.deepEqual(backward.records,forward.records);
});

test('append rejects an identity swap between lstat and open before writing',t=>{
  const {root}=directory(t),own=resolveLogFile(root,'host-a');write(own,[spot(T)]);
  const originalOpen=fs.openSync;let swapped=false;
  fs.openSync=function(file,...args){if(file===own&&!swapped){swapped=true;fs.renameSync(own,own+'.original');fs.writeFileSync(own,'replacement');}return originalOpen.call(fs,file,...args);};
  try {assert.throws(()=>appendRecord(own,spot(T+1)),/unsafe/);}
  finally {fs.openSync=originalOpen;}
  assert.equal(fs.readFileSync(own,'utf8'),'replacement');
});

test('full machine logs rotate without changing existing bytes and restore newest local receipts first',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  write(own,[spot(T-1000)]);const original=fs.readFileSync(own);
  fs.truncateSync(own,LIMITS.fileBytes);
  const destination=appendRecord(own,spot(T));
  assert.equal(path.basename(destination),'records.host-a.part-0001.jsonl');
  assert.equal(fs.statSync(own).size,LIMITS.fileBytes);
  const fd=fs.openSync(own,'r'),prefix=Buffer.alloc(original.length);
  try{fs.readSync(fd,prefix,0,prefix.length,0);}finally{fs.closeSync(fd);}
  assert.deepEqual(prefix,original);
  assert.equal(appendRecord(own,spot(T+1)),destination);
  const archive=readArchive(own,T+2000);
  assert.equal(archive.metadata.logSources[0].filename,path.basename(destination));
  assert.equal(archive.metadata.logSources[0].kind,'this_computer');
  assert.ok(archive.records.some(record=>record.at===iso(T)&&record.evidenceReceivedAt===iso(T)));
});

test('rotation refuses linked segments and stops at the finite four-digit capacity without deleting files',t=>{
  const {root,runtime,dir}=directory(t),own=resolveLogFile(root,'host-a');
  assert.equal(WRITE_SEGMENT_MAX,9999);
  const segment=path.join(runtime,'records.host-a.part-9999.jsonl'),outside=path.join(dir,'outside');
  fs.writeFileSync(outside,'unchanged');fs.linkSync(outside,segment);
  assert.throws(()=>appendRecord(own,spot(T)),/unsafe/);
  fs.unlinkSync(segment);fs.writeFileSync(segment,'');fs.truncateSync(segment,LIMITS.fileBytes);
  assert.throws(()=>appendRecord(own,spot(T)),/capacity/);
  assert.equal(fs.statSync(segment).size,LIMITS.fileBytes);assert.equal(fs.readFileSync(outside,'utf8'),'unchanged');
  assert.equal(fs.existsSync(path.join(runtime,'records.host-a.part-10000.jsonl')),false);
});

test('part 0032 rotates to 0033 without rewriting history and a reopened writer restores the newest records',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a'),old=path.join(runtime,'records.host-a.part-0032.jsonl');
  write(old,[spot(T-1000)]);fs.truncateSync(old,LIMITS.fileBytes);
  const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),before=hash(old);
  const destination=appendRecord(own,spot(T));assert.equal(path.basename(destination),'records.host-a.part-0033.jsonl');
  assert.equal(appendRecord(resolveLogFile(root,'host-a'),spot(T+1)),destination);
  assert.equal(hash(old),before);assert.equal(fs.statSync(old).size,LIMITS.fileBytes);
  const archive=readArchive(own,T+2);assert.equal(archive.metadata.logSources[0].filename,'records.host-a.part-0033.jsonl');
  assert.ok(archive.records.some(record=>record.at===iso(T)&&record.evidenceReceivedAt===iso(T)));
  assert.ok(archive.records.some(record=>record.at===iso(T+1)));assert.equal(hash(old),before);
});

test('newer write segments leave all restore budgets and honest partial coverage unchanged',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  assert.deepEqual(LIMITS,{fileBytes:10485760,totalBytes:33554432,files:32,segments:32,directoryEntries:1024,
    lines:50000,records:25000,recordBytes:65536,outputBytes:10485760});
  write(own,[spot(T)]);
  for(let index=1;index<=35;index++)write(path.join(runtime,`records.host-a.part-${String(index).padStart(4,'0')}.jsonl`),[spot(T+index)]);
  const destination=appendRecord(own,spot(T+36));assert.equal(path.basename(destination),'records.host-a.part-0035.jsonl');
  const archive=readArchive(own,T+1000);
  assert.equal(archive.metadata.logSources.length,32);assert.equal(archive.metadata.logSources[0].filename,'records.host-a.part-0035.jsonl');
  assert.equal(archive.metadata.excludedFileCount,4);assert.equal(archive.metadata.archivePartial,true);
  assert.deepEqual(archive.records.map(record=>record.at),Array.from({length:33},(_,index)=>iso(T+index+4)));
  assert.ok(archive.metadata.logSources.reduce((sum,source)=>sum+source.bytesRead,0)<=33554432);
  assert.deepEqual(archive.metadata.archiveLimits,LIMITS);
});

test('exact file-byte capacity fits before immutable rotation and malformed later segments fail closed',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a'),record=spot(T);
  const size=Buffer.byteLength(JSON.stringify(PublicRecords.sanitize(record))+'\n');
  fs.writeFileSync(own,'');fs.truncateSync(own,LIMITS.fileBytes-size);
  assert.equal(appendRecord(own,record),own);assert.equal(fs.statSync(own).size,LIMITS.fileBytes);
  const before=crypto.createHash('sha256').update(fs.readFileSync(own)).digest('hex');
  assert.equal(path.basename(appendRecord(own,spot(T+1))),'records.host-a.part-0001.jsonl');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(own)).digest('hex'),before);
  const malformed=path.join(runtime,'records.host-a.part-0000.jsonl');fs.writeFileSync(malformed,'');
  assert.throws(()=>appendRecord(own,spot(T+2)),/invalid log segment/);fs.unlinkSync(malformed);
  const alias=path.join(runtime,'records.HOST-A.part-0033.jsonl');fs.writeFileSync(alias,'');
  assert.throws(()=>appendRecord(own,spot(T+2)),/ambiguous log filename/);
});

test('the directory-entry budget forbids creating a 1025th log while safe existing files stay appendable',t=>{
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');write(own,[spot(T)]);
  for(let index=0;index<LIMITS.directoryEntries-1;index++)fs.writeFileSync(path.join(runtime,'fixture-'+index),'');
  assert.equal(fs.readdirSync(runtime).length,1024);
  assert.equal(appendRecord(own,spot(T+1)),own);assert.equal(fs.readdirSync(runtime).length,1024);
  fs.truncateSync(own,LIMITS.fileBytes);
  assert.throws(()=>appendRecord(own,spot(T+2)),/log directory entry limit/);
  assert.equal(fs.readdirSync(runtime).length,1024);assert.equal(fs.existsSync(path.join(runtime,'records.host-a.part-0001.jsonl')),false);
  const extra=path.join(runtime,'fixture-over-limit');fs.writeFileSync(extra,'');
  assert.throws(()=>appendRecord(own,spot(T+3)),/log directory entry limit/);
  assert.throws(()=>readArchive(own,T+4),/log directory entry limit/);
});

test('context restores only at startup, leaves current live state empty and excludes machine/path provenance',async t=>{
  // Node runs after hooks in registration order. Close SQLite before directory cleanup.
  let server;
  t.after(()=>server&&new Promise(resolve=>server.close(resolve)));
  const {root,runtime}=directory(t),own=resolveLogFile(root,'host-a');
  write(path.join(runtime,'records.sky-computer.jsonl'),[spot(T-1000)]);
  server=createServer({extensionId:'c'.repeat(32),logFile:own,now:()=>T});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const get=async route=>(await fetch(base+route,{headers:{Connection:'close'}})).json();
  const snapshot=await get('/snapshot');assert.equal(snapshot.observedAt,undefined);
  assert.equal(snapshot.logDestination,own);assert.equal(snapshot.logArchive.logSources[0].computerName,'sky-computer');
  const packet=await get('/context');assert.equal(packet.current.observation,null);
  assert.equal(packet.priceHistory.lastMinuteSamples.length,1);
  assert.doesNotMatch(JSON.stringify(forecastRequest(packet)),/sky-computer|records\.|machine-logs-|logSources|logDestination/);
  write(path.join(runtime,'records.new-computer.jsonl'),[spot(T-500)]);
  assert.equal((await get('/context')).priceHistory.lastMinuteSamples.length,1);
  assert.equal((await get('/export')).metadata.recordCount,2);
});
