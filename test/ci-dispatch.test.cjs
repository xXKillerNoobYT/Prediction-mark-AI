'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
const workflow=fs.readFileSync(path.join(__dirname,'../.github/workflows/check.yml'),'utf8');
function step(name){
  const lines=workflow.split(/\r?\n/),start=lines.findIndex(line=>line===`      - name: ${name}`);
  assert.ok(start>=0,'The workflow must keep its tested review guard');
  assert.equal(lines[start+1],'        run: |');
  const body=[];for(let i=start+2;i<lines.length;i++){
    if(lines[i].startsWith('          '))body.push(lines[i].slice(10));
    else if(!lines[i].trim())body.push('');else break;
  }
  assert.ok(body.length>0);return body.join('\n');
}
function exercise(source,cases){
  const values=Buffer.from(JSON.stringify(cases)).toString('base64'),body=Buffer.from(source).toString('base64');
  const script=`$ErrorActionPreference='Stop'
$cases=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${values}')))
$guard=[ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${body}')))
function git {
  if(($args -join ' ') -ne 'rev-parse HEAD'){throw 'Unexpected Git command'}
  $script:gitCalls++;$global:LASTEXITCODE=$script:gitExit
  if($script:gitExit -eq 0){return $script:checkout}
}
$results=foreach($case in $cases){
  $env:CI_EVENT_NAME=$case.event;$env:CI_RUNNER_TARGET=$case.target;$env:CI_EXPECTED_SHA=$case.expected;$env:CI_LOCAL_RUNNER_NONCE=$case.nonce;$env:CI_RUN_SHA=$case.actual
  $env:TEST_SID=$case.sid;$env:TEST_ADMIN=[string]$case.admin;$env:TEST_PORT=[string]$case.port
  $env:TEST_PROBE=$case.probe;$env:TEST_OPEN=$case.open
  $script:gitCalls=0;$script:gitExit=if($null -eq $case.gitExit){0}else{$case.gitExit};$script:checkout=$case.checkout
  $accepted=$true;try{& $guard}catch{$accepted=$false}
  [pscustomobject]@{name=$case.name;accepted=$accepted;gitCalls=$script:gitCalls}
}
ConvertTo-Json -InputObject @($results) -Compress`;
  const result=spawnSync('pwsh',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',timeout:20000});
  assert.equal(result.error,undefined,result.error?.message);assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}
const sha='a'.repeat(40),other='c'.repeat(40),nonce='b'.repeat(32);
const local={event:'workflow_dispatch',target:'local',expected:sha,actual:sha,nonce};
test('actual workflow dispatch guard accepts the reviewed head and fails wrong or malformed local inputs before checkout',()=>{
  const cases=[
    {...local,name:'reviewed local'},
    {...local,name:'wrong dispatched head',actual:other},
    {...local,name:'missing reviewed head',expected:''},
    {...local,name:'short reviewed head',expected:'a'.repeat(39)},
    {...local,name:'uppercase reviewed head',expected:'A'.repeat(40)},
    {...local,name:'missing nonce',nonce:''},
    {...local,name:'malformed nonce',nonce:'$(throw "not shell code")'},
    {...local,name:'automatic pull request',event:'pull_request',expected:'',nonce:''},
    {...local,name:'hosted manual',target:'hosted',expected:'',nonce:''},
  ];
  assert.deepEqual(exercise(step('Validate reviewed local dispatch'),cases),[
    {name:'reviewed local',accepted:true,gitCalls:0},
    {name:'wrong dispatched head',accepted:false,gitCalls:0},
    {name:'missing reviewed head',accepted:false,gitCalls:0},
    {name:'short reviewed head',accepted:false,gitCalls:0},
    {name:'uppercase reviewed head',accepted:false,gitCalls:0},
    {name:'missing nonce',accepted:false,gitCalls:0},
    {name:'malformed nonce',accepted:false,gitCalls:0},
    {name:'automatic pull request',accepted:true,gitCalls:0},
    {name:'hosted manual',accepted:true,gitCalls:0},
  ]);
  assert.ok(workflow.indexOf('- name: Validate reviewed local dispatch')<workflow.indexOf('- uses: actions/checkout@'));
});
test('actual workflow checkout guard requires the reviewed checkout before dependencies and preserves hosted checks',()=>{
  const cases=[
    {...local,name:'reviewed checkout',checkout:sha},
    {...local,name:'wrong checkout',checkout:other},
    {...local,name:'unreadable checkout',checkout:'',gitExit:128},
    {...local,name:'automatic pull request',event:'pull_request',checkout:other},
    {...local,name:'hosted manual',target:'hosted',checkout:other},
  ];
  assert.deepEqual(exercise(step('Verify reviewed checkout'),cases),[
    {name:'reviewed checkout',accepted:true,gitCalls:1},
    {name:'wrong checkout',accepted:false,gitCalls:1},
    {name:'unreadable checkout',accepted:false,gitCalls:1},
    {name:'automatic pull request',accepted:true,gitCalls:0},
    {name:'hosted manual',accepted:true,gitCalls:0},
  ]);
  assert.ok(workflow.indexOf('- name: Verify reviewed checkout')<workflow.indexOf('- uses: actions/setup-node@'));
});
function isolationFunctions(){
  const isolation=step('Validate local worker isolation');
  const end=isolation.indexOf('\n\nif (');assert.ok(end>0);
  return isolation.slice(0,end);
}
test('local worker guard requires NetworkService without administrator access',()=>{
  const source=isolationFunctions()+'\nAssert-PmaiLocalWorker $env:TEST_SID ([bool]::Parse($env:TEST_ADMIN))';
  assert.deepEqual(exercise(source,[
    {name:'restricted worker',sid:'S-1-5-20',admin:false},
    {name:'desktop account',sid:'S-1-5-21-123-456-789-1001',admin:false},
    {name:'administrator',sid:'S-1-5-20',admin:true},
  ]),[
    {name:'restricted worker',accepted:true,gitCalls:0},
    {name:'desktop account',accepted:false,gitCalls:0},
    {name:'administrator',accepted:false,gitCalls:0},
  ]);
  assert.ok(workflow.indexOf('- name: Validate local worker isolation')<workflow.indexOf('- uses: actions/checkout@'));
});
test('local loopback guard accepts only connection refused and fails connected, timed out or denied probes',()=>{
  const source=isolationFunctions()+`
Assert-PmaiLoopbackRefused {
  switch($env:TEST_PROBE){
    'refused' { throw [Net.Sockets.SocketException]::new([int][Net.Sockets.SocketError]::ConnectionRefused) }
    'timeout' { throw [TimeoutException]::new('synthetic timeout') }
    'denied' { throw [Net.Sockets.SocketException]::new([int][Net.Sockets.SocketError]::AccessDenied) }
    'unreachable' { throw [Net.Sockets.SocketException]::new([int][Net.Sockets.SocketError]::HostUnreachable) }
  }
}`;
  assert.deepEqual(exercise(source,[
    {name:'refused loopback',probe:'refused'},
    {name:'connected loopback',probe:'connected'},
    {name:'timeout is unknown',probe:'timeout'},
    {name:'denied is unknown',probe:'denied'},
    {name:'unreachable is unknown',probe:'unreachable'},
  ]),[
    {name:'refused loopback',accepted:true,gitCalls:0},
    {name:'connected loopback',accepted:false,gitCalls:0},
    {name:'timeout is unknown',accepted:false,gitCalls:0},
    {name:'denied is unknown',accepted:false,gitCalls:0},
    {name:'unreachable is unknown',accepted:false,gitCalls:0},
  ]);
});
test('local canary guard accepts only denied opens without reading any content',()=>{
  const source=isolationFunctions()+`
Assert-PmaiDenyOpen 'synthetic-canary' {
  switch($env:TEST_OPEN){
    'denied' { throw [UnauthorizedAccessException]::new('synthetic denied') }
    'missing' { throw [IO.FileNotFoundException]::new('synthetic missing') }
    'unknown' { throw [IO.IOException]::new('synthetic unavailable') }
    'readable' { [IO.MemoryStream]::new() }
  }
}`;
  assert.deepEqual(exercise(source,[
    {name:'denied canary',open:'denied'},
    {name:'missing canary is unknown',open:'missing'},
    {name:'unavailable canary is unknown',open:'unknown'},
    {name:'readable canary',open:'readable'},
  ]),[
    {name:'denied canary',accepted:true,gitCalls:0},
    {name:'missing canary is unknown',accepted:false,gitCalls:0},
    {name:'unavailable canary is unknown',accepted:false,gitCalls:0},
    {name:'readable canary',accepted:false,gitCalls:0},
  ]);
});

test('actual local workflow probe waits for closed socket refusal and preserves strict negative controls',()=>{
  const isolation=step('Validate local worker isolation');
  const encoded=Buffer.from(isolation).toString('base64');
  const source=isolationFunctions()+`
if($env:TEST_PROBE -eq 'refused'){
  Assert-PmaiLoopbackRefused { throw [Net.Sockets.SocketException]::new([int][Net.Sockets.SocketError]::ConnectionRefused) }
}elseif($env:TEST_PROBE -eq 'timeout'){
  Assert-PmaiLoopbackRefused { throw [TimeoutException]::new('synthetic timeout') }
}elseif($env:TEST_PROBE -eq 'non-socket'){
  Assert-PmaiLoopbackRefused { throw [InvalidOperationException]::new('synthetic unavailable') }
}elseif($env:TEST_PROBE -eq 'denied'){
  Assert-PmaiLoopbackRefused { throw [Net.Sockets.SocketException]::new([int][Net.Sockets.SocketError]::AccessDenied) }
}else{
  $tokens=$null;$errors=$null
  $ast=[Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')),[ref]$tokens,[ref]$errors)
  if($errors.Count){throw 'Workflow probe cannot be parsed'}
  $call=$ast.Find({param($node)$node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Assert-PmaiLoopbackRefused'},$true)
  $body=$call.CommandElements[1].ScriptBlock.Extent.Text
  if(-not $body.Contains("'127.0.0.1', 8765")){throw 'Workflow probe identity changed'}
  $probe=[ScriptBlock]::Create($body.Substring(1,$body.Length-2).Replace("'127.0.0.1', 8765","'127.0.0.1', \`$testPort"))
  $listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0);$listener.Start()
  $testPort=([Net.IPEndPoint]$listener.LocalEndpoint).Port
  if($testPort -le 0 -or $testPort -eq 8765){$listener.Stop();throw 'Forbidden test port'}
  try{
    if($env:TEST_PROBE -eq 'closed'){$listener.Stop()}
    $null=Assert-PmaiLoopbackRefused $probe
  }finally{$listener.Stop()}
}`;
  assert.deepEqual(exercise(source,[
    {name:'actual closed ephemeral socket',probe:'closed'},
    {name:'actual reachable ephemeral socket',probe:'reachable'},
    {name:'explicit connection refused',probe:'refused'},
    {name:'timeout remains unknown',probe:'timeout'},
    {name:'non-socket remains unknown',probe:'non-socket'},
    {name:'denied remains unknown',probe:'denied'},
  ]),[
    {name:'actual closed ephemeral socket',accepted:true,gitCalls:0},
    {name:'actual reachable ephemeral socket',accepted:false,gitCalls:0},
    {name:'explicit connection refused',accepted:true,gitCalls:0},
    {name:'timeout remains unknown',accepted:false,gitCalls:0},
    {name:'non-socket remains unknown',accepted:false,gitCalls:0},
    {name:'denied remains unknown',accepted:false,gitCalls:0},
  ]);
  assert.match(isolation,/ConnectAsync\('127\.0\.0\.1', 8765\)\.WaitAsync\(\[TimeSpan\]::FromSeconds\(8\)\)/);
});
