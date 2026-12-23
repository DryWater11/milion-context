// Run: node --test pi-run.test.mjs. A fake Pi entry prints the environment it was started with.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./pi-run.mjs', import.meta.url));
const outRoot = mkdtempSync(join(tmpdir(), 'pi-run-test-out-'));
const dir = mkdtempSync(join(tmpdir(), 'pi-run-test-'));
after(() => [dir, outRoot].forEach(d => rmSync(d, { recursive: true, force: true })));
spawnSync('git', ['init', '-q', dir]);
const entry = join(dir, 'fake-pi.mjs');
writeFileSync(entry, `
const seen = Object.entries(process.env).filter(([k]) => /^(https?|no)_proxy$/i.test(k));
console.log(JSON.stringify(Object.fromEntries(seen)));`);

let runs = 0;
function run(args, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?_proxy|no_proxy|pi_proxy)$/i.test(k)));
  return spawnSync(process.execPath, [script, '--mode', 'implement', '--task', 'x', '--repo', dir, '--pi-entry', entry,
    '--out-dir', join(outRoot, `out-${runs++}`), ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
}
const seen = (...a) => {
  const r = run(...a);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const LOCAL = 'localhost,127.0.0.1,::1';

test('no proxy option leaves the environment alone', () => {
  assert.deepEqual(seen([]), {});
  assert.deepEqual(seen([], { HTTPS_PROXY: 'http://own:1' }), { HTTPS_PROXY: 'http://own:1' });
});

test('--proxy sets the proxy and bypasses localhost', () => {
  assert.deepEqual(seen(['--proxy', 'http://p:1']),
    { HTTP_PROXY: 'http://p:1', HTTPS_PROXY: 'http://p:1', NO_PROXY: LOCAL });
});

test('PI_PROXY works, and --proxy wins over it', () => {
  assert.equal(seen([], { PI_PROXY: 'http://e:1' }).HTTPS_PROXY, 'http://e:1');
  assert.equal(seen(['--proxy', 'http://p:1'], { PI_PROXY: 'http://e:1' }).HTTPS_PROXY, 'http://p:1');
});

test('the chosen proxy replaces existing variables in either case and keeps NO_PROXY entries', () => {
  assert.deepEqual(seen(['--proxy', 'http://p:1'], { http_proxy: 'http://old:1', HTTPS_PROXY: 'http://old:2', no_proxy: 'corp.example' }),
    { HTTP_PROXY: 'http://p:1', HTTPS_PROXY: 'http://p:1', NO_PROXY: `corp.example,${LOCAL}` });
});

test('a proxy that is not an http(s) URL is refused without echoing it', () => {
  for (const bad of ['user:secret@host:1', 'socks5://secret:1']) {
    const r = run(['--proxy', bad]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--proxy/);
    assert.doesNotMatch(r.stderr, /secret/);
  }
});

// A repo with three commits; the fake Pi reports its working directory's file.txt.
function reviewRepo() {
  const repo = mkdtempSync(join(dir, 'repo-'));
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo }); assert.equal(r.status, 0, String(r.stderr)); };
  g('init', '-q');
  for (const text of ['one', 'two', 'three']) { writeFileSync(join(repo, 'file.txt'), text); g('add', '.'); g('commit', '-qm', text); }
  const reader = join(dir, 'reader.mjs');
  writeFileSync(reader, `import { readFileSync } from 'node:fs';\nconsole.log(readFileSync('file.txt', 'utf8'));`);
  const review = (...a) => run(['--mode', 'review', '--repo', repo, '--pi-entry', reader, ...a]);
  return { repo, review };
}

test('a committed review reads the reviewed commit, not the checkout', () => {
  const { repo, review } = reviewRepo();
  const old = review('--range', 'HEAD~2..HEAD~1');
  assert.equal(old.status, 0, old.stderr);
  assert.equal(old.stdout.trim(), 'two');
  assert.equal(existsSync(join(outRoot, `out-${runs - 1}`, 'tree')), false);
  assert.equal(review('--range', 'HEAD~1').stdout.trim(), 'three');
  assert.match(review('--range', 'HEAD~2..HEAD~1', '--session-id', 's').stderr, /differs from the reviewed commit/);
  writeFileSync(join(repo, 'file.txt'), 'dirty');
  assert.equal(review('--range', 'HEAD~1').stdout.trim(), 'three');
  assert.equal(review().stdout.trim(), 'dirty');
  assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8'), 'dirty');
});

test('an out dir git would list as untracked is refused', () => {
  const { repo, review } = reviewRepo();
  writeFileSync(join(repo, 'file.txt'), 'dirty');
  assert.match(review('--out-dir', join(repo, 'art')).stderr, /inside the checkout/);
  assert.equal(existsSync(join(repo, 'art')), false);
  writeFileSync(join(repo, '.gitignore'), 'art/\n');
  assert.equal(review('--out-dir', join(repo, 'art')).status, 0);
});
