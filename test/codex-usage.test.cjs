'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {readCodexUsage,codexEnvironment}=require('../companion/codex-usage.cjs');
function fake(auth='chatgpt'){
  const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{child.killed=true;};const requests=[];
  child.stdin.on('data',d=>{for(const line of d.toString().trim().split('\n')){const m=JSON.parse(line);requests.push(m);if(!m.id)continue;
    const result=m.id===1?{}:m.id===2?{account:{type:auth,email:'PRIVATE_CANARY'}}:
      {accountId:'test-account',ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',primary:{usedPercent:30,windowDurationMins:10080,resetsAt:2000000000},credits:{balance:'PRIVATE_CANARY'}},rateLimitsByLimitId:{codex:{limitId:'codex',primary:{usedPercent:30,windowDurationMins:10080,resetsAt:2000000000},spendControlReached:false}}};
    queueMicrotask(()=>child.stdout.write(JSON.stringify({id:m.id,result})+'\n'));}});
  return {child,requests};
}
test('usage protocol uses only supported read methods and discards account email and credits',async()=>{
  const f=fake();let args,options;
  const usage=await readCodexUsage({command:'C:/tools/codex.exe',spawn:(c,a,o)=>{args=a;options=o;return f.child;}});
  assert.deepEqual(f.requests.filter(r=>r.id).map(r=>r.method),['initialize','account/read','account/rateLimits/read']);
  assert.equal(f.requests.find(r=>r.id===2).params.refreshToken,false);assert.equal(f.requests.find(r=>r.id===3).params.supportsLunaReserve,false);
  assert.equal(usage.authType,'chatgpt');assert.equal(usage.rateLimits.primary.usedPercent,30);
  assert.doesNotMatch(JSON.stringify(usage),/PRIVATE_CANARY|email|credits/);assert.ok(f.child.killed);assert.equal(options.shell,false);assert.equal(options.windowsHide,true);
  assert.ok(args.includes('forced_login_method="chatgpt"'));
});
test('API-key auth cannot fall back to a repair usage read',async()=>{
  const f=fake('apiKey');await assert.rejects(readCodexUsage({command:'C:/tools/codex.exe',spawn:()=>f.child}),/included_auth_unavailable/);
  assert.equal(f.requests.some(r=>r.id===3),false);assert.ok(f.child.killed);
});
test('Codex child environment excludes API credentials and custom provider routing',()=>{
  const env=codexEnvironment({PATH:'tools',SystemRoot:'system',OPENAI_API_KEY:'private',OPENAI_BASE_URL:'private',OTHER_SECRET:'private',CODEX_HOME:'private'});
  assert.deepEqual(env,{PATH:'tools',SystemRoot:'system'});
});
