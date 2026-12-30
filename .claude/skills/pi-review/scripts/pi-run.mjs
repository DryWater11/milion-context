import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const help = `Usage: node pi-run.mjs --mode review|implement [options]
  --repo PATH           Target checkout (default: current directory)
  --task TEXT           Inline task or review focus
  --task-file PATH      Attach a brief or review criteria
  --context PATH        Attach a context file (repeatable)
  --range BASE|A..B     Review committed changes instead of the working tree
  --path PATHSPEC       Restrict review scope (repeatable; Git pathspec syntax)
  --model PATTERN       Override Pi's configured model
  --thinking LEVEL      Override Pi's configured thinking level
  --session-id ID       Use a persistent Pi session (default: ephemeral)
  --follow-up           Send a follow-up to the same mode and session ID
  --out-dir PATH        New artifact directory, outside the checkout or git-ignored (default: unique OS temp directory)
  --pi-entry PATH       Run a Pi JavaScript entry point with Node (or set PI_ENTRY)
  --proxy URL           Reach the model through this http(s) proxy (or set PI_PROXY)
  --start-timeout MIN   Stop Pi if the model has not replied in MIN minutes, and start it again (default: 2)
  --timeout MIN         Stop Pi after MIN minutes in all (default: 30 for a review, 120 to implement)
  --help                Show this help
A restart uses a new session ID, which the launcher prints: continue that session with it.
Exit: Pi's own code, or 124 when a timeout stopped it.`;

const strings = ['mode', 'repo', 'task', 'task-file', 'range', 'model', 'thinking', 'session-id', 'out-dir', 'pi-entry', 'proxy', 'start-timeout', 'timeout'];
const options = Object.fromEntries(strings.map(name => [name, { type: 'string' }]));
Object.assign(options, {
  context: { type: 'string', multiple: true },
  path: { type: 'string', multiple: true },
  'follow-up': { type: 'boolean' },
  help: { type: 'boolean' },
});

