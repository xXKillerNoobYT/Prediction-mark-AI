'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const browserCache=path.join(root,'.test-browsers');
if (fs.existsSync(browserCache) && !process.env.PLAYWRIGHT_BROWSERS_PATH) process.env.PLAYWRIGHT_BROWSERS_PATH=browserCache;
function run(args) {
  const result = spawnSync(process.execPath, args, {cwd:root, encoding:'utf8', maxBuffer:8*1024*1024});
  if(args.includes('--test')){
    fs.mkdirSync(path.join(root,'.test-artifacts'),{recursive:true});
    fs.writeFileSync(path.join(root,'.test-artifacts','last-check.tap'),result.stdout||'');
  }
  if (result.error || result.status !== 0) {
    const failures=(result.stdout||'').match(/not ok [\s\S]*?(?=\n# Subtest:|\n1\.\.|$)/g);
    process.stdout.write(failures?failures.join('\n')+'\n':result.stdout||'');
    process.stderr.write(result.stderr || result.error?.message || 'Check failed');
    process.exit(result.status || 1);
  }
  return result.stdout;
}
run(['scripts/build-public-quote-main.cjs', '--check']);
for (const directory of ['extension', 'companion', 'scripts']) {
  for (const file of fs.readdirSync(path.join(root, directory))) {
    if (/\.(c?js)$/.test(file)) run(['--check', path.join(directory, file)]);
  }
}
const tests = fs.readdirSync(path.join(root,'test')).filter(file=>file.endsWith('.test.cjs')).map(file=>path.join('test',file));
const output = run(['--test', '--test-reporter=tap', ...tests]);
const summary = output.split('\n').filter(line=>/^# (tests|pass|fail|skipped|duration_ms) /.test(line));
process.stdout.write(summary.join('\n')+'\n');
if (!/^# skipped 0$/m.test(output)) {
  process.stderr.write('All release tests must run. Install the pinned Playwright browser before checking.\n');
  process.exit(1);
}
