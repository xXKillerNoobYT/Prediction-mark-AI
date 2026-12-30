'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),net=require('node:net'),crypto=require('node:crypto'),{spawn,spawnSync,execFileSync}=require('node:child_process');
const ROOT=path.resolve(__dirname,'..'),ID='a'.repeat(32),ORIGIN=`chrome-extension://${ID}/`,HASH=value=>crypto.createHash('sha256').update(value).digest('hex');
const SOURCE=require('../companion/server.cjs').BOOTSTRAP_SOURCE_FILES;
const Startup=require('../extension/companion-startup.js');
const BUILD=path.join(ROOT,'.test-artifacts/native-host-build'),BINARY=path.join(BUILD,'CompanionHost.exe');
const artifacts=path.join(ROOT,'.test-artifacts/S1-native-host-tests');
const PWSH=execFileSync('where.exe',['pwsh'],{encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/).find(file=>fs.existsSync(file));
const psQuote=value=>"'"+value.replaceAll("'","''")+"'";
function powershell(script){return execFileSync(PWSH,['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:1024*1024}).trim();}
function frameworkTempParent(value){
  try{
    const shell=path.join(process.env.WINDIR||'','System32/WindowsPowerShell/v1.0/powershell.exe');if(!path.isAbsolute(shell)||!fs.existsSync(shell))return null;
    const script=`
$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
try{
 if($PSVersionTable.PSEdition-ne'Desktop'-or$PSVersionTable.PSVersion.Major-ne5){throw 'unavailable'}
 $value=[Console]::In.ReadToEnd()|ConvertFrom-Json
 if($value-isnot[string]-or-not[IO.Path]::IsPathRooted($value)-or$value.StartsWith(([string][char]92+[char]92))-or$value.IndexOf([char]34)-ge0){throw 'unavailable'}
 $full=[IO.Path]::GetFullPath($value).TrimEnd([IO.Path]::DirectorySeparatorChar)
 if(-not[string]::Equals([IO.Path]::GetFullPath($full).TrimEnd([IO.Path]::DirectorySeparatorChar),$full,[StringComparison]::OrdinalIgnoreCase)){throw 'unavailable'}
 $current=$full;$complete=$false
 for($depth=0;$depth-lt64;$depth++){if([string]::IsNullOrEmpty($current)){$complete=$true;break};if(-not[IO.Directory]::Exists($current)-or([IO.File]::GetAttributes($current)-band[IO.FileAttributes]::ReparsePoint)-ne0){throw 'unavailable'};$current=[IO.Path]::GetDirectoryName($current)}
 if(-not$complete){throw 'unavailable'}
 [ordered]@{parent=$full;plain=$true}|ConvertTo-Json -Compress
}catch{[ordered]@{parent=$null;plain=$false}|ConvertTo-Json -Compress}`;
    const result=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',script],{input:JSON.stringify(value),encoding:'utf8',stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:10000,maxBuffer:8192});
    if(result.status!==0||result.error||result.stderr||typeof result.stdout!=='string'||Buffer.byteLength(result.stdout)>8192)return null;
    const parsed=JSON.parse(result.stdout);return parsed&&Object.keys(parsed).sort().join(',')==='parent,plain'&&parsed.plain===true&&typeof parsed.parent==='string'?parsed.parent:null;
  }catch{return null;}
}
function fixtureTempParent(value,{normalize=frameworkTempParent,identity=target=>fs.statSync(target,{bigint:true}),realpath=target=>fs.realpathSync(target)}={}){
  try{
    const valid=target=>typeof target==='string'&&target.length>3&&target.length<=32767&&path.isAbsolute(target)&&!target.startsWith('\\\\')&&!target.includes('"');
    assert.ok(valid(value));const before=identity(value),candidate=normalize(value);assert.ok(valid(candidate));assert.equal(path.parse(value).root.toLowerCase(),path.parse(candidate).root.toLowerCase());
    const same=other=>before.isDirectory()&&other.isDirectory()&&typeof before.dev==='bigint'&&typeof before.ino==='bigint'&&before.dev>=0n&&before.ino>0n&&before.dev===other.dev&&before.ino===other.ino;
    assert.ok(same(identity(candidate)));assert.equal(realpath(candidate),candidate);assert.ok(same(identity(value)));return candidate;
  }catch{throw Error('FIXTURE_TEMP_PARENT_UNVERIFIED');}
}
let temp,tempParent,sid,nodeBinary,serial=0;const clients=new Set(),fixtures=new Set();
function ownedTree(target){const absolute=path.resolve(target),real=fs.realpathSync(target);assert.equal(path.dirname(temp),tempParent);assert.ok(path.basename(temp).startsWith('pmai-native-host-'));assert.equal(fs.realpathSync(temp),temp);assert.equal(fs.lstatSync(temp).isSymbolicLink(),false);assert.ok(absolute===temp||absolute.startsWith(temp+path.sep));assert.equal(real,absolute);assert.equal(fs.lstatSync(target).isSymbolicLink(),false);return absolute;}
function safeRemove(){const base=ownedTree(temp);const visit=folder=>{for(const entry of fs.readdirSync(folder,{withFileTypes:true})){const file=path.join(folder,entry.name);ownedTree(file);const stat=fs.lstatSync(file);assert.equal(stat.isSymbolicLink(),false);if(stat.isDirectory())visit(file);else assert.equal(stat.nlink,1);}};visit(base);fs.rmSync(base,{recursive:true,force:false,maxRetries:5,retryDelay:100});}
function secure(folder){powershell(`
$ErrorActionPreference='Stop';$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User;$folder=${psQuote(folder)}
function Protect-FixtureItem([string]$Target,[bool]$Directory){
  if($Directory){$acl=[Security.AccessControl.DirectorySecurity]::new();$inheritance=[Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'}else{$acl=[Security.AccessControl.FileSecurity]::new();$inheritance=[Security.AccessControl.InheritanceFlags]::None}
  $acl.SetAccessRuleProtection($true,$false);$acl.SetOwner($sid)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,[Security.AccessControl.FileSystemRights]::FullControl,$inheritance,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow))
  # Fresh Owner/Access-only descriptor: Audit and Group remain unmodified.
  $sections=[Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
  if($Directory){$item=[IO.DirectoryInfo]::new($Target);[IO.FileSystemAclExtensions]::SetAccessControl($item,[Security.AccessControl.DirectorySecurity]$acl);$actual=[IO.FileSystemAclExtensions]::GetAccessControl($item,$sections)}else{$item=[IO.FileInfo]::new($Target);[IO.FileSystemAclExtensions]::SetAccessControl($item,[Security.AccessControl.FileSecurity]$acl);$actual=[IO.FileSystemAclExtensions]::GetAccessControl($item,$sections)}
  $rules=@($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  if($actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $sid.Value -or -not $actual.AreAccessRulesProtected -or $rules.Count -ne 1){throw 'FIXTURE_ACL_UNCONFIRMED'}
  $rule=$rules[0];if($rule.IdentityReference.Value -cne $sid.Value -or $rule.IsInherited -or $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $rule.InheritanceFlags -ne $inheritance -or $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None){throw 'FIXTURE_ACL_UNCONFIRMED'}
}
Protect-FixtureItem $folder $true
foreach($file in [IO.Directory]::GetFiles($folder)){Protect-FixtureItem $file $false}
`);}
const fixtureDiagnosticRoles=['host_directory','host_config','host_binary','synthetic_repo','synthetic_node',...SOURCE.map((_,i)=>'src'+i)];
const fixtureDiagnosticFacts=['configExists','configSizeBound','keysExact','versionValid','extensionValid','ownerSidMatches','repoMatches','nodeMatches','portValid','sourceHashFormat','aggregateMatches'];
const ownData=(value,key)=>value&&typeof value==='object'?Object.getOwnPropertyDescriptor(value,key)?.value:undefined;
function canonicalDetail(raw,invocation){
  const boolean=key=>typeof ownData(raw,key)==='boolean'?ownData(raw,key):null,stamp=ownData(raw,'at'),argc=ownData(raw,'argc'),arg=ownData(raw,'arg');
  const result={at:typeof stamp==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(stamp)&&Number.isFinite(Date.parse(stamp))&&new Date(stamp).toISOString()===stamp?stamp:null,
    method:boolean('method'),argc:Number.isInteger(argc)&&argc>=0&&argc<=3?argc:null,arg:['null','string','other','unavailable'].includes(arg)?arg:'unavailable',nonempty:boolean('nonempty'),same:boolean('same'),hostFailure:boolean('hostFailure'),code:ownData(raw,'code')===null?null:boolean('hostFailure')===true&&ownData(raw,'code')==='host_config_unverified'?'host_config_unverified':'unavailable',
    rooted:boolean('rooted'),unc:boolean('unc'),quoted:boolean('quoted'),normalized:boolean('normalized'),selfReparse:boolean('selfReparse'),ancestorReparse:boolean('ancestorReparse'),scanComplete:boolean('scanComplete'),reason:'unavailable'};
  if(result.method!==true||result.argc!==1||!['pass','host_config_unverified'].includes(invocation)
    ||invocation==='host_config_unverified'&&(result.hostFailure!==true||result.code!=='host_config_unverified')
    ||invocation==='pass'&&(result.hostFailure!==null||result.code!==null))return result;
  if(invocation==='host_config_unverified'&&(result.arg==='null'||result.arg==='string'&&(result.nonempty===false||result.rooted===false||result.unc===true||result.quoted===true)))result.reason='input_rejected';
  else if(result.arg==='string'&&result.nonempty===true&&result.same===true&&result.rooted===true&&result.unc===false&&result.quoted===false){
    if(result.normalized===false&&invocation==='host_config_unverified')result.reason='normalization_mismatch';
    else if(result.normalized===true&&result.scanComplete===true){
      if(result.selfReparse===true&&invocation==='host_config_unverified')result.reason='reparse_self';
      else if(result.selfReparse===false&&result.ancestorReparse===true&&invocation==='host_config_unverified')result.reason='reparse_ancestor';
      else if(result.selfReparse===false&&result.ancestorReparse===false)result.reason='no_rejection_observed';
    }
  }
  return result;
}
function fixtureDiagnostic(ordinal,before,after){
  const status=value=>['pass','host_config_unverified','unavailable'].includes(value)?value:'unavailable';
  const boolean=value=>typeof value==='boolean'?value:null;
  function snapshot(raw){
    const source=ownData(raw,'rows'),facts=ownData(raw,'facts');
    return {available:ownData(raw,'available')===true&&!Array.isArray(raw)&&Array.isArray(source)&&source.length===fixtureDiagnosticRoles.length,facts:Object.fromEntries(fixtureDiagnosticFacts.map(key=>[key,boolean(ownData(facts,key))])),rows:fixtureDiagnosticRoles.map((role,i)=>{
      const row=Array.isArray(source)?ownData(source,String(i)):null,checks=ownData(row,'role')===role?ownData(row,'checks'):null;
      const value=index=>Array.isArray(checks)?ownData(checks,String(index)):undefined;
      const count=index=>Number.isInteger(value(index))&&value(index)>=0&&value(index)<=4096?value(index):null;
      return i===0?[status(value(0)),status(value(1)),boolean(value(2)),count(3)]
        :i<3?[status(value(0)),boolean(value(1)),count(2)]:i===3?[status(value(0))]:[status(value(0)),boolean(value(1))];
    })};
  }
  const pre=snapshot(before),post=snapshot(after),left=canonicalDetail(ownData(before,'canonical'),pre.rows[0][0]),right=canonicalDetail(ownData(after,'canonical'),post.rows[0][0]),result={schema:'pmai-native-fixture-config/v1',syntheticOnly:true,diagnosticDoesNotAuthorize:true,case:'ordinary_cold_handoff',fixtureOrdinal:Number.isInteger(ordinal)&&ordinal>=1&&ordinal<=1000?ordinal:null,nativeActualContextObserved:false,truncated:false,
    preflightAvailable:pre.available,readbackAvailable:post.available,facts:{preflight:pre.facts,readback:post.facts},rows:fixtureDiagnosticRoles.map((role,i)=>({role,preflight:pre.rows[i],readback:post.rows[i]})),canonical:Object.fromEntries(Object.keys(left).map(key=>[key,[left[key],right[key]]]))};
  if(result.rows.length>80||Buffer.byteLength(JSON.stringify(result))>8192)return {...result,truncated:true,preflightAvailable:false,readbackAvailable:false,facts:{preflight:snapshot(null).facts,readback:snapshot(null).facts},rows:[]};
  return result;
}
function readFixtureDiagnostic(f){
  try{
    assert(fixtures.has(f));ownedTree(f.host);ownedTree(f.repo);
    const targets=[{role:'host_directory',file:f.host,directory:true},{role:'host_config',file:path.join(f.host,'host-config.json')},{role:'host_binary',file:path.join(f.host,'CompanionHost.exe')},{role:'synthetic_repo',file:f.repo,directory:true},{role:'synthetic_node',file:nodeBinary},...SOURCE.map((relative,i)=>({role:'src'+i,file:path.join(f.repo,relative),relative}))];
    for(const target of targets){ownedTree(path.dirname(target.file));if(fs.existsSync(target.file))ownedTree(target.file);}
    const shell=path.join(process.env.WINDIR||'','System32/WindowsPowerShell/v1.0/powershell.exe');if(!path.isAbsolute(shell)||!fs.existsSync(shell))return null;
    const script=`
$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$p=[Console]::In.ReadToEnd()|ConvertFrom-Json;$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$assembly=[Reflection.Assembly]::LoadFile($p.targets[2].file);$type=$assembly.GetType('CompanionHost');$failureType=$assembly.GetType('HostFailure');$flags=[Reflection.BindingFlags]'NonPublic,Static';$canonical=$type.GetMethod('Canonical',$flags);$secure=$type.GetMethod('Secure',$flags)
function CanonicalDetail($Method,[ref]$InvocationArgs,[string]$Expected){
 $Arguments=$InvocationArgs.Value
 $d=[ordered]@{at=[DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");method=$null;argc=$(if($null-eq$Arguments){0}else{$Arguments.Length});arg='unavailable';nonempty=$null;same=$null;hostFailure=$null;code=$null;rooted=$null;unc=$null;quoted=$null;normalized=$null;selfReparse=$null;ancestorReparse=$null;scanComplete=$false}
 try{$parameters=$Method.GetParameters();$d.method=($Method.DeclaringType-eq$type-and$Method.Module.Assembly-eq$assembly-and$Method.Name-ceq'Canonical'-and$Method.IsStatic-and$Method.ReturnType-eq[string]-and$parameters.Length-eq1-and$parameters[0].ParameterType-eq[string])}catch{$d.method=$false}
 if($d.argc-ne1){return $d};$value=$Arguments[0];$d.arg=if($null-eq$value){'null'}elseif($value-is[string]){'string'}else{'other'}
 if($d.arg-eq'null'){$d.nonempty=$false;$d.same=$false;$d.rooted=$false;return $d};if($d.arg-ne'string'){return $d}
 $d.nonempty=($value.Length-gt0);$d.same=[string]::Equals($value,$Expected,[StringComparison]::Ordinal);$d.rooted=[IO.Path]::IsPathRooted($value);$d.unc=$value.StartsWith(([string][char]92+[char]92),[StringComparison]::Ordinal);$d.quoted=($value.IndexOf([char]34)-ge0)
 if(-not$d.method-or-not$d.same-or-not$d.rooted-or$d.unc-or$d.quoted){return $d}
 try{$full=[IO.Path]::GetFullPath($value).TrimEnd([IO.Path]::DirectorySeparatorChar);$d.normalized=[string]::Equals($full,$value.TrimEnd([IO.Path]::DirectorySeparatorChar),[StringComparison]::OrdinalIgnoreCase)}catch{return $d}
 if(-not$d.normalized){return $d};$current=$full;$ancestorFound=$false
 try{for($depth=0;$depth-lt64;$depth++){if([string]::IsNullOrEmpty($current)){$d.scanComplete=$true;$d.ancestorReparse=$ancestorFound;break};if(-not([IO.File]::Exists($current)-or[IO.Directory]::Exists($current))){break};$linked=(([IO.File]::GetAttributes($current)-band[IO.FileAttributes]::ReparsePoint)-ne0);if($depth-eq0){$d.selfReparse=$linked}elseif($linked){$ancestorFound=$true;$d.ancestorReparse=$true};$current=[IO.Path]::GetDirectoryName($current)}}catch{}
 return $d
}
function Guard($Method,[object[]]$Arguments){
 if($script:captureCanonical){try{$script:canonicalDetail=CanonicalDetail $Method ([ref]$Arguments) $script:expectedCanonical}catch{$script:canonicalDetail=$null}}
 try{$null=$Method.Invoke($null,$Arguments);return 'pass'}catch{$e=$_.Exception;while($e.InnerException){$e=$e.InnerException};$field=$e.GetType().GetField('Code',[Reflection.BindingFlags]'Instance,Public,NonPublic');if($script:captureCanonical-and$script:canonicalDetail){try{$script:canonicalDetail.hostFailure=($e.GetType()-eq$failureType);$script:canonicalDetail.code=if($script:canonicalDetail.hostFailure-and$field-and$field.GetValue($e)-ceq'HOST_CONFIG_UNVERIFIED'){'host_config_unverified'}else{'unavailable'}}catch{$script:canonicalDetail.code='unavailable'}};if($field -and $field.GetValue($e)-ceq'HOST_CONFIG_UNVERIFIED'){return 'host_config_unverified'};return 'unavailable'}
}
function HashFile([string]$File){try{$h=[Security.Cryptography.SHA256]::Create();try{return [BitConverter]::ToString($h.ComputeHash([IO.File]::ReadAllBytes($File))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}}catch{return $null}}
$facts=[ordered]@{configExists=[IO.File]::Exists($p.targets[1].file);configSizeBound=$null;keysExact=$null;versionValid=$null;extensionValid=$null;ownerSidMatches=$null;repoMatches=$null;nodeMatches=$null;portValid=$null;sourceHashFormat=$null;aggregateMatches=$null};$config=$null
if($facts.configExists){$facts.configSizeBound=([IO.FileInfo]::new($p.targets[1].file).Length-le65536);if($facts.configSizeBound){try{$config=[IO.File]::ReadAllText($p.targets[1].file)|ConvertFrom-Json}catch{}}}
if($config){$facts.keysExact=((@($config.PSObject.Properties.Name|Sort-Object)-join',')-ceq'extensionId,nodePath,nodeSha256,ownerSid,port,repoRoot,sourceFiles,sourceHash,v');$facts.versionValid=($config.v-is[int]-and$config.v-eq1);$facts.extensionValid=($config.extensionId-is[string]-and$config.extensionId-cmatch'^[a-p]{32}$');$facts.ownerSidMatches=($config.ownerSid-ceq$sid);$facts.repoMatches=($config.repoRoot-ceq$p.targets[3].file);$facts.nodeMatches=($config.nodePath-ceq$p.targets[4].file);$facts.portValid=($config.port-is[int]-and$config.port-ge1024-and$config.port-le65535);$facts.sourceHashFormat=($config.sourceHash-is[string]-and$config.sourceHash-cmatch'^[a-f0-9]{64}$')}
$writes=[Security.AccessControl.FileSystemRights]'WriteData,AppendData,WriteAttributes,WriteExtendedAttributes,ChangePermissions,TakeOwnership,Delete,DeleteSubdirectoriesAndFiles';$material='';$sourceReadsKnown=$true
$script:captureCanonical=$false;$script:canonicalDetail=$null
$rows=@(for($i=0;$i-lt$p.targets.Count;$i++){$item=$p.targets[$i];$c=$null;if($i-eq0-or$i-ge3){$script:captureCanonical=($i-eq0);$script:expectedCanonical=[string]$item.file;$c=Guard $canonical @([string]$item.file);$script:captureCanonical=$false}
 if($i-lt3){$s=Guard $secure @([string]$item.file,$sid,[bool]$item.directory);$owner=$null;$foreign=$null;try{$acl=if($item.directory){[IO.Directory]::GetAccessControl($item.file)}else{[IO.File]::GetAccessControl($item.file)};$owner=($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value-ceq$sid);$foreign=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|Where-Object{$_.AccessControlType-eq'Allow'-and($_.FileSystemRights-band$writes)-ne0-and$_.IdentityReference.Value-notin@($sid,'S-1-5-18','S-1-5-32-544','S-1-3-0')}).Count}catch{};$checks=if($i-eq0){@($c,$s,$owner,$foreign)}else{@($s,$owner,$foreign)}}
 elseif($i-eq3){$checks=@($c)}else{$actual=HashFile $item.file;$expected=$null;if($i-eq4){if($config){$expected=$config.nodeSha256}}else{if($config){$matches=@($config.sourceFiles|Where-Object{$_.path-ceq$item.relative});if($matches.Count-eq1){$expected=$matches[0].sha256}};if($actual){$material+=$item.relative+' '+$actual+[char]10}else{$sourceReadsKnown=$false}};$hashMatch=$null;if($actual-is[string]-and$expected-is[string]-and$expected-cmatch'^[a-f0-9]{64}$'){$hashMatch=($actual-ceq$expected)};$checks=@($c,$hashMatch)}
 [ordered]@{role=$item.role;checks=$checks}
})
if($config-and$facts.sourceHashFormat-and$sourceReadsKnown){$h=[Security.Cryptography.SHA256]::Create();try{$digest=[BitConverter]::ToString($h.ComputeHash([Text.Encoding]::UTF8.GetBytes($material))).Replace('-','').ToLowerInvariant();$facts.aggregateMatches=($digest-ceq$config.sourceHash)}finally{$h.Dispose()}}
[ordered]@{available=$true;facts=$facts;rows=$rows;canonical=$script:canonicalDetail}|ConvertTo-Json -Depth 7 -Compress
`;
    return JSON.parse(execFileSync(shell,['-NoProfile','-NonInteractive','-Command',script],{input:JSON.stringify({targets}),encoding:'utf8',stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:10000,maxBuffer:32768}).trim().replace(/^\uFEFF/,''));
  }catch(error){return {available:false,timedOut:ownData(error,'code')==='ETIMEDOUT'};}
}
async function port(){const s=net.createServer();await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));const value=s.address().port;await new Promise(resolve=>s.close(resolve));assert.notEqual(value,8765);return value;}
function frame(value){const body=Buffer.isBuffer(value)?value:Buffer.from(typeof value==='string'?value:JSON.stringify(value)),head=Buffer.alloc(4);head.writeUInt32LE(body.length);return Buffer.concat([head,body]);}
function assertStarting(reply){assert.equal(reply.state,'starting',JSON.stringify(reply));assert.equal(reply.code,'STARTUP_BUSY');assert.equal(Object.hasOwn(reply,'instanceId'),false);assert.equal(Object.hasOwn(reply,'sourceHash'),false);}
function client(folder,origin=ORIGIN){
  const child=spawn(path.join(folder,'CompanionHost.exe'),[origin],{windowsHide:true,stdio:['pipe','pipe','pipe']}),queue=[],waiters=[];let data=Buffer.alloc(0),error='';
  clients.add(child);child.once('exit',()=>clients.delete(child));child.stdin.on('error',()=>{});
  child.stderr.on('data',d=>error+=d);child.stdout.on('data',chunk=>{data=Buffer.concat([data,chunk]);while(data.length>=4&&data.length>=4+data.readUInt32LE(0)){const size=data.readUInt32LE(0);assert.ok(size>0&&size<=4096);const reply=JSON.parse(data.subarray(4,4+size));data=data.subarray(4+size);const owner=[...fixtures].find(f=>f.host===folder);if(owner&&(['starting','ready_started','ready_preserved'].includes(reply.state)||['STARTUP_TIMEOUT','NEW_COMPANION_NOT_STOPPED'].includes(reply.code)))owner.expectExit=true;if(waiters.length)waiters.shift()(reply);else queue.push(reply);}});
  return {child,raw(bytes){child.stdin.write(bytes);},async next(){if(queue.length)return queue.shift();return Promise.race([new Promise(resolve=>waiters.push(resolve)),new Promise((_,reject)=>setTimeout(()=>reject(Error('synthetic host response timeout')),25000).unref())]);},async request(edit={},fragmented=false){const bytes=frame({v:1,op:'ENSURE_STATUS',requestId:crypto.randomUUID(),expiresAt:new Date(Date.now()+19000).toISOString(),...edit});if(fragmented){for(const chunk of [bytes.subarray(0,1),bytes.subarray(1,3),bytes.subarray(3,11),bytes.subarray(11)]){child.stdin.write(chunk);await new Promise(setImmediate);}}else child.stdin.write(bytes);return this.next();},async close(){if(!child.stdin.writableEnded)child.stdin.end();if(child.exitCode===null)await Promise.race([new Promise(resolve=>child.once('exit',resolve)),new Promise((_,reject)=>setTimeout(()=>reject(Error('synthetic host EOF timeout')),5000).unref())]);assert.equal(error,'');}};
}
const fixtureProgram="'use strict';const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');const root=process.argv[3],config=JSON.parse(fs.readFileSync(path.join(root,'fixture.json'),'utf8'));const flags={running:config.active===true,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false};if(config.badBoolean)flags.requestInFlight='false';const instanceId=crypto.randomUUID();let server,stopping=false;process.on('exit',()=>{const temp=path.join(root,'stopped-'+instanceId+'.tmp');fs.writeFileSync(temp,config.stopNonce,{flag:'wx'});fs.renameSync(temp,path.join(root,'stopped'));});const stop=setInterval(()=>{if(fs.existsSync(path.join(root,'SET_OFF')))flags.running=false;else if(fs.existsSync(path.join(root,'SET_ACTIVE')))flags.running=true;if(!fs.existsSync(path.join(root,'STOP'))||fs.readFileSync(path.join(root,'STOP'),'utf8')!==config.stopNonce||stopping)return;stopping=true;clearInterval(stop);if(server&&server.listening)server.close(()=>process.exit(0));else process.exit(0);},25);function beginListening(){if(stopping)return;if(config.holdListen&&!fs.existsSync(path.join(root,'ALLOW_LISTEN'))){setTimeout(beginListening,25);return;}server=http.createServer((req,res)=>{if(req.url!=='/bootstrap/status'){res.writeHead(404);res.end();return;}res.setHeader('Content-Type','application/json');const body=JSON.stringify({version:1,instanceId,pid:process.pid,sourceHash:config.sourceHash,buildVersion:'0.0.6',ready:true,provider:flags});if(config.trickle){let i=0;const timer=setInterval(()=>{if(i<body.length)res.write(body[i++]);else{clearInterval(timer);res.end();}},200);res.once('close',()=>clearInterval(timer));}else res.end(body);});server.listen(config.port,'127.0.0.1',()=>fs.appendFileSync(path.join(root,'started.jsonl'),JSON.stringify({pid:process.pid})+String.fromCharCode(10)));}setTimeout(beginListening,config.delay||0);";
async function fixture(options={}){
  const base=path.join(temp,'fixture-'+(++serial)),repo=path.join(base,'repo'),host=path.join(base,'host');fs.mkdirSync(repo,{recursive:true});fs.mkdirSync(host,{recursive:true});secure(host);fs.copyFileSync(BINARY,path.join(host,'CompanionHost.exe'));
  for(const file of SOURCE){const target=path.join(repo,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,file==='companion/server.cjs'?fixtureProgram:file==='package.json'?'{"name":"synthetic-native-host","private":true,"type":"commonjs"}':'synthetic source '+file+'\n');}
  const sourceFiles=SOURCE.map(file=>({path:file,sha256:HASH(fs.readFileSync(path.join(repo,file)))})),sourceHash=HASH(sourceFiles.map(row=>row.path+' '+row.sha256+'\n').join('')),listenPort=await port();
  const config={v:1,extensionId:ID,ownerSid:sid,repoRoot:repo,nodePath:nodeBinary,nodeSha256:HASH(fs.readFileSync(nodeBinary)),port:listenPort,sourceHash,sourceFiles};
  const stopNonce=crypto.randomUUID();
  fs.writeFileSync(path.join(host,'host-config.json'),JSON.stringify(config));fs.writeFileSync(path.join(repo,'fixture.json'),JSON.stringify({port:listenPort,sourceHash,stopNonce,...options}));
  secure(host);
  let cleaned=false;
  const result={repo,host,config,ordinal:serial,port:listenPort,expectExit:false,save(){fs.writeFileSync(path.join(host,'host-config.json'),JSON.stringify(config));},start(){this.expectExit=true;return spawn(nodeBinary,[path.join(repo,'companion/server.cjs'),'--repo-root',repo],{windowsHide:true,stdio:'ignore'});},async ready(){for(let i=0;i<100;i++){try{return await get(listenPort);}catch{}await new Promise(resolve=>setTimeout(resolve,50));}throw Error('synthetic companion not ready');},starts(){const file=path.join(repo,'started.jsonl');return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];},async cleanup(){if(cleaned)return;assert.equal([...clients].some(c=>c.spawnfile===path.join(host,'CompanionHost.exe')),false,'synthetic host client still active');ownedTree(repo);fs.writeFileSync(path.join(repo,'STOP'),stopNonce);const required=this.expectExit||this.starts().length>0;for(let i=0;i<(required?100:6)&&!fs.existsSync(path.join(repo,'stopped'));i++)await new Promise(resolve=>setTimeout(resolve,50));if(required)assert.equal(fs.readFileSync(path.join(repo,'stopped'),'utf8'),stopNonce,'synthetic child exit not confirmed');cleaned=true;}};
  fixtures.add(result);return result;
}
async function get(port){return new Promise((resolve,reject)=>{const req=http.get({hostname:'127.0.0.1',port,path:'/bootstrap/status',timeout:400},res=>{let body='';res.on('data',d=>body+=d);res.on('end',()=>{try{resolve(JSON.parse(body));}catch(e){reject(e);}});});req.on('error',reject);req.on('timeout',()=>req.destroy(Error('synthetic HTTP timeout')));});}
async function deadLaunch(f,edit={}){
  const child=spawn(nodeBinary,['-e','process.exit(0)'],{windowsHide:true,stdio:'ignore'}),pid=child.pid;
  await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error('synthetic identity child failed')));});
  const value={v:1,state:'created',launchId:crypto.randomUUID(),sourceHash:f.config.sourceHash,requestedAt:new Date(Date.now()-60000).toISOString(),pid,createdAt:new Date(Date.now()-59000).toISOString().replace('Z','000Z'),instanceId:null,...edit};
  const raw=Buffer.from(JSON.stringify(value,null,2)+'\r\n');fs.writeFileSync(path.join(f.host,'launch-state.json'),raw);secure(f.host);
  return {value,raw,tombstone:path.join(f.host,`launch-retired-${value.launchId}.json`)};
}
function startupBridge(f,{stored={},beforePost=()=>{},afterReply=()=>{}}={}){
  const sent=[],replies=[],writes=[],ready=[],transportErrors=[],closing=[],ports=[];
  const events=()=>{const callbacks=[];return {addListener(fn){callbacks.push(fn);},emit(value){for(const fn of callbacks)fn(value);}};};
  const chrome={storage:{session:{async get(key){return {[key]:structuredClone(stored[key])};},async set(value){writes.push(structuredClone(value));Object.assign(stored,structuredClone(value));}}},runtime:{connectNative(name){
    assert.equal(name,Startup.HOST);const c=client(f.host);let closed=false;
    const p={onMessage:events(),onDisconnect:events(),postMessage(message){
      sent.push({at:Date.now(),message:structuredClone(message)});beforePost(sent.length,message);
      c.raw(frame(message));void c.next().then(reply=>{
        const file=path.join(f.host,'launch-state.json'),launch=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
        replies.push({at:Date.now(),reply,launch});afterReply(reply,launch);
        if(!closed)p.onMessage.emit(reply);
      }).catch(error=>{transportErrors.push(error.message);if(!closed)p.onDisconnect.emit();});
    },disconnect(){if(closed)return;closed=true;closing.push(c.close());}};
    c.child.once('exit',()=>{if(!closed)p.onDisconnect.emit();});ports.push(p);return p;
  }}};
  const controller=Startup.create({chrome,randomId:()=>crypto.randomUUID(),onReady:value=>ready.push(value)});
  return {controller,sent,replies,writes,stored,ready,ports,transportErrors,async close(){controller.dispose();await Promise.all(closing);}};
}
test.before(()=>{
  assert.equal(process.platform,'win32','native host release checks require Windows');assert.ok(Array.isArray(SOURCE));assert.equal(SOURCE.length,55);assert.equal(new Set(SOURCE).size,55);
  tempParent=fixtureTempParent(fs.realpathSync(os.tmpdir()));temp=fs.mkdtempSync(path.join(tempParent,'pmai-native-host-'));ownedTree(temp);fs.mkdirSync(artifacts,{recursive:true});
  nodeBinary=path.join(temp,'PMAIStartupFixtureNode.exe');fs.copyFileSync(process.execPath,nodeBinary);assert.equal(HASH(fs.readFileSync(nodeBinary)),HASH(fs.readFileSync(process.execPath)));
  sid=powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');assert.match(sid,/^S-1-/);
  assert.ok(PWSH);assert.ok(Number(powershell('$PSVersionTable.PSVersion.Major'))>=7);
  const built=spawnSync(PWSH,['-NoProfile','-NonInteractive','-File',path.join(ROOT,'scripts/build-companion-host.ps1'),'-RepoRoot',ROOT],{encoding:'utf8',windowsHide:true,maxBuffer:1024*1024});
  fs.writeFileSync(path.join(artifacts,'compiled-host.txt'),(built.stdout||'')+(built.stderr||''));assert.equal(built.status,0);assert.match(built.stdout,/HOST_BUILD_READY/);
});
test.after(async()=>{for(const child of [...clients]){child.stdin.end();if(child.exitCode===null)child.kill();if(child.exitCode===null)await Promise.race([new Promise(resolve=>child.once('exit',resolve)),new Promise((_,reject)=>setTimeout(()=>reject(Error('owned synthetic host did not exit')),5000).unref())]);}assert.equal(clients.size,0);for(const f of fixtures)await f.cleanup();await new Promise(resolve=>setTimeout(resolve,200));if(temp){try{safeRemove();}catch{throw Error('synthetic native fixture cleanup failed');}}});
test('native host exact source allowlist matches actual companion bootstrap identity',()=>{
  const text=fs.readFileSync(path.join(ROOT,'native/CompanionHost.cs'),'utf8'),block=/string\[\] SourceFiles = \{([\s\S]*?)\};/.exec(text)[1];
  const declared=[...block.matchAll(/"([a-zA-Z0-9_./-]+)"/g)].map(m=>m[1]).sort();assert.deepEqual(declared,SOURCE);assert.ok(SOURCE.includes('extension/companion-startup.js'));
});
test('fixture temp parent closes changed identity and unavailable normalization without fallback',()=>{
  const directory=(dev=1n,ino=2n,isDirectory=true)=>({dev,ino,isDirectory:()=>isDirectory}),value=path.join(temp,'parent'),candidate=path.join(value,'.');
  const original=directory(),options={normalize:()=>value,identity:()=>original,realpath:()=>value};
  assert.ok(fixtureTempParent(candidate,options)===value);assert.ok(fixtureTempParent(value,options)===value);
  for(const invalid of [null,{},'', 'relative', '\\\\server\\share',value+'"'])assert.throws(()=>fixtureTempParent(invalid,options),/^Error: FIXTURE_TEMP_PARENT_UNVERIFIED$/);
  for(const normalize of [()=>null,()=>'',()=>({parent:value}),()=>value+'"',()=>{throw Error('PATH_CANARY_NOT_REAL');}])assert.throws(()=>fixtureTempParent(value,{...options,normalize}),error=>error.message==='FIXTURE_TEMP_PARENT_UNVERIFIED'&&!String(error).includes('CANARY'));
  for(const changed of [directory(1n,3n),directory(2n,2n),directory(-1n,2n),directory(1n,0n),directory(1n,2n,false),directory(1,2)]){let reads=0;assert.throws(()=>fixtureTempParent(value,{...options,identity:()=>++reads===1?original:changed}),/^Error: FIXTURE_TEMP_PARENT_UNVERIFIED$/);}
  assert.ok(fixtureTempParent(value,{...options,identity:()=>directory(0n,2n)})===value);assert.throws(()=>fixtureTempParent(value,{...options,normalize:()=>path.parse(value).root[0].toLowerCase()==='z'?'Y:\\other':'Z:\\other'}),/^Error: FIXTURE_TEMP_PARENT_UNVERIFIED$/);
  let reads=0;assert.throws(()=>fixtureTempParent(value,{...options,identity:()=>++reads<3?original:directory(1n,3n)}),/^Error: FIXTURE_TEMP_PARENT_UNVERIFIED$/);
  assert.throws(()=>fixtureTempParent(value,{...options,realpath:()=>path.join(temp,'other')}),/^Error: FIXTURE_TEMP_PARENT_UNVERIFIED$/);
});
test('fixture temp parent uses the same existing directory with Framework normalization and rejects linked ancestry',async()=>{
  const f=await fixture(),alias=f.host+path.sep+'.',link=path.join(f.repo,'parent-link');let linked=false;
  try{
    assert.ok(alias!==f.host);assert.ok(fixtureTempParent(alias)===f.host);assert.ok(fixtureTempParent(f.host)===f.host);assert.deepEqual(f.starts(),[]);
    const shell=path.join(process.env.WINDIR,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script=`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$p=[Console]::In.ReadToEnd()|ConvertFrom-Json;$a=[Reflection.Assembly]::LoadFile($p.binary);$m=$a.GetType('CompanionHost').GetMethod('Canonical',[Reflection.BindingFlags]'NonPublic,Static');$codes=@(foreach($value in @($p.alias,$p.canonical)){try{$null=$m.Invoke($null,@([string]$value));'pass'}catch{$e=$_.Exception;while($e.InnerException){$e=$e.InnerException};$field=$e.GetType().GetField('Code',[Reflection.BindingFlags]'Instance,Public,NonPublic');if($field-and$field.GetValue($e)-ceq'HOST_CONFIG_UNVERIFIED'){'host_config_unverified'}else{'unavailable'}}});ConvertTo-Json -Compress -InputObject $codes`;
    const result=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',script],{input:JSON.stringify({binary:path.join(f.host,'CompanionHost.exe'),alias,canonical:f.host}),encoding:'utf8',stdio:['pipe','pipe','pipe'],windowsHide:true,timeout:10000,maxBuffer:8192});
    assert.equal(result.status,0,'synthetic Framework normalization control unavailable');assert.ok(result.stderr==='','synthetic Framework normalization control returned stderr');let outcomes;try{outcomes=JSON.parse(result.stdout);}catch{throw Error('synthetic Framework normalization control unavailable');}assert.ok(Array.isArray(outcomes)&&outcomes.length===2&&outcomes.every(value=>['pass','host_config_unverified','unavailable'].includes(value)),'synthetic Framework normalization control unavailable');assert.deepEqual(outcomes,['host_config_unverified','pass']);
    fs.symlinkSync(f.host,link,'junction');linked=true;assert.equal(frameworkTempParent(link),null);assert.throws(()=>fixtureTempParent(link),/^Error: FIXTURE_TEMP_PARENT_UNVERIFIED$/);
    assert.equal(frameworkTempParent('relative'),null);assert.equal(frameworkTempParent('\\\\server\\share'),null);assert.equal(frameworkTempParent(f.host+'"'),null);assert.equal(frameworkTempParent(path.join(f.repo,'missing')),null);
  }finally{if(linked){assert.equal(fs.lstatSync(link).isSymbolicLink(),true);fs.unlinkSync(link);}await f.cleanup();}
});
test('compiled cold handoff reports creation before a replacement host verifies the same stopped child',async()=>{
  const f=await fixture({delay:1500}),preflight=readFixtureDiagnostic(f);let c=client(f.host),primary;
  try{
    const first=await c.request(),message=first.code==='HOST_CONFIG_UNVERIFIED'?JSON.stringify(fixtureDiagnostic(f.ordinal,preflight,readFixtureDiagnostic(f))):JSON.stringify(first);assert.equal(first.state,'starting',message);assert.equal(first.code,'STARTUP_BUSY');
    assert.equal(Object.hasOwn(first,'instanceId'),false);assert.equal(Object.hasOwn(first,'sourceHash'),false);
    const created=JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8'));f.expectExit=true;
    assert.equal(created.state,'created');assert.equal(created.instanceId,null);assert.ok(Number.isInteger(created.pid));
    await c.close();c=client(f.host);const second=await c.request();assert.equal(second.state,'ready_started',JSON.stringify(second));
    const actual=await f.ready(),verified=JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8'));
    assert.equal(actual.pid,created.pid);assert.equal(second.instanceId,actual.instanceId);assert.equal(verified.pid,created.pid);assert.equal(verified.instanceId,actual.instanceId);
    assert.deepEqual(Object.values(actual.provider),[false,false,false,false]);assert.equal(f.starts().length,1);
  }catch(error){
    primary=error;
    throw error;
  }finally{
    try{await c.close();await f.cleanup();}
    catch(cleanup){
      if(!primary)throw cleanup;
      throw new AggregateError([primary,cleanup],primary.message+'\nCleanup also failed: '+cleanup.message);
    }
  }
});

test('fixture diagnostic projects closed data and keeps its bounded payload in the failed assertion message',()=>{
  const facts=Object.fromEntries(fixtureDiagnosticFacts.map(key=>[key,true]));
  const rows=fixtureDiagnosticRoles.map((role,i)=>({role,checks:i===0?['pass','pass',true,0]:i<3?['pass',true,0]:i===3?['pass']:['pass',true]}));
  const raw={available:true,facts,rows,path:'C:\\PRIVATE_CANARY_NOT_REAL',sid:'SID_CANARY_NOT_REAL',exception:'EXCEPTION_CANARY_NOT_REAL'};
  const positive=fixtureDiagnostic(1,raw,raw);
  assert.deepEqual(positive.rows[0],{role:'host_directory',preflight:['pass','pass',true,0],readback:['pass','pass',true,0]});
  assert.equal(positive.facts.preflight.keysExact,true);assert.equal(positive.nativeActualContextObserved,false);assert.equal(positive.rows.length,60);
  let getters=0;Object.defineProperty(facts,'configExists',{get(){getters++;return 'GETTER_CANARY_NOT_REAL';}});
  rows[0].checks=['PATH_CANARY_NOT_REAL','SID_CANARY_NOT_REAL','true',999999];rows[6]={role:'ROLE_CANARY_NOT_REAL',checks:['pass',true]};
  const negative=fixtureDiagnostic(-1,raw,{available:'true',rows:'ERROR_CANARY_NOT_REAL',facts:{sourceHashFormat:'false'}}),message=JSON.stringify(negative);
  assert.deepEqual(negative.rows[0].preflight,['unavailable','unavailable',null,null]);assert.equal(negative.facts.preflight.configExists,null);assert.equal(negative.facts.readback.sourceHashFormat,null);assert.equal(negative.readbackAvailable,false);assert.equal(negative.fixtureOrdinal,null);assert.equal(getters,0);assert.doesNotMatch(message,/CANARY_NOT_REAL/);
  assert.throws(()=>assert.equal('blocked','starting',message),error=>error.code==='ERR_ASSERTION'&&error.message.includes('pmai-native-fixture-config/v1')&&!error.message.includes('CANARY_NOT_REAL'));
  assert.doesNotMatch(JSON.stringify(fixtureDiagnostic(1,null,{path:'UNAVAILABLE_CANARY_NOT_REAL'})),/CANARY_NOT_REAL/);
});

test('fixture diagnostic bounds the complete paired payload using the longest allowed enum',()=>{
  const raw={available:true,facts:Object.fromEntries(fixtureDiagnosticFacts.map(key=>[key,false])),rows:fixtureDiagnosticRoles.map((role,i)=>({role,checks:i===0?['host_config_unverified','host_config_unverified',false,4096]:i<3?['host_config_unverified',false,4096]:i===3?['host_config_unverified']:['host_config_unverified',false]})),canonical:{at:'2026-12-01T00:00:00.000Z',method:true,argc:1,arg:'string',nonempty:true,same:true,hostFailure:true,code:'host_config_unverified',rooted:true,unc:false,quoted:false,normalized:false,selfReparse:false,ancestorReparse:false,scanComplete:false}};
  const result=fixtureDiagnostic(1000,raw,raw),text=JSON.stringify(result);assert.ok(Buffer.byteLength(text)<=8192);assert.ok(result.rows.length<=80);
  assert.equal(result.truncated,false);assert.equal(result.rows.length,60);assert.deepEqual(result.rows[59].readback,['host_config_unverified',false]);
});

test('canonical detail separates original rejection predicates from unknown binding and incomplete walks',()=>{
  const facts={at:'2026-12-01T00:00:00.000Z',method:true,argc:1,arg:'string',nonempty:true,same:true,hostFailure:true,code:'host_config_unverified',rooted:true,unc:false,quoted:false,normalized:true,selfReparse:false,ancestorReparse:false,scanComplete:true};
  for(const [patch,wanted]of [[{arg:'null',nonempty:false,rooted:false},'input_rejected'],[{nonempty:false},'input_rejected'],[{rooted:false},'input_rejected'],[{unc:true},'input_rejected'],[{quoted:true},'input_rejected'],[{normalized:false,scanComplete:false},'normalization_mismatch'],[{selfReparse:true},'reparse_self'],[{ancestorReparse:true},'reparse_ancestor'],[{},'no_rejection_observed'],[{method:false},'unavailable'],[{argc:0},'unavailable'],[{arg:'other'},'unavailable'],[{same:false},'unavailable'],[{hostFailure:false},'unavailable'],[{code:'OTHER_CANARY'},'unavailable'],[{scanComplete:false},'unavailable'],[{scanComplete:false,ancestorReparse:true},'unavailable'],[{selfReparse:null},'unavailable'],[{ancestorReparse:null},'unavailable']])assert.equal(canonicalDetail({...facts,...patch},'host_config_unverified').reason,wanted);
  assert.equal(canonicalDetail({...facts,hostFailure:null,code:null},'pass').reason,'no_rejection_observed');assert.equal(canonicalDetail(facts,'unavailable').reason,'unavailable');assert.equal(canonicalDetail(facts,'OTHER_CANARY').reason,'unavailable');
});

test('canonical detail closes raw metadata and the paired payload survives the release failure filter',()=>{
  let getters=0;const raw={at:'DATE_CANARY',method:'true',argc:99,arg:{path:'PATH_CANARY'},nonempty:'true',same:'true',hostFailure:'true',code:'EXCEPTION_CANARY',rooted:'true',unc:'false',quoted:'false',normalized:'true',selfReparse:'false',ancestorReparse:'false',scanComplete:'true',reason:'REASON_CANARY',sid:'SID_CANARY'};Object.defineProperty(raw,'path',{get(){getters++;return 'GETTER_CANARY';}});
  const detail=canonicalDetail(raw,'host_config_unverified');assert.equal(detail.at,null);assert.equal(detail.method,null);assert.equal(detail.argc,null);assert.equal(detail.arg,'unavailable');assert.equal(detail.code,'unavailable');assert.equal(detail.reason,'unavailable');assert.equal(getters,0);assert.doesNotMatch(JSON.stringify(detail),/CANARY/);
  const payload=fixtureDiagnostic(1,{canonical:raw},{canonical:raw}),message=JSON.stringify(payload);assert.ok(Buffer.byteLength(message)<=8192);assert.equal(payload.rows.length,60);assert.equal(payload.nativeActualContextObserved,false);assert.deepEqual(payload.canonical.reason,['unavailable','unavailable']);assert.doesNotMatch(message,/CANARY/);
  let assertion;try{assert.equal('blocked','starting',message);}catch(error){assertion=error;}assert.equal(assertion.code,'ERR_ASSERTION');
  const block='not ok 1 - controlled fixture\n  ---\n  message: '+assertion.message+'\n  ...\n# Subtest: next\n';const retained=block.match(/not ok [\s\S]*?(?=\n# Subtest:|\n1\.\.|$)/g);assert.equal(retained.length,1);assert.ok(retained[0].includes('"canonical"'));assert.ok(retained[0].includes('"scanComplete"'));assert.doesNotMatch(retained[0],/CANARY/);
});

test('fixture diagnostic reads only owned synthetic guard and hash facts without starting a child',async()=>{
  const f=await fixture();
  try{
    const before=readFixtureDiagnostic(f),index=SOURCE.indexOf('extension/ticket.js'),file=path.join(f.repo,SOURCE[index]);assert.ok(index>=0);ownedTree(file);
    assert.equal(before?.available,true,JSON.stringify({diagnosticUnavailable:true,timedOut:before?.timedOut===true}));
    const normal=fixtureDiagnostic(f.ordinal,before,before);assert.deepEqual(normal.rows[0].preflight,['pass','pass',true,0]);assert.deepEqual(normal.rows[1].preflight,['pass',true,0]);assert.deepEqual(normal.rows[2].preflight,['pass',true,0]);assert.deepEqual(normal.rows[3].preflight,['pass']);assert.deepEqual(normal.rows[4].preflight,['pass',true]);
    for(const row of normal.rows.slice(5))assert.deepEqual(row.preflight,['pass',true]);for(const value of Object.values(normal.facts.preflight))assert.equal(value,true);assert.equal(normal.truncated,false);
    assert.ok(normal.canonical.at.every(value=>/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)));for(const key of ['method','nonempty','same','rooted','normalized','scanComplete'])assert.deepEqual(normal.canonical[key],[true,true]);for(const key of ['unc','quoted','selfReparse','ancestorReparse'])assert.deepEqual(normal.canonical[key],[false,false]);assert.deepEqual(normal.canonical.argc,[1,1]);assert.deepEqual(normal.canonical.arg,['string','string']);assert.deepEqual(normal.canonical.hostFailure,[null,null]);assert.deepEqual(normal.canonical.code,[null,null]);assert.deepEqual(normal.canonical.reason,['no_rejection_observed','no_rejection_observed']);
    fs.appendFileSync(file,'changed synthetic bytes\n');const after=readFixtureDiagnostic(f),result=fixtureDiagnostic(f.ordinal,before,after);
    assert.equal(result.nativeActualContextObserved,false);assert.ok(Buffer.byteLength(JSON.stringify(result))<=8192);assert.deepEqual(f.starts(),[]);
    assert.equal(after?.available,true);assert.equal(result.rows[5+index].preflight[1],true);assert.equal(result.rows[5+index].readback[1],false);assert.equal(result.facts.preflight.aggregateMatches,true);assert.equal(result.facts.readback.aggregateMatches,false);
    ownedTree(file);fs.unlinkSync(file);delete f.config.nodeSha256;f.save();const unavailable=fixtureDiagnostic(f.ordinal,before,readFixtureDiagnostic(f));assert.equal(unavailable.readbackAvailable,true);assert.equal(unavailable.rows[4].readback[1],null);assert.equal(unavailable.rows[5+index].readback[1],null);assert.equal(unavailable.facts.readback.aggregateMatches,null);
  }finally{await f.cleanup();}
});
test('production startup bridges compiled creation and readiness within one original incident',async()=>{
  const f=await fixture({holdListen:true});
  const bridge=startupBridge(f,{beforePost(count){if(count===2)fs.writeFileSync(path.join(f.repo,'ALLOW_LISTEN'),'');},afterReply(reply,launch){if(reply.state==='starting'){assertStarting(reply);assert.equal(launch.state,'created');assert.equal(launch.instanceId,null);assert.equal(f.starts().length,0);}}});
  try{
    const status=await bridge.controller.ensure();assert.equal(status.state,'ready_started',JSON.stringify({status,replies:bridge.replies.map(v=>v.reply)}));
    assert.equal(bridge.sent.length,2);assert.deepEqual(bridge.replies.map(v=>v.reply.state),['starting','ready_started']);assert.equal(bridge.ready.length,1);assert.deepEqual(bridge.transportErrors,[]);
    const record=bridge.stored[Startup.KEY],actual=await f.ready(),created=bridge.replies[0].launch,verified=bridge.replies[1].launch;
    assert.equal(record.deadlineAt-record.openedAt,30000);assert.equal(record.attempts,2);assert.ok(record.attempts<=Startup.MAX_ATTEMPTS);assert.ok(record.readyAt<record.deadlineAt);
    for(const write of bridge.writes){const value=write[Startup.KEY];assert.equal(value.incidentId,record.incidentId);assert.equal(value.openedAt,record.openedAt);assert.equal(value.deadlineAt,record.deadlineAt);}
    for(const request of bridge.sent){assert.equal(request.message.op,'ENSURE_STATUS');assert.ok(Date.parse(request.message.expiresAt)<=record.deadlineAt);assert.ok(Date.parse(request.message.expiresAt)<=request.at+20000);}
    assert.equal(created.pid,verified.pid);assert.equal(created.pid,actual.pid);assert.equal(verified.instanceId,actual.instanceId);assert.equal(bridge.replies[1].reply.instanceId,actual.instanceId);
    assert.deepEqual(Object.values(actual.provider),[false,false,false,false]);assert.equal(f.starts().length,1);
    assert.equal((await bridge.controller.ensure()).state,'ready_started');assert.equal(bridge.sent.length,2);
  }finally{await bridge.close();await f.cleanup();}
});
test('production startup compiled handoff preserves active typed source and pending rejection gates',async()=>{
  for(const kind of ['active','string-flag','source','pending']){
    const f=await fixture(kind==='active'?{active:true}:kind==='string-flag'?{badBoolean:true}:{});
    if(kind==='pending'){fs.writeFileSync(path.join(f.host,'launch-state.json'),JSON.stringify({v:1,state:'pending',launchId:crypto.randomUUID(),sourceHash:f.config.sourceHash,requestedAt:new Date().toISOString(),pid:null,createdAt:null,instanceId:null}));secure(f.host);}
    const bridge=startupBridge(f,{afterReply(reply){if(kind==='source'&&reply.state==='starting')fs.appendFileSync(path.join(f.repo,'companion/server.cjs'),'\n');}});
    try{
      const result=await bridge.controller.ensure();assert.equal(result.state,'blocked');assert.equal(result.code,{active:'NEW_COMPANION_NOT_STOPPED','string-flag':'HOST_PROTOCOL_REJECTED',source:'SOURCE_MISMATCH',pending:'LAUNCH_RECONCILIATION_REQUIRED'}[kind],JSON.stringify(result));
      assert.equal(bridge.ready.length,0);assert.equal(bridge.sent.length,kind==='pending'?1:2);assert.deepEqual(bridge.transportErrors,[]);
      if(kind!=='pending')assertStarting(bridge.replies[0].reply);
      assert.equal((await bridge.controller.ensure()).code,result.code);assert.equal(bridge.sent.length,kind==='pending'?1:2);
    }finally{await bridge.close();await f.cleanup();}
  }
});
test('production startup dispose after creation and expired incident never continue the compiled handoff',async()=>{
  const f=await fixture({holdListen:true});let bridge;
  bridge=startupBridge(f,{afterReply(reply){if(reply.state==='starting')bridge.controller.dispose();}});
  try{assert.equal((await bridge.controller.ensure()).state,'blocked');assert.equal(bridge.sent.length,1);assert.equal(bridge.ready.length,0);assertStarting(bridge.replies[0].reply);assert.equal(bridge.replies[0].launch.state,'created');assert.equal(f.starts().length,0);assert.equal((await bridge.controller.ensure()).state,'blocked');assert.equal(bridge.sent.length,1);}
  finally{await bridge.close();await f.cleanup();}
  const empty=await fixture(),openedAt=Date.now()-31000,stored={[Startup.KEY]:{v:1,incidentId:crypto.randomUUID(),attempts:1,openedAt,deadlineAt:openedAt+30000,state:'starting',code:'STARTUP_BUSY',readyAt:null}},expired=startupBridge(empty,{stored});
  try{assert.equal((await expired.controller.ensure()).code,'STARTUP_BUDGET_EXHAUSTED');assert.equal(expired.sent.length,0);assert.equal(expired.ready.length,0);assert.equal(stored[Startup.KEY].openedAt,openedAt);assert.equal(stored[Startup.KEY].deadlineAt,openedAt+30000);assert.deepEqual(empty.starts(),[]);}
  finally{await expired.close();await empty.cleanup();}
});
test('compiled native framing rejects oversized truncated invalid UTF8 and duplicate fields without launching',async()=>{
  const f=await fixture();
  const truncated=[Buffer.from([5,0]),Buffer.from([5,0,0,0,123,34])];
  for(const bad of [Buffer.from([1,16,0,0]),...truncated,frame(Buffer.from([0xff])),frame('{"v":1,"v":1,"op":"ENSURE_STATUS","requestId":"'+crypto.randomUUID()+'","expiresAt":"'+new Date(Date.now()+19000).toISOString()+'"}')]){
    const c=client(f.host);c.raw(bad);if(bad.length===4||truncated.includes(bad))c.child.stdin.end();const reply=await c.next();assert.equal(reply.state,'blocked');assert.equal(reply.code,'HOST_PROTOCOL_REJECTED');await c.close();
  }
  assert.deepEqual(f.starts(),[]);await f.cleanup();
});
test('compiled native protocol rejects origin extra fields and stale or overlong deadlines',async()=>{
  const f=await fixture();
  for(const [origin,edit,code]of [[ORIGIN,{command:'anything'},'HOST_PROTOCOL_REJECTED'],[ORIGIN,{expiresAt:new Date(Date.now()-100).toISOString()},'HOST_REQUEST_EXPIRED'],[ORIGIN,{expiresAt:new Date(Date.now()+60000).toISOString()},'HOST_REQUEST_EXPIRED'],['chrome-extension://'+'b'.repeat(32)+'/',{},'HOST_ORIGIN_REJECTED']]){
    const c=client(f.host,origin),reply=await c.request(edit);assert.equal(reply.state,'blocked');assert.equal(reply.code,code);assert.equal(JSON.stringify(reply).includes(f.repo),false);assert.equal(JSON.stringify(reply).includes(sid),false);await c.close();
  }
  assert.deepEqual(f.starts(),[]);await f.cleanup();
});
test('compiled candidate discovery skips owner queries for unrelated node commands and verifies plausible or inaccessible rows',()=>{
  const shell=path.join(process.env.WINDIR,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script=String.raw`
$ErrorActionPreference='Stop'
$type=[Reflection.Assembly]::LoadFile($env:PMAI_SYNTHETIC_HOST).GetType('CompanionHost',$true)
$method=$type.GetMethod('MatchesCandidate',[Reflection.BindingFlags]'NonPublic,Static')
$configType=$type.GetNestedType('Configuration',[Reflection.BindingFlags]::NonPublic)
$config=[Activator]::CreateInstance($configType,$true)
$fields=[Reflection.BindingFlags]'NonPublic,Instance'
$node='C:\Synthetic Node\node.exe'
$repo='C:\Synthetic Market'
$owner='synthetic-owner'
$configType.GetField('Root',$fields).SetValue($config,$repo)
$configType.GetField('Node',$fields).SetValue($config,$node)
$configType.GetField('OwnerSid',$fields).SetValue($config,$owner)
$valid='"C:\Synthetic Node\node.exe" "C:\Synthetic Market\companion\server.cjs" --repo-root "C:\Synthetic Market"'
$script:reads=0
$getOwner=[Func[string]]{
  $script:reads++
  if($script:rowOwner -eq 'throws'){throw 'synthetic lookup failure'}
  return $script:rowOwner
}
function Check-Row($exe,$cmd,$sid,$expected,$ownerReads){
  $before=$script:reads
  $script:rowOwner=$sid
  try{
    $found=$method.Invoke($null,[object[]]@($exe,$cmd,$config,$getOwner))
    $outcome=if($found){'candidate'}else{'unrelated'}
  }catch{
    $errorValue=$_.Exception
    while($errorValue.InnerException){$errorValue=$errorValue.InnerException}
    $code=$errorValue.GetType().GetField('Code',$fields)
    $outcome=if($code){$code.GetValue($errorValue)}elseif($errorValue.Message -eq 'synthetic lookup failure'){'lookup_failed'}else{'unexpected_exception'}
  }
  if($outcome -ne $expected -or ($script:reads-$before) -ne $ownerReads){throw ('synthetic candidate mismatch: '+$expected+' / '+$outcome+' / '+($script:reads-$before))}
}
for($i=0;$i -lt 128;$i++){
  Check-Row $node ('"C:\Synthetic Node\node.exe" "C:\Synthetic Tools\job'+$i+'.js"') 'throws' 'unrelated' 0
}
Check-Row 'C:\Other Runtime\node.exe' $valid 'throws' 'unrelated' 0
Check-Row $node ($valid+' --extra') 'throws' 'unrelated' 0
Check-Row $node ($valid.Replace('--repo-root','--REPO-ROOT')) 'throws' 'unrelated' 0
Check-Row $node ($valid.Replace('Market\companion','Other\companion')) 'throws' 'unrelated' 0
Check-Row $node ($valid.Replace('repo-root "C:\Synthetic Market"','repo-root "C:\Other Market"')) 'throws' 'unrelated' 0
Check-Row $node.ToUpperInvariant() ($valid.Replace('Synthetic','SYNTHETIC')) $owner 'candidate' 1
Check-Row $node $valid 'another-owner' 'unrelated' 1
Check-Row $node $valid 'throws' 'lookup_failed' 1
Check-Row $node $valid ' ' 'PORT_OWNER_UNVERIFIED' 1
Check-Row $node $null $owner 'PORT_OWNER_UNVERIFIED' 1
Check-Row $null $valid $owner 'PORT_OWNER_UNVERIFIED' 1
Check-Row $node ' ' $owner 'PORT_OWNER_UNVERIFIED' 1
Check-Row $node $null 'another-owner' 'unrelated' 1
Write-Output ('candidate-fixtures-passed owner-reads='+$script:reads)
`;
  const result=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',script],{env:{...process.env,PMAI_SYNTHETIC_HOST:BINARY},encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),'candidate-fixtures-passed owner-reads=8');
});
test('compiled discovery refuses two matching synthetic companions without starting another',async()=>{
  const f=await fixture({holdListen:true}),children=[f.start(),f.start()];
  const completed=children.map(child=>new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);}));
  const c=client(f.host);
  try{
    const reply=await c.request();assert.equal(reply.state,'blocked');assert.equal(reply.code,'MULTIPLE_COMPANIONS');
    assert.deepEqual(f.starts(),[]);assert.equal(fs.existsSync(path.join(f.host,'launch-state.json')),false);
  }finally{await c.close();await f.cleanup();await Promise.all(completed);}
});
test('compiled production adapter coalesces concurrent clients and accepts fragmented frames with stopped startup',async()=>{
  const f=await fixture(),one=client(f.host),two=client(f.host);
  try{const replies=await Promise.all([one.request({},true),two.request()]);assert.deepEqual(replies.map(r=>r.state).sort(),['ready_started','starting']);assertStarting(replies.find(r=>r.state==='starting'));assert.equal(f.starts().length,1);const current=await f.ready();assert.equal(replies.find(r=>r.state==='ready_started').instanceId,current.instanceId);assert.deepEqual(Object.values(current.provider),[false,false,false,false]);assert.equal((await one.request()).state,'ready_preserved');}
  finally{await one.close();await two.close();await f.cleanup();}
});
test('compiled production adapter preserves existing active and loading processes including host EOF',async()=>{
  for(const options of [{active:true},{delay:1200}]){
    const f=await fixture(options),process=f.start(),c=client(f.host);try{const reply=await c.request();assert.equal(reply.state,'ready_preserved');const before=await f.ready();assert.equal(before.pid,process.pid);await c.close();const after=await get(f.port);assert.equal(after.pid,before.pid);assert.equal(after.instanceId,before.instanceId);assert.equal(after.provider.running,options.active===true);assert.equal(f.starts().length,1);}finally{if(!c.child.stdin.writableEnded)await c.close();await f.cleanup();}
  }
});
test('compiled production adapter blocks a foreign listener without touching it',async()=>{
  const f=await fixture(),server=http.createServer((q,r)=>r.end('{}'));await new Promise(resolve=>server.listen(f.port,'127.0.0.1',resolve));const c=client(f.host);
  try{const reply=await c.request();assert.equal(reply.state,'blocked');assert.equal(reply.code,'PORT_OWNER_UNVERIFIED');assert.equal(server.listening,true);assert.deepEqual(f.starts(),[]);}finally{await c.close();await new Promise(resolve=>server.close(resolve));await f.cleanup();}
});
test('compiled host rejects changed source node identity ownership and maintenance without a child',async()=>{
  for(const change of ['source','node','owner','maintenance']){
    const f=await fixture();if(change==='source')fs.appendFileSync(path.join(f.repo,'companion/server.cjs'),'\n');if(change==='node'){f.config.nodeSha256='0'.repeat(64);f.save();}if(change==='owner'){f.config.ownerSid='S-1-5-21-1-2-3-4';f.save();}if(change==='maintenance')fs.writeFileSync(path.join(f.host,'maintenance.json'),'{}');const c=client(f.host);
    try{const reply=await c.request();assert.equal(reply.state,'blocked');assert.equal(reply.code,{source:'SOURCE_MISMATCH',node:'NODE_MISMATCH',owner:'WINDOWS_USER_MISMATCH',maintenance:'MAINTENANCE_HOLD'}[change]);assert.deepEqual(f.starts(),[]);}finally{await c.close();await f.cleanup();}
  }
});
test('compiled host keeps unready or incorrectly typed new children blocked and never duplicates on timeout',async()=>{
  for(const options of [{active:true},{badBoolean:true},{holdListen:true},{trickle:true}]){
    const f=await fixture(options),c=client(f.host);
    try{
      assertStarting(await c.request());
      const reply=await c.request();assert.equal(reply.state,'blocked');
      assert.ok(['NEW_COMPANION_NOT_STOPPED','HOST_PROTOCOL_REJECTED','STARTUP_TIMEOUT','HOST_REQUEST_EXPIRED','HOST_UNAVAILABLE'].includes(reply.code),reply.code);
      const launch=JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8'));
      if(launch.state==='created')f.expectExit=true;
      assert.equal(launch.state,'created');assert.ok(Number.isInteger(launch.pid)&&launch.pid>0);
      if(options.holdListen){
        // Start the short deadline only after a normal-budget request proves the child exists.
        assert.equal(f.starts().length,0);
        const pending=await c.request({expiresAt:new Date(Date.now()+1500).toISOString()});
        assert.equal(pending.state,'blocked');assert.ok(['STARTUP_TIMEOUT','HOST_REQUEST_EXPIRED'].includes(pending.code),pending.code);
        assert.equal(JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8')).pid,launch.pid);
        fs.writeFileSync(path.join(f.repo,'ALLOW_LISTEN'),'');await f.ready();
        assert.equal((await c.request()).state,'ready_started');assert.equal((await c.request()).state,'ready_preserved');
      }
      assert.equal(f.starts().length,1,JSON.stringify({options,code:reply.code}));
    }finally{await c.close();await f.cleanup();}
  }
});
test('created launch requires proven stopped state across same and replacement native hosts',async()=>{
  const f=await fixture({active:true});let c=client(f.host);
  try{
    assertStarting(await c.request());
    assert.equal((await c.request()).code,'NEW_COMPANION_NOT_STOPPED');assert.equal((await c.request()).code,'NEW_COMPANION_NOT_STOPPED');
    const pending=JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8'));assert.equal(pending.state,'created');assert.ok(Number.isInteger(pending.pid));assert.equal(Object.hasOwn(pending,'provider'),false);
    await c.close();c=client(f.host);assert.equal((await c.request()).code,'NEW_COMPANION_NOT_STOPPED');
    fs.writeFileSync(path.join(f.repo,'SET_OFF'),'');await new Promise(resolve=>setTimeout(resolve,100));assert.equal((await c.request()).state,'ready_started');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8')).state,'verified');
    fs.unlinkSync(path.join(f.repo,'SET_OFF'));fs.writeFileSync(path.join(f.repo,'SET_ACTIVE'),'');await new Promise(resolve=>setTimeout(resolve,100));const activeReply=await c.request();assert.equal(activeReply.state,'ready_preserved',JSON.stringify(activeReply));assert.equal(f.starts().length,1);
  }finally{await c.close();await f.cleanup();}
});
test('partial durable launch intent blocks restart without inventing ownership or a second child',async()=>{
  const f=await fixture(),intent={v:1,state:'pending',launchId:crypto.randomUUID(),sourceHash:f.config.sourceHash,requestedAt:new Date().toISOString(),pid:null,createdAt:null,instanceId:null};
  fs.writeFileSync(path.join(f.host,'launch-state.json'),JSON.stringify(intent));secure(f.host);const c=client(f.host);
  try{assert.equal((await c.request()).code,'LAUNCH_RECONCILIATION_REQUIRED');assert.equal((await c.request()).code,'LAUNCH_RECONCILIATION_REQUIRED');assert.deepEqual(f.starts(),[]);assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8')),intent);}finally{await c.close();await f.cleanup();}
});
test('compiled host retires only the expired dead unbound launch and preserves exact bytes before one stopped replacement',async()=>{
  const f=await fixture(),old=await deadLaunch(f),c=client(f.host);
  try{
    assertStarting(await c.request());
    assert.equal((await c.request()).state,'ready_started');assert.equal(f.starts().length,1);
    assert.deepEqual(Object.values((await f.ready()).provider),[false,false,false,false]);
    assert.deepEqual(fs.readFileSync(old.tombstone),old.raw);assert.equal(HASH(fs.readFileSync(old.tombstone)),HASH(old.raw));
    const current=JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8'));
    assert.equal(current.state,'verified');assert.notEqual(current.launchId,old.value.launchId);assert.notEqual(current.pid,old.value.pid);
    assert.equal((await c.request()).state,'ready_preserved');assert.equal(f.starts().length,1);
    const protectedArchive=powershell(`$a=Get-Acl -LiteralPath ${psQuote(old.tombstone)};$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$rules=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));[bool]($a.AreAccessRulesProtected -and $a.GetOwner([Security.Principal.SecurityIdentifier]).Value -ceq $sid -and $rules.Count -eq 3 -and @($rules|Where-Object{$_.IsInherited -or $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $_.IdentityReference.Value -notin @($sid,'S-1-5-18','S-1-5-32-544')}).Count -eq 0)`);
    assert.equal(protectedArchive,'True');
  }finally{await c.close();await f.cleanup();}
});
test('compiled host resumes after a complete archive-only crash without changing the existing tombstone',async()=>{
  const f=await fixture(),old=await deadLaunch(f);fs.writeFileSync(old.tombstone,old.raw);for(let i=0;i<31;i++)fs.writeFileSync(path.join(f.host,`launch-retired-${crypto.randomUUID()}.json`),'{}');secure(f.host);const before=fs.statSync(old.tombstone),c=client(f.host);
  try{assertStarting(await c.request());assert.equal((await c.request()).state,'ready_started');assert.equal(f.starts().length,1);assert.deepEqual(fs.readFileSync(old.tombstone),old.raw);assert.equal(fs.statSync(old.tombstone).mtimeMs,before.mtimeMs);assert.equal(fs.readdirSync(f.host).filter(n=>n.startsWith('launch-retired-')).length,32);}
  finally{await c.close();await f.cleanup();}
});
test('compiled host keeps mismatched or full retirement history blocked without replacing the launch record',async()=>{
  for(const mode of ['mismatch','partial','full']){
    const f=await fixture(),old=await deadLaunch(f);
    if(mode==='mismatch')fs.writeFileSync(old.tombstone,JSON.stringify({...old.value,pid:old.value.pid+1}));
    if(mode==='partial')fs.writeFileSync(old.tombstone,old.raw.subarray(0,12));
    if(mode==='full')for(let i=0;i<32;i++)fs.writeFileSync(path.join(f.host,`launch-retired-${crypto.randomUUID()}.json`),'{}');
    secure(f.host);const files=fs.readdirSync(f.host).filter(n=>n.startsWith('launch-retired-')).sort(),c=client(f.host);
    try{assert.equal((await c.request()).code,'LAUNCH_RECONCILIATION_REQUIRED');assert.deepEqual(f.starts(),[]);assert.deepEqual(fs.readFileSync(path.join(f.host,'launch-state.json')),old.raw);assert.deepEqual(fs.readdirSync(f.host).filter(n=>n.startsWith('launch-retired-')).sort(),files);}
    finally{await c.close();await f.cleanup();}
  }
});
test('compiled host refuses recent, future-created, reversed, instance-bound, pending and present original PID identities',async()=>{
  for(const edit of [{requestedAt:new Date(Date.now()-1000).toISOString(),createdAt:new Date(Date.now()-500).toISOString().replace('Z','000Z')},
    {createdAt:new Date(Date.now()+3600000).toISOString().replace('Z','000Z')},{createdAt:new Date(Date.now()-120000).toISOString().replace('Z','000Z')},
    {instanceId:crypto.randomUUID()},{state:'pending',pid:null,createdAt:null},{pid:process.pid},{pid:'UNKNOWN'}]){
    const f=await fixture(),old=await deadLaunch(f,edit),c=client(f.host);
    try{assert.equal((await c.request()).code,'LAUNCH_RECONCILIATION_REQUIRED');assert.deepEqual(f.starts(),[]);assert.deepEqual(fs.readFileSync(path.join(f.host,'launch-state.json')),old.raw);assert.equal(fs.existsSync(old.tombstone),false);}
    finally{await c.close();await f.cleanup();}
  }
});
test('compiled host recovery age excludes the exact 20000 millisecond boundary',()=>{
  const result=powershell(`$assembly=[Reflection.Assembly]::LoadFile(${psQuote(BINARY)});$method=$assembly.GetType('CompanionHost').GetMethod('ExpiredUnboundLaunch',[Reflection.BindingFlags]'NonPublic,Static');$launch=[Collections.Generic.Dictionary[string,object]]::new();$launch.Add('state','created');$launch.Add('instanceId',$null);$launch.Add('requestedAt','2026-11-27T09:00:00.000Z');$launch.Add('createdAt','2026-11-27T09:00:00.001000Z');$at=[DateTime]::Parse('2026-11-27T09:00:00.000Z').ToUniversalTime();$values=@(19999,20000,20001|ForEach-Object{$method.Invoke($null,@($launch,$at.AddMilliseconds($_)))});ConvertTo-Json -Compress -InputObject $values`);
  assert.deepEqual(JSON.parse(result),[false,false,true]);
});
test('compiled host dead launch cannot retire through a foreign listener',async()=>{
  const f=await fixture(),old=await deadLaunch(f),server=http.createServer((q,r)=>r.end('{}'));await new Promise(resolve=>server.listen(f.port,'127.0.0.1',resolve));const c=client(f.host);
  try{const reply=await c.request();assert.equal(reply.state,'blocked');assert.ok(['LAUNCH_RECONCILIATION_REQUIRED','PORT_OWNER_UNVERIFIED'].includes(reply.code));assert.equal(server.listening,true);assert.deepEqual(f.starts(),[]);assert.deepEqual(fs.readFileSync(path.join(f.host,'launch-state.json')),old.raw);assert.equal(fs.existsSync(old.tombstone),false);}
  finally{await c.close();await new Promise(resolve=>server.close(resolve));await f.cleanup();}
});
test('compiled recovered launch still requires all four stopped flags and never duplicates the replacement',async()=>{
  const f=await fixture({active:true}),old=await deadLaunch(f),c=client(f.host);
  try{assertStarting(await c.request());assert.equal((await c.request()).code,'NEW_COMPANION_NOT_STOPPED');assert.equal((await c.request()).code,'NEW_COMPANION_NOT_STOPPED');assert.equal(f.starts().length,1);assert.deepEqual(fs.readFileSync(old.tombstone),old.raw);const current=JSON.parse(fs.readFileSync(path.join(f.host,'launch-state.json'),'utf8'));assert.equal(current.state,'created');assert.equal(typeof current.instanceId,'string');assert.equal(fs.readdirSync(f.host).filter(n=>n.startsWith('launch-retired-')).length,1);}
  finally{await c.close();await f.cleanup();}
});
test('installer NoApply precedes every mutation and grants only the fixed Edge per-user host',()=>{
  const script=fs.readFileSync(path.join(ROOT,'scripts/install-companion-host.ps1'),'utf8').replace(/\r\n/g,'\n'),guard=script.indexOf('if (-not $Apply)'),firstWrite=script.indexOf('[IO.Directory]::CreateDirectory'),registrationCheck=script.search(/^Confirm-HostRegistration$/m);assert.ok(guard>0&&firstWrite>guard);assert.match(script.slice(guard,firstWrite),/return/);assert.match(script,/RegistryHive\]::CurrentUser/);assert.match(script,/RegistryView\]::Registry32, \[Microsoft\.Win32\.RegistryView\]::Registry64/);assert.match(script,/\$registryBase\.CreateSubKey\(\$registryPath\)/);assert.ok(registrationCheck>0&&registrationCheck<guard);assert.doesNotMatch(script,/LocalMachine|HKEY_LOCAL_MACHINE|Start-Process|Invoke-Expression|RunAs|schtasks|Register-ScheduledTask/);assert.match(script,/SetAccessRuleProtection\(\$true, \$false\)/);assert.match(script,/allowed_origins = @\("chrome-extension:\/\/\$ExtensionId\/"\)/);assert.match(script,/port = 8765/);
  for(const helper of [script,secure.toString()]){assert.doesNotMatch(helper,/\bSet-Acl\b|SetAuditRule|SetGroup|SetSecurityDescriptor|AccessControlSections\]::(?:All|Audit|Group)/);assert.match(helper,/\[IO\.FileSystemAclExtensions\]::SetAccessControl/);assert.match(helper,/AccessControlSections\]::Owner -bor \[Security\.AccessControl\.AccessControlSections\]::Access/);assert.match(helper,/\[IO\.FileSystemAclExtensions\]::GetAccessControl\(\$item,\s*\$sections\)/);assert.match(helper,/GetOwner/);assert.match(helper,/AreAccessRulesProtected/);}
});