function git(cwd, args, input, env = process.env) {
  const result = spawnSync('git', args, { cwd, input, env, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString().trim() || result.signal || result.status}`);
  return result.stdout;
}

function isFile(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile();
}

function piCommand(entry) {
  if (entry) {
    const path = resolve(entry);
    if (!isFile(path)) throw new Error(`Pi entry point not found: ${path}`);
    return [process.execPath, path];
  }
  if (process.platform !== 'win32') return ['pi'];

  // Node cannot spawn .cmd shims directly. Resolve familiar shims without passing arguments through cmd.exe.
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const base = resolve(dir.replace(/^"|"$/g, ''));
    const exe = join(base, 'pi.exe');
    if (isFile(exe)) return [exe];
    if (!isFile(join(base, 'pi.cmd'))) continue;
    const managed = join(base, 'pi-launcher.js');
    if (isFile(managed)) return [process.execPath, managed];
    for (const pkg of ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent']) {
      const manifest = join(base, 'node_modules', pkg, 'package.json');
      if (!isFile(manifest)) continue;
      const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
      const cli = typeof bin === 'string' ? bin : bin?.pi;
      const path = cli && resolve(manifest, '..', cli);
      if (path && isFile(path)) return [process.execPath, path];
    }
  }
  throw new Error('Cannot launch Pi from PATH. Specify its JavaScript entry with --pi-entry or PI_ENTRY.');
}

// Pi's environment. A chosen proxy replaces inherited ones, in either case; local addresses bypass it.
function piEnv(proxy) {
  if (!proxy) return process.env;
  if (!/^https?:\/\/[^\s]+$/i.test(proxy)) throw new Error('--proxy (or PI_PROXY) must be an http:// or https:// URL.');
  const bypass = process.env.NO_PROXY || process.env.no_proxy;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?|no)_proxy$/i.test(name)));
  return { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: [bypass, 'localhost,127.0.0.1,::1'].filter(Boolean).join(',') };
}

// Exit status of a git query that answers with 0 or 1.
function gitAnswers(cwd, args) {
  const result = spawnSync('git', args, { cwd, stdio: 'ignore' });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error(`git ${args[0]}: exit ${result.status}`);
  return result.status === 0;
}

// Artifacts that git would list as untracked files become part of the next review or status snapshot.
function checkOutDir(cwd, out) {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dirname(out) });
  if (top.status !== 0 || top.stdout.toString().replace(/\r?\n$/, '') !== cwd) return;
  if (!gitAnswers(cwd, ['check-ignore', '-q', join(out, 'prompt.md')])) throw new Error('--out-dir is inside the checkout and not git-ignored. Choose a directory outside it.');
}

// The files of a commit, without touching the checkout, its index or .gitattributes export rules.
function exportCommit(cwd, commit, out) {
  const tree = join(out, 'tree');
  mkdirSync(tree, { mode: 0o700 });
  const env = { ...process.env, GIT_INDEX_FILE: join(out, 'tree.index') };
  git(cwd, ['read-tree', commit], undefined, env);
  git(cwd, ['checkout-index', '--all', `--prefix=${tree.replaceAll('\\', '/')}/`], undefined, env);
  return tree;
}

// A request can get no answer from the model at all. Pi itself notices only after about 10 minutes, and a new request
// under the same session ID hung again every time, so a restart takes a new ID. Nothing has run before the first reply.
const TIMEOUT_EXIT = 124;
const ATTEMPTS = 3;

function minutes(name, value, fallback) {
  const number = value === undefined ? fallback : Number(value);
  if (!(number > 0)) throw new Error(`--${name} must be a positive number of minutes.`);
  return number * 60_000;
}

// The session files of an ID. Pi keeps them in one folder per project, or directly in a --session-dir.
function sessionFiles(dir, id) {
  const list = path => { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } };
  return [dir, ...list(dir).filter(e => e.isDirectory()).map(e => join(dir, e.name))]
    .flatMap(d => list(d).filter(e => e.name.endsWith(`_${id}.jsonl`)).map(e => join(d, e.name)));
}

// Whether the model has replied since a time. A changed file is no sign: Pi adds a follow-up's prompt at once, and a
// fork starts with the old replies.
function hasReply(dir, id, since) {
  return sessionFiles(dir, id).some(file => readFileSync(file, 'utf8').split('\n').some(line => {
    if (!line.includes('"assistant"')) return false;
    try {
      const entry = JSON.parse(line);
      return entry.message?.role === 'assistant' && Date.parse(entry.timestamp) >= since;
    } catch { return false; } // A line still being written.
  }));
}

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

// Runs Pi once. Resolves to { status, signal, timedOut: undefined | 'start' | 'total' }.
function attempt(command, args, options, { dir, id, startMs, deadline }) {
  return new Promise((done, fail) => {
    const started = Date.now();
    const child = spawn(command, args, { ...options, detached: process.platform !== 'win32', windowsHide: true });
    let timedOut;
    let replied = false;
    const timer = setInterval(() => {
      if (Date.now() >= deadline) timedOut = 'total';
      else if (!replied && !(replied = hasReply(dir, id, started)) && Date.now() - started >= startMs) timedOut = 'start';
      if (timedOut) { clearInterval(timer); killTree(child); }
    }, Math.min(2000, startMs / 4));
    child.on('error', error => { clearInterval(timer); fail(error); });
    child.on('exit', (status, signal) => {
      clearInterval(timer);
      done(timedOut ? { status: TIMEOUT_EXIT, timedOut } : { status, signal });
    });
  });
}

const diffFlags = ['--no-color', '--no-ext-diff', '--no-textconv'];

async function main() {
  const { values: opts } = parseArgs({ options });
  if (opts.help) { console.log(help); return 0; }
  const review = opts.mode === 'review';
  const followUp = opts['follow-up'];
  const session = opts['session-id'];
  if (!review && opts.mode !== 'implement') throw new Error('Specify --mode review or --mode implement.');
  if (followUp && !session) throw new Error('--follow-up requires --session-id.');
  if ((!review || followUp) && !opts.task?.trim() && !opts['task-file']) throw new Error('Provide --task or --task-file.');
  if ((opts.range || opts.path?.length) && (!review || followUp)) throw new Error('--range and --path are for initial reviews only.');
  if (session !== undefined && !/^[a-z\d](?:[a-z\d._-]*[a-z\d])?$/i.test(session)) throw new Error('Invalid --session-id.');
  const startMs = minutes('start-timeout', opts['start-timeout'], 2);
  const totalMs = minutes('timeout', opts.timeout, review ? 30 : 120);
  const env = piEnv(opts.proxy ?? process.env.PI_PROXY);
  const [command, ...launcherArgs] = piCommand(opts['pi-entry'] ?? process.env.PI_ENTRY);
  const cwd = git(resolve(opts.repo ?? '.'), ['rev-parse', '--show-toplevel']).toString().replace(/\r?\n$/, '');
  const attachments = [opts['task-file'], ...(opts.context ?? [])].filter(Boolean).map(file => {
    const path = resolve(cwd, file);
    if (!isFile(path)) throw new Error(`Attachment is not a file: ${path}`);
    return path;
  });
  const out = opts['out-dir'] ? resolve(opts['out-dir']) : mkdtempSync(join(tmpdir(), 'pi-run-'));
  if (opts['out-dir']) checkOutDir(cwd, out);
  if (opts['out-dir']) mkdirSync(out, { mode: 0o700 });
  console.error(`Pi artifacts: ${out}`);
  let piCwd = cwd;
  const save = (name, data) => writeFileSync(join(out, name), data, { mode: 0o600 });

  const prompt = [review
    ? 'Review the specified change. Do not modify files. Check relevant project guidance and surrounding code. Report actionable findings with file and line, severity, confidence, failure scenario, and a suggested fix. Distinguish regressions from pre-existing issues. State the verdict and any verification limits.'
    : 'Implement only the requested task. Follow applicable project guidance. Preserve unrelated work; do not commit, push, rewrite history, or discard changes. Run the applicable project checks. Report changed files, checks and results, and unresolved issues.'];
  if (review && !followUp) {
    const paths = ['--', ...(opts.path ?? [])];
    const rev = value => git(cwd, ['rev-parse', '--verify', '--end-of-options', `${value}^{commit}`]).toString().trim();
    let revisions;
    let target;
    if (opts.range !== undefined) {
      const ends = opts.range.split('..');
      if (ends.length > 2 || ends.some(end => !end || end.startsWith('.'))) throw new Error('Use --range BASE or --range A..B.');
      revisions = ends.length === 1 ? [rev(ends[0]), rev('HEAD')] : ends.map(rev);
      target = revisions[1];
    } else {
      const probe = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, stdio: 'ignore' });
      if (probe.error) throw probe.error;
      revisions = [probe.status === 0 ? 'HEAD' : git(cwd, ['hash-object', '-t', 'tree', '--stdin'], '').toString().trim()];
    }
    const patch = git(cwd, ['diff', ...diffFlags, ...revisions, ...paths]);
    const untracked = opts.range === undefined
      ? git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', ...paths]).toString().split('\0').filter(Boolean)
      : [];
    if (!patch.length && !untracked.length) throw new Error('Empty review scope. For committed changes, use --range.');
    // Pi reads surrounding code from its working directory, which must hold the reviewed commit.
    if (target && !gitAnswers(cwd, ['diff', '--quiet', '--no-ext-diff', target, '--'])) {
      if (session) throw new Error(`The checkout differs from the reviewed commit ${target.slice(0, 12)}. With --session-id, check it out (clean) first.`);
      piCwd = exportCommit(cwd, target, out);
      prompt.push(`The working directory is a temporary export of the reviewed commit ${target}.`);
    }
    save('scope.patch', patch);
    attachments.unshift(join(out, 'scope.patch'));
    prompt.push(`Review scope: ${opts.range ?? 'working tree against HEAD (or empty tree)'}; pathspecs: ${JSON.stringify(opts.path ?? [])}. The diff is in scope.patch.`);
    if (untracked.length) prompt.push(`Read these untracked files as part of the review: ${JSON.stringify(untracked)}.`);
  }
  if (followUp) prompt.push('Follow up on the previous task with the instructions below.');
  if (opts['task-file']) prompt.push(`Task brief: ${opts['task-file']} (attached).`);
  if (opts.task) prompt.push(opts.task);
  save('prompt.md', `${prompt.join('\n\n')}\n`);

  const args = ['--print'];
  if (opts.model) args.push('--model', opts.model);
  if (opts.thinking) args.push('--thinking', opts.thinking);
  if (review) args.push('--no-approve', '--no-extensions', '--no-mcp', '--tools', 'read,grep,find,ls');
  args.push(...[...attachments, join(out, 'prompt.md')].map(path => `@${path}`));
  args.push('Follow the instructions in the attached prompt.md.');

  function snapshot(label) {
    save(`status-${label}.txt`, git(cwd, ['status', '--short', '--untracked-files=all']));
    save(`diff-${label}.patch`, git(cwd, ['diff', ...diffFlags]));
    save(`staged-${label}.patch`, git(cwd, ['diff', ...diffFlags, '--cached']));
  }
  if (!review) snapshot('before');
  // An ephemeral run also needs a session file to be watched: it gets its own folder, removed at the end.
  const ownSessions = join(out, 'session');
  const sessionDir = session
    ? process.env.PI_CODING_AGENT_SESSION_DIR || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'sessions')
    : ownSessions;
  const stdout = join(out, 'output.md');
  const stderr = join(out, 'stderr.log');
  const stdoutFd = openSync(stdout, 'w', 0o600);
  let stderrFd;
  let result;
  let id = session ?? randomUUID();
  try {
    stderrFd = openSync(stderr, 'w', 0o600);
    const deadline = Date.now() + totalMs;
    let from = [];
    for (let n = 1; ; n++) {
      const sessionArgs = [...from, '--session-id', id, ...(session ? [] : ['--session-dir', ownSessions])];
      // The options go first: what follows the attachments is the message.
      result = await attempt(command, [...launcherArgs, ...sessionArgs, ...args], { cwd: piCwd, env, stdio: ['ignore', stdoutFd, stderrFd] },
        { dir: sessionDir, id, startMs, deadline });
      if (result.timedOut !== 'start') break;
      console.error(`pi-run: no reply from the model in ${startMs / 60_000} min (attempt ${n} of ${ATTEMPTS}, session ${id}); stopped Pi`);
      if (n === ATTEMPTS) break;
      if (!session) { id = randomUUID(); continue; }
      if (sessionFiles(sessionDir, session).length) from = ['--fork', session];
      let suffix = n + 1;
      while (sessionFiles(sessionDir, `${session}-r${suffix}`).length) suffix++;
      id = `${session}-r${suffix}`;
    }
  } finally {
    closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
    rmSync(ownSessions, { recursive: true, force: true });
    if (piCwd !== cwd) for (const name of ['tree', 'tree.index']) rmSync(join(out, name), { recursive: true, force: true });
  }
  process.stdout.write(readFileSync(stdout));
  process.stderr.write(readFileSync(stderr));
  if (!review) snapshot('after');
  if (result.timedOut === 'total') console.error(`pi-run: stopped Pi after ${totalMs / 60_000} min (--timeout)`);
  if (session && id !== session && !result.timedOut) console.error(`pi-run: the session ID changed; continue with --session-id ${id}`);
  if (result.signal) console.error(`Pi stopped by ${result.signal}`);
  return result.status ?? 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`pi-run: ${error.message}`);
  process.exitCode = 1;
}
