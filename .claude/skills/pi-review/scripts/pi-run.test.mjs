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

// A fake Pi that keeps session files as Pi does: a new file only with the first reply, an existing one from the prompt on.
// It hangs in its first HANGS runs, and logs each run's arguments.
const sessionPi = join(dir, 'session-pi.mjs');
writeFileSync(sessionPi, `
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const opt = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const log = process.env.FAKE_LOG;
const n = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\\n').length : 0;
appendFileSync(log, JSON.stringify({ pid: process.pid, args }) + '\\n');
const sessions = opt('--session-dir') ?? join(process.env.PI_CODING_AGENT_DIR, 'sessions', 'project');
mkdirSync(sessions, { recursive: true });
const find = id => id && readdirSync(sessions).find(f => f.endsWith('_' + id + '.jsonl'));
const line = role => JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message: { role } }) + '\\n';
const file = join(sessions, find(opt('--session-id')) ?? 't_' + opt('--session-id') + '.jsonl');
if (opt('--fork')) writeFileSync(file, readFileSync(join(sessions, find(opt('--fork')))));
const isNew = !existsSync(file);
if (!isNew) appendFileSync(file, line('user'));
if (n < Number(process.env.HANGS)) setInterval(() => {}, 1000);
else {
  appendFileSync(file, (isNew ? line('user') : '') + line('assistant'));
  setTimeout(() => console.log('report'), Number(process.env.WORK_MS ?? 0));
}`);

function watched(hangs, args, { agentDir = mkdtempSync(join(dir, 'agent-')), workMs = 0 } = {}) {
  const log = join(agentDir, `log-${runs}`);
  const out = join(outRoot, `out-${runs}`);
  const r = run(['--pi-entry', sessionPi, '--start-timeout', '0.03', ...args],
    { FAKE_LOG: log, HANGS: String(hangs), WORK_MS: String(workMs), PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: '' });
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const opt = (i, name) => calls[i].args.includes(name) ? calls[i].args[calls[i].args.indexOf(name) + 1] : undefined;
  return { r, calls, opt, agentDir, out };
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a run without a reply is stopped and started again under a new session ID', () => {
  const { r, calls, opt } = watched(1, ['--session-id', 's1']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'report');
  assert.deepEqual([opt(0, '--session-id'), opt(1, '--session-id'), opt(1, '--fork')], ['s1', 's1-r2', undefined]);
  assert.match(r.stderr, /continue with --session-id s1-r2/);
  assert.equal(alive(calls[0].pid), false);
});

test('a retried follow-up forks the session, and its own prompt is not taken for a reply', () => {
  const { agentDir } = watched(0, ['--session-id', 's1']);
  const { r, calls, opt } = watched(1, ['--session-id', 's1', '--follow-up'], { agentDir });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 2);
  assert.deepEqual([opt(1, '--fork'), opt(1, '--session-id')], ['s1', 's1-r2']);
  // A taken ID is not reused.
  assert.equal(watched(1, ['--session-id', 's1', '--follow-up'], { agentDir }).opt(1, '--session-id'), 's1-r3');
});

test('a run without --session-id is watched too, and leaves no session behind', () => {
  const { r, calls, opt, out } = watched(1, []);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls.length, 2);
  assert.notEqual(opt(0, '--session-id'), opt(1, '--session-id'));
  assert.doesNotMatch(r.stderr, /continue with/);
  assert.equal(existsSync(join(out, 'session')), false);
});

test('it gives up with exit 124 after three attempts', () => {
  const { r, calls } = watched(9, ['--session-id', 's1']);
  assert.equal(r.status, 124);
  assert.equal(calls.length, 3);
  assert.match(r.stderr, /no reply/);
});

test('a run that has replied may work past the start timeout, but not past --timeout', () => {
  const slow = watched(0, ['--session-id', 's1'], { workMs: 4000 });
  assert.equal(slow.r.status, 0, slow.r.stderr);
  assert.equal(slow.calls.length, 1);
  const stopped = watched(0, ['--session-id', 's1', '--timeout', '0.04'], { workMs: 60000 });
  assert.equal(stopped.r.status, 124);
  assert.equal(stopped.calls.length, 1);
});

test('timeouts must be positive numbers', () => {
  for (const bad of ['x', '0', '']) assert.match(run(['--start-timeout', bad]).stderr, /--start-timeout/);
});
