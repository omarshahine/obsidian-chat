const {test, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const fixtureRoots = [];
afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    fs.rmSync(root, {recursive: true, force: true});
    assert.equal(fs.existsSync(root), false);
  }
});
function fixture({remote = 'commit', dry = true} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-release-test-'));
  fixtureRoots.push(root);
  fs.mkdirSync(path.join(root, 'scripts')); fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync('scripts/release.sh', path.join(root, 'scripts/release.sh'));
  for (const file of ['manifest.json', 'package.json', 'package-lock.json', 'versions.json']) fs.copyFileSync(file, path.join(root, file));
  const log = path.join(root, 'calls');
  const stub = `#!/usr/bin/env python3
import os,sys,json
from pathlib import Path
name=Path(sys.argv[0]).name
args=sys.argv[1:]
with open(os.environ['CALL_LOG'],'a') as f: f.write(json.dumps([name,args,os.getcwd()])+'\\n')
if name=='git':
 if args[:2]==['branch','--show-current']: print('main')
 elif args[:1]==['ls-remote'] and 'refs/heads/main' in args:
  value=os.environ['REMOTE_RESULT']
  if value=='failure': sys.exit(1)
  if value!='empty': print(value+'\trefs/heads/main')
 elif args[:1]==['ls-remote']: sys.exit(2)
 elif args[:1]==['rev-parse']:
  if '--verify' in args: sys.exit(1)
  print('commit')
 elif args[:1]==['archive']:
  import subprocess
  subprocess.run(['tar','-cf','-', 'package.json'],check=True)
elif name=='gh':
 if args[:2]==['run','list']: print('completed success')
 elif args[:2]==['release','view']: print('main.js,manifest.json,styles.css')
elif name=='npm':
 if args==['run','build']:
  for file in ['main.js','manifest.json','styles.css']: Path(file).write_text('synthetic')
`;
  for (const name of ['git','gh','npm','trash']) {fs.writeFileSync(path.join(root, 'bin', name), stub); fs.chmodSync(path.join(root, 'bin', name), 0o755);}
  const {version} = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const result = spawnSync('bash', [path.join(root, 'scripts/release.sh'), 'tag', version, ...(dry ? ['--dry-run'] : [])], {encoding: 'utf8', env: {...process.env, TMPDIR: root, PATH: path.join(root, 'bin') + ':' + process.env.PATH, CALL_LOG: log, REMOTE_RESULT: remote}});
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  return {root, result, calls};
}
test('release dry run queries remote without changing refs or fetching tags', () => {
  const f = fixture(); assert.equal(f.result.status, 0, f.result.stderr);
  assert.equal(f.calls.some(([name,args]) => name==='git' && args.includes('fetch')), false);
  assert.ok(f.calls.some(([name,args]) => name==='git' && args[0]==='ls-remote' && args.includes('refs/heads/main')));
});
for (const remote of ['failure','empty','different']) test('release rejects remote main query ' + remote, () => {
  const f = fixture({remote}); assert.notEqual(f.result.status, 0);
});
test('release builds isolated verified source and uploads those assets', () => {
  const f = fixture({dry: false}); assert.equal(f.result.status, 0, f.result.stderr);
  const archive = f.calls.find(([name,args]) => name==='git' && args[0]==='archive');
  assert.ok(archive); assert.ok(archive[1].includes('commit'));
  const build = f.calls.find(([name,args]) => name==='npm' && args[0]==='run');
  assert.notEqual(build[2], f.root);
  assert.equal(fs.realpathSync(path.dirname(build[2])), fs.realpathSync(f.root));
  const release = f.calls.find(([name,args]) => name==='gh' && args[0]==='release' && args[1]==='create');
  for (const file of ['main.js','manifest.json','styles.css']) assert.ok(release[1].some(arg => arg.endsWith('/' + file) && fs.realpathSync(path.dirname(arg)) === fs.realpathSync(build[2])));
});
