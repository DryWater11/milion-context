import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, globSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { withBrowser } from './browser.ts';
import { tempRoot } from './temp.ts';
import { status } from '../src/lifetime.ts';
import { createProxy, type Completion } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import type { Body } from '../src/engine/host.ts';
import type { Snapshot } from '../src/engine/session.ts';

interface Event {
  type: string;
  subtype?: string;
  permissionMode?: string;
  session_id?: string;
  parent_tool_use_id?: string | null;
  message?: { content: {
    type: string;
    text?: string;
    name?: string;
    id?: string;
    tool_use_id?: string;
    is_error?: boolean;
    content?: string | { type: string; text?: string }[];
  }[] };
  result?: string;
  errors?: string[];
  is_error?: boolean;
}

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(ANTHROPIC_|CLAUDE|DISABLE_AUTO_COMPACT$|HTTPS?_PROXY$|NO_PROXY$)/i.test(key)) delete env[key];
}

/** An empty directory for Claude Code; removed with the project folder Claude Code keeps for it. */
async function workspace<T>(use: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'mc-live-'));
  const project = join(homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  // Another directory can map to the same project name; its history is not ours to touch.
  if (existsSync(project)) {
    await rm(cwd, { recursive: true });
    return workspace(use);
  }
  try {
    return await use(cwd);
  } finally {
    const removed = await Promise.allSettled([cwd, project].map(path => rm(path, { recursive: true, force: true, maxRetries: 3 })));
    for (const result of removed) if (result.status === 'rejected') console.error('Cleanup failed:', result.reason);
  }
}

async function claude(address: string | { NODE_OPTIONS: string }, cwd: string, prompt: string, options: string[], limit: number, diagnostics: string[]) {
  const settings = typeof address === 'string' ? ['--settings', JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: address, CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1', DISABLE_AUTO_COMPACT: '1',
  } })] : [];
  const child = spawn('claude', ['-p', prompt, '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--setting-sources', typeof address === 'string' ? 'project' : 'project,local',
    '--strict-mcp-config', '--model', 'sonnet', ...settings, ...options],
  { cwd, env: typeof address === 'string' ? env : { ...env, ...address }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    try {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'win32') {
        const kill = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        if (kill.status !== 0) child.kill('SIGKILL');
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }, limit);
  await once(child, 'close').finally(() => clearTimeout(timeout));
  diagnostics.push(stderr);
  assert.ok(!timedOut, 'claude timed out');
  assert.equal(child.signalCode, null, `claude killed by ${child.signalCode}`);
  const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as Event);
  const result = events.find(e => e.type === 'result');
  diagnostics.push(result?.result || result?.errors?.join('\n') || 'No result');
  return { events, result, exitCode: child.exitCode };
}

async function session(address: string, kind: 'read' | 'agent' | 'auto' | 'compress', diagnostics: string[]) {
  await workspace(async (cwd) => {
    const word = randomBytes(12).toString('hex');
    const file = join(cwd, 'word.txt');
    const long = join(cwd, 'long.txt');
    if (kind === 'compress') {
      await writeFile(long, Array.from({ length: 700 }, (_, i) => `${i} ${randomBytes(24).toString('hex')}`).join('\n'));
    }
    if (kind === 'read' || kind === 'agent') await writeFile(file, word);
    const [prompt, ...options] = ({
      read: [`Use Read on ${file} and reply with only the word in it.`, '--allowedTools', 'Read'],
      agent: [`Call Agent exactly once. Have the subagent use Read on ${file} and return the word in it. Do not read it yourself. Reply with only that word.`, '--allowedTools', 'Agent,Read'],
      auto: [`Use Bash to run exactly: echo ${word} > word.txt`, '--permission-mode', 'auto'],
      compress: [`This tests context compression. Do these steps in order, one tool call per message: (1) Read ${long}. `
        + '(2) Run with Bash: echo one. (3) Run with Bash: echo two. (4) Run with Bash: echo three. '
        + '(5) Call the compress tool once for the messages that hold the file, with a short summary. '
        + `(6) Run with Bash exactly: echo ${word} > word.txt. Then reply done.`, '--permission-mode', 'auto'],
    } as const)[kind];
    diagnostics.push(kind);
    const { events, result, exitCode } = await claude(address, cwd, prompt, ['--no-session-persistence', ...options],
      kind === 'compress' ? 90_000 : 180_000, diagnostics);
    assert.equal(exitCode, 0);
    assert.ok(result && !result.is_error && result.subtype === 'success');
    const tools = events.filter(e => e.type === 'assistant').flatMap(e =>
      e.message!.content.filter(b => b.type === 'tool_use').map(b => ({ ...b, parent: e.parent_tool_use_id })));
    const results = events.filter(e => e.type === 'user').flatMap(e => e.message?.content ?? [])
      .filter(b => b.type === 'tool_result' && !b.is_error && b.tool_use_id);
    const successful = tools.filter(tool => results.some(b => {
      if (b.tool_use_id !== tool.id) return false;
      if (kind !== 'agent') return true;
      return typeof b.content === 'string' ? b.content.includes(word)
        : b.content?.some(block => block.type === 'text' && block.text?.includes(word));
    }));
    if (kind === 'auto' || kind === 'compress') {
      assert.equal(events.find(e => e.type === 'system' && e.subtype === 'init')?.permissionMode, 'auto');
      assert.ok(successful.some(tool => tool.name === 'Bash'));
      assert.equal((await readFile(file, 'utf8')).trim(), word);
    } else {
      assert.ok(result.result?.includes(word));
      if (kind === 'read') {
        assert.ok(events.some(e => e.type === 'stream_event'));
        assert.ok(successful.some(tool => tool.name === 'Read'));
      } else {
        const agents = tools.filter(tool => tool.name === 'Agent');
        assert.equal(agents.length, 1);
        assert.ok(successful.some(tool => tool.name === 'Read' && tool.parent && tool.parent === agents[0]!.id));
      }
    }
  });
}

async function serve(home: string, args: string[], log: string[]) {
  const mc = spawn(process.execPath, ['src/cli.ts', 'serve', '--port', '0', ...args], { env: { ...env, HOME: home, USERPROFILE: home } });
  const closed = once(mc, 'close');
  const stop = async () => {
    mc.kill();
    await closed;
  };
  createInterface({ input: mc.stdout }).on('line', line => log.push(line));
  const startup = setTimeout(() => mc.kill(), 10_000);
  const { value } = await createInterface({ input: mc.stderr })[Symbol.asyncIterator]().next();
  clearTimeout(startup);
  const address = /^Listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(String(value))?.[1];
  if (!address) {
    await stop();
    assert.fail(String(value));
  }
  return { address, stop };
}

async function connection(home: string, cwd: string, diagnostics: string[]) {
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  const preload = join(home, 'hook home.mjs');
  const hook = { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` };
  // Claude needs its login; only the hook and the proxy should see the temporary home.
  await writeFile(preload, `if (process.argv[1] === ${JSON.stringify(cli)}) {
    process.env.USERPROFILE = process.env.HOME = ${JSON.stringify(home)};
  }`);
  const listener = http.createServer();
  await once(listener.listen(0, '127.0.0.1'), 'listening');
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  assert.ok(port !== 17980 && port !== 18789);
  const config = join(home, '.config', 'milion-context');
  await mkdir(config, { recursive: true });
  await writeFile(join(config, 'config.json'), JSON.stringify({
    port, upstreamProxy: process.env.MC_LIVE_UPSTREAM_PROXY || undefined, largeResults: false,
  }));
  const data = join(home, '.local', 'share', 'milion-context');
  const local = { ...env, HOME: home, USERPROFILE: home };
  function mc(...args: string[]) {
    // A different, empty home makes the preflight fail safely if the preload is ignored.
    const childEnv = args[0] === 'config' ? { ...env, HOME: cwd, USERPROFILE: cwd, ...hook } : local;
    const run = spawnSync(process.execPath, [cli, ...args], { cwd, env: childEnv, encoding: 'utf8' });
    diagnostics.push(`mc ${args.join(' ')}:`, run.stdout, run.stderr);
    if (run.error) throw run.error;
    assert.equal(run.status, 0, `mc ${args.join(' ')} failed`);
    return run.stdout;
  }
  const git = spawnSync('git', ['init'], { cwd, env: local, encoding: 'utf8' });
  if (git.error) throw git.error;
  assert.equal(git.status, 0, git.stderr);
  assert.match(mc('config'), new RegExp(`^port: ${port}\\b`, 'm'), 'preload did not select the temporary home');
  return { data, port, hook, mc };
}

async function proxyLog(data: string) {
  const files = globSync('logs/*.log', { cwd: data });
  return (await Promise.all(files.map(path => readFile(join(data, path), 'utf8')))).join('\n');
}

test('live mc on starts the proxy with project settings and mc off restores the file', async t => {
  const home = tempRoot(t);
  const diagnostics: string[] = [];
  let log = '';
  await workspace(async cwd => {
    try {
      const { data, port, hook, mc } = await connection(home, cwd, diagnostics);
      await mkdir(join(cwd, '.claude'));
      const settings = join(cwd, '.claude', 'settings.local.json');
      const original = Buffer.from('{\r\n\t"includeCoAuthoredBy" : false  \r\n}');
      await writeFile(settings, original);
      await writeFile(join(cwd, '.milion-context.json'), '{"largeResults":true}');
      const file = join(cwd, 'long.txt');
      const word = randomBytes(12).toString('hex');
      const lines = Array.from({ length: 400 }, () => randomBytes(24).toString('hex'));
      await writeFile(file, [word, ...lines].join('\n'));
      mc('on');
      assert.equal(await status(port), undefined, `port ${port} already in use before Claude`);
      try {
        const prompt = `Use Read on the entire file ${file} in one call, without a limit. Reply with only the word on its first line. If stored, use acp_retrieve or reread just the first line.`;
        const { events, result, exitCode } = await claude(hook, cwd, prompt,
          ['--no-session-persistence', '--allowedTools', 'Read'], 120_000, diagnostics);
        assert.equal(exitCode, 0);
        assert.ok(result && !result.is_error && result.result?.includes(word), 'missing word from long.txt');
        assert.match(mc('status'), /^Connected: yes\b/m);
        assert.deepEqual(events.filter(e => e.type === 'system' && e.subtype === 'api_retry'), [], 'Claude retried an API request');
        const id = result.session_id;
        assert.ok(id, 'no Claude session ID');
        const [state] = globSync(`sessions/*/${id}/state.json`, { cwd: data });
        assert.ok(state, `no state.json for ${id}`);
        const saved = JSON.parse(await readFile(join(data, state), 'utf8')) as Snapshot;
        assert.ok(Object.values(saved.contentStore?.byHash ?? {}).some(text => text.includes(word) && text.includes(lines[350]!)),
          'project largeResults did not store the original Read result');
        mc('off');
        assert.deepEqual(await readFile(settings), original);
      } finally {
        mc('stop', '--force');
        assert.equal(await status(port), undefined, `port ${port} still in use after stop`);
      }
    } finally {
      log = await proxyLog(join(home, '.local', 'share', 'milion-context')).catch(() => '');
      t.diagnostic([...diagnostics, 'mc log:', log].join('\n'));
    }
  });
  const main = log.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as Completion)
    .filter(r => r.requestClass === 'main');
  assert.ok(main.length >= 2, 'expected main requests before and after Read');
  for (const r of main) {
    assert.equal(r.status, 200);
    assert.equal(r.outcome, 'complete');
  }
});

test('live page follows a session, changes its next request and deletes it', t => withBrowser(t, tab => workspace(async cwd => {
  const diagnostics: string[] = [];
  const home = tempRoot(t);
  let step = 'connect';
  let stop: (() => Promise<void>) | undefined;
  let run: ReturnType<typeof claude> | undefined;
  let ended = false;
  try {
    try {
      const { data, port, hook, mc } = await connection(home, cwd, diagnostics);
      const word = randomBytes(12).toString('hex');
      const label = `Live page check ${word}`;
      const prompt = `${label}. Run exactly two Bash commands in order, one tool call per message. `
        + 'First run `node wait.cjs one`. Wait for it to finish, then run `node wait.cjs two`. Then reply done.';
      await writeFile(join(cwd, 'wait.cjs'), `
        const fs = require('node:fs');
        const name = process.argv[2];
        fs.writeFileSync(name + '.ready', '');
        const timeout = setTimeout(() => process.exit(1), 45000);
        const timer = setInterval(() => {
          if (!fs.existsSync(name + '.go')) return;
          clearTimeout(timeout);
          clearInterval(timer);
          console.log(name + ' finished');
        }, 100);
      `);
      mc('on');
      assert.equal(await status(port), undefined);
      step = 'start';
      stop = async () => {
        mc('stop', '--force');
        assert.equal(await status(port), undefined);
      };
      mc('start');
      await tab.open(`http://127.0.0.1:${port}/_mc/ui`);
      run = claude(hook, cwd, prompt, ['--no-session-persistence', '--allowedTools', 'Bash(node wait.cjs:*)'], 120_000, diagnostics);
      void run.then(() => { ended = true; }, () => { ended = true; });
      async function gate(name: string) {
        while (!ended && !existsSync(join(cwd, `${name}.ready`))) await delay(100);
        assert.ok(!ended, `Claude ended before gate ${name}`);
      }
      step = 'Sessions';
      await gate('one');
      const link = `[...document.querySelectorAll('li a')].find(a => a.innerText.startsWith('${label}'))`;
      await tab.wait(`!!${link}`);
      const row = String(await tab.evaluate(`${link}.closest('li').innerText`));
      assert.ok(row.includes(basename(cwd)));
      assert.match(row, /sonnet/i);
      const id = String(await tab.evaluate(`${link}.hash.split('/')[1]`));
      assert.match(id, /^[a-f0-9-]{36}$/i);
      step = 'Session detail';
      await tab.evaluate(`${link}.click()`);
      const requests = `Number(document.querySelector('.chart [role=slider]')?.getAttribute('aria-valuemax'))`;
      await tab.wait(`${requests} > 0 && [...document.querySelectorAll('.sent button.conversation')].some(b => b.innerText.includes('${word}'))`);
      const before = Number(await tab.evaluate(requests));
      // Only largeResults adds acp_retrieve to the tool definitions sent upstream.
      const tools = `document.querySelector('.sent button.tools')`;
      const definitions = `document.querySelector('article pre')?.innerText`;
      await tab.evaluate(`${tools}.click()`);
      await tab.wait(`${definitions}?.includes('acp_status')`);
      assert.equal(await tab.evaluate(`${definitions}.includes('"acp_retrieve"')`), false);

      step = 'Config';
      await tab.evaluate(`document.querySelector('nav a[href="#config"]').click()`);
      const project = JSON.stringify(basename(cwd).toLowerCase());
      const option = `[...document.querySelectorAll('select[name=scope] option')].find(o => o.text.toLowerCase().endsWith(${project}))`;
      await tab.wait(`!!${option}`);
      await tab.evaluate(`{ const o = ${option}; o.selected = true; o.parentElement.dispatchEvent(new Event('change')); }`);
      const setting = `document.querySelector('input[name=largeResults]')`;
      const current = `${setting}?.closest('.setting').innerText`;
      await tab.wait(`document.querySelector('main').innerText.toLowerCase().includes(${project}) && ${current}?.includes('Current: false')`);
      await tab.evaluate(`${setting}.click(); ${setting}.nextElementSibling.click()`);
      await tab.wait(`${current}?.includes('Current: true · Source: project')`);

      step = 'Logs';
      await tab.evaluate(`document.querySelector('nav a[href="#logs"]').click()`);
      const logged = `document.querySelector('tbody a[href="#sessions/${id}"]')`;
      await tab.wait(`${logged}?.innerText === '${id.slice(0, 8)}'`);
      await tab.evaluate(`${logged}.click()`);
      await tab.wait(`location.hash === '#sessions/${id}' && !!${tools}`);
      step = 'Next request';
      assert.ok(!ended && !existsSync(join(cwd, 'two.ready')));
      await writeFile(join(cwd, 'one.go'), '');
      await gate('two');
      await tab.wait(`${requests} > ${before} && [...document.querySelectorAll('.sent button.result')].some(b => b.innerText.includes('one finished'))`);
      assert.equal(await tab.evaluate(requests), before + 1);
      await tab.evaluate(`${tools}.click()`);
      await tab.wait(`${definitions}?.includes('"acp_retrieve"')`);
      assert.ok(!ended);
      await writeFile(join(cwd, 'two.go'), '');
      step = 'Claude completion';
      const { exitCode, result } = await run;
      assert.equal(exitCode, 0);
      assert.equal(result?.subtype, 'success');
      assert.equal(result?.session_id, id);
      const log = await proxyLog(data);
      assert.ok(log.includes(id.slice(0, 8)) && !log.includes(id));

      step = 'Delete';
      const [folder] = globSync(`sessions/*/${id}`, { cwd: data });
      assert.ok(folder);
      await tab.evaluate(`document.querySelector('nav a[href="#sessions"]').click()`);
      await tab.wait(`!!${link}`);
      await tab.evaluate(`${link}.closest('li').querySelector('.delete').click()`);
      await tab.wait(`document.querySelector('dialog[open]')?.innerText.includes('last hour')`);
      await tab.evaluate(`document.querySelector('dialog[open] .delete').click()`);
      const empty = `!${link} && document.querySelector('main').innerText.includes('No sessions.')`;
      await tab.wait(empty);
      assert.ok(!existsSync(join(data, folder)));
      const polls = `performance.getEntriesByName(location.origin + '/_mc/api/sessions').length`;
      const count = Number(await tab.evaluate(polls));
      for (let i = 1; i <= 3; i++) {
        await tab.wait(`${polls} >= ${count + i}`);
        assert.equal(await tab.evaluate(empty), true);
        assert.ok(!existsSync(join(data, folder)));
      }
      tab.check();
      step = 'stop';
      // Navigation can cancel an in-flight poll, which Chrome reports as Network.loadingFailed.
      await tab.send('Network.disable');
      await tab.open('about:blank');
      await stop();
      stop = undefined;
    } catch (error) {
      const [page, log] = await Promise.all([
        tab.evaluate('document.body.innerText').catch(() => 'Browser unavailable'),
        proxyLog(join(home, '.local', 'share', 'milion-context')).catch(() => 'Log unavailable'),
      ]);
      diagnostics.push(step, String(page), 'mc log:', log);
      throw error;
    }
  } catch (error) {
    if (run && !ended) {
      await Promise.allSettled(['one', 'two'].map(name => writeFile(join(cwd, `${name}.go`), '')));
      await run.catch(() => {});
    }
    await stop?.().catch(err => diagnostics.push(`Cleanup failed: ${String(err)}`));
    t.diagnostic(diagnostics.join('\n').replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@'));
    throw error;
  }
})));

test('live Claude Code through mc serve', async t => {
  const proxy = process.env.MC_LIVE_UPSTREAM_PROXY;
  const diagnostics: string[] = [];
  const log: string[] = [];
  const parse = (line: string) => JSON.parse(line) as Completion;
  try {
    const { address, stop } = await serve(tempRoot(t), proxy ? ['--upstream-proxy', proxy] : [], log);
    try {
      for (const kind of ['read', 'agent', 'auto'] as const) {
        const start = log.length;
        await session(address, kind, diagnostics);
        const required = kind === 'agent' ? ['main', 'subagent'] : ['main'];
        // Allow late lines to arrive and the log to go quiet before the next session.
        const deadline = Date.now() + 2000;
        for (;;) {
          const before = log.length;
          await delay(100);
          const classes = log.slice(start).map(line => parse(line).requestClass);
          const missing = required.filter(name => !classes.includes(name));
          if (!missing.length && log.length === before) break;
          if (Date.now() >= deadline) {
            assert.ok(!missing.length, `${kind}: missing ${missing.join(', ')}`);
            break;
          }
        }
      }
    } finally {
      await stop();
    }
    for (const r of log.map(parse)) {
      if (r.requestClass === 'main' || r.requestClass === 'subagent') {
        assert.equal(r.status, 200);
        assert.equal(r.outcome, 'complete');
      } else {
        t.diagnostic(JSON.stringify(r));
        if (r.method === 'HEAD') continue;
        assert.ok(['auxiliary', 'workflow', 'compaction'].includes(r.requestClass ?? ''));
        assert.ok(r.status && r.status < 400);
      }
    }
  } catch (error) {
    t.diagnostic([...diagnostics, 'mc log:', ...log].join('\n'));
    throw error;
  }
});

test('live compress in auto mode', async t => {
  const proxy = process.env.MC_LIVE_UPSTREAM_PROXY;
  const upstream = createUpstream(new URL('https://api.anthropic.com'), proxy ? new URL(proxy) : undefined);
  const log: Completion[] = [];
  const diagnostics: string[] = [];
  const replies: string[] = [];
  const received: string[] = [];
  const sent: string[] = [];
  const recorded: typeof upstream = { ...upstream, request(...args) {
    if (args[2]) sent.push(args[2].toString());
    return upstream.request(...args);
  } };
  const home = tempRoot(t);
  const mc = createProxy(recorded, info => log.push(info), message => diagnostics.push(message), home);
  // Sits between Claude Code and the proxy to see the replies as Claude Code gets them.
  const tap = http.createServer((req, res) => {
    const { port } = mc.address() as AddressInfo;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      if (req.headers['x-claude-code-request-class'] === 'main') received.push(Buffer.concat(chunks).toString());
    });
    req.pipe(http.request({ port, host: '127.0.0.1', method: req.method, path: req.url, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode!, reply.headers);
      if (req.headers['x-claude-code-request-class'] === 'main') {
        const i = replies.push('') - 1;
        reply.on('data', (chunk: Buffer) => { replies[i] += chunk.toString(); });
      }
      reply.on('error', () => res.destroy()).pipe(res);
    }).on('error', () => res.destroy()));
  });
  try {
    for (const server of [mc, tap]) await once(server.listen(0, '127.0.0.1'), 'listening');
    await session(`http://127.0.0.1:${(tap.address() as AddressInfo).port}`, 'compress', diagnostics);
    const main = log.filter(r => r.requestClass === 'main');
    assert.ok(main.every(r => r.status === 200 && r.outcome === 'complete'));
    assert.ok(main.some(r => r.blocks), 'nothing was compressed');
    const states = globSync(join(home, 'sessions', '*', '*', 'state.json'));
    const { analysis } = JSON.parse(await readFile(states[0]!, 'utf8')) as Snapshot;
    t.diagnostic(JSON.stringify([analysis.replies, analysis.folds]));
    assert.equal(analysis.replies.length, main.reduce((n, r) => n + r.rounds!, 0));
    assert.ok(analysis.replies.some(r => r.cached > 0), 'no cache read was recorded');
    assert.ok(analysis.replies.every(r => r.cached <= r.input && r.paid >= r.input - r.cached));
    assert.ok(analysis.folds.every(f => f.removed! > f.summary!));
    // The page's estimate must be close to what Claude reported for the same request.
    const id = basename(dirname(states[0]!));
    const read = async (path: string) => await (await fetch(`http://127.0.0.1:${(mc.address() as AddressInfo).port}/_mc/api/sessions/${id}${path}`,
      { headers: { 'X-MC-Control': '1', 'Sec-Fetch-Site': 'same-origin' } })).json() as { scale: number; entries: { tokens: number }[] };
    const { scale } = await read(''), { entries } = await read('/sent/context');
    const estimate = scale * entries.reduce((n, e) => n + e.tokens, 0), reported = analysis.replies.at(-1)!.input;
    t.diagnostic(`estimate ${estimate}, reported ${reported}, scale ${scale}`);
    assert.ok(Math.abs(estimate / reported - 1) < 0.15, `${estimate} is not close to ${reported}`);
    const joined = replies.filter((_, i) => main[i]!.rounds! > 1);
    assert.ok(joined.length, 'no joined reply');
    // The review of each harness call must arrive on the joined reply under the call's own ID.
    assert.ok(joined.some((reply) => {
      const id = /"type":"tool_use","id":"(\w+)"/.exec(reply)?.[1];
      return id && reply.split('"safeguard_results"')[1]?.includes(`"${id}":{"type":"evaluated"`);
    }), 'no safeguard result for a call on a joined reply');
    assert.ok(!replies.join('').includes('"name":"compress"'), 'a compress call reached Claude Code');
    // Claude Code stores our marker as model text and sends it back; it must not reach the model.
    const marked = (body: string) => (JSON.parse(body) as Body).messages
      .some(m => m.role === 'assistant' && JSON.stringify(m.content).includes('[ACP] Compressed'));
    assert.ok(received.some(marked), 'Claude Code did not send the marker back');
    assert.ok(sent.length && !sent.some(marked), 'a marker was sent upstream');
  } finally {
    t.diagnostic([...diagnostics, ...log.map(r => JSON.stringify(r))].join('\n'));
    for (const server of [tap, mc]) {
      server.close();
      server.closeAllConnections();
    }
    upstream.destroy();
  }
});

test('live session across a proxy restart', async (t) => {
  const proxy = process.env.MC_LIVE_UPSTREAM_PROXY;
  const upstream = createUpstream(new URL('https://api.anthropic.com'), proxy ? new URL(proxy) : undefined);
  const home = tempRoot(t);
  const sent: string[] = [], all: string[] = [], log: string[] = [], diagnostics: string[] = [];
  // Stands in for the API to see what the proxy sends, and passes it on.
  const api = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      const body = Buffer.concat(chunks);
      all.push(body.toString());
      if (req.headers['x-claude-code-request-class'] === 'main') sent.push(body.toString());
      const outgoing = upstream.request(req, (reply) => {
        res.writeHead(reply.statusCode!, reply.headers);
        reply.on('error', () => res.destroy()).pipe(res);
      }, body.length ? body : undefined).on('error', () => res.destroy());
      if (!body.length) outgoing.end();
    });
  });
  let stop: (() => Promise<void>) | undefined;
  try {
    await once(api.listen(0, '127.0.0.1'), 'listening');
    // Each run gets a new proxy, stopped afterwards so that its log is complete.
    const run = async (cwd: string, prompt: string, options: string[], limit: number) => {
      const mc = await serve(home, ['--upstream', `http://127.0.0.1:${(api.address() as AddressInfo).port}`], log);
      stop = mc.stop;
      const result = await claude(mc.address, cwd, prompt, options, limit, diagnostics);
      await mc.stop();
      return result;
    };
    const done = () => log.map(line => JSON.parse(line) as Completion);
    const mains = () => done().filter(r => r.requestClass === 'main');
    await workspace(async (cwd) => {
      const long = join(cwd, 'long.txt');
      const lines = Array.from({ length: 700 }, () => randomBytes(24).toString('hex'));
      // From the middle: a summary may quote the first or last line.
      const buried = lines[350]!;
      await writeFile(long, lines.join('\n'));
      const work = await run(cwd, `This tests context compression. Do these steps in order, one tool call per message: (1) Read ${long}. `
        + '(2) Run with Bash: echo one. (3) Run with Bash: echo two. (4) Run with Bash: echo three. '
        + '(5) Call the compress tool once for the messages that hold the file; its summary must contain the word heliotrope. '
        + '(6) Call search_context for heliotrope. (7) Call decompress for that block; do not open the exported file. Then reply done.',
      ['--allowedTools', 'Read,Bash(echo:*)'], 120_000);
      assert.equal(work.exitCode, 0);
      const shown = work.events.filter(e => e.type === 'assistant').flatMap(e => e.message!.content).map(b => b.text ?? '').join('');
      for (const marker of ['📦 [ACP] Compressed', '🔍 [ACP] Found 1 block(s)', '📤 [ACP] Block b1 content']) {
        assert.ok(shown.includes(marker), `missing ${marker} in ${shown}`);
      }
      assert.ok(sent.some(body => body.includes(buried)), 'the file never went upstream');

      const resume = ['--resume', work.events.find(e => e.session_id)!.session_id!];
      const saved = (name: string) => globSync(`.local/share/milion-context/sessions/*/${resume[1]}/${name}`, { cwd: home }).map(path => join(home, path));
      const exported = await Promise.all(saved('exports/*').map(path => readFile(path, 'utf8')));
      assert.ok(exported.some(text => text.includes(buried)), 'decompress did not restore the file text');
      const before = sent.length;
      const resumed = await run(cwd, 'Reply with only the word five.', resume, 60_000);
      assert.equal(resumed.exitCode, 0);
      assert.match(resumed.result?.result ?? '', /five/i);
      assert.equal(sent.length, before + 1);
      // The prompt names the word too, so look for it in the block's own text.
      const texts = (JSON.parse(sent.at(-1)!) as Body).messages.flatMap(m => typeof m.content === 'string' ? [m.content]
        : m.content.map(b => 'text' in b && typeof b.text === 'string' ? b.text : ''));
      assert.ok(texts.some(text => text.includes('[Compressed conversation section]') && text.includes('heliotrope')), 'the summary was not sent');
      assert.ok(!sent.at(-1)!.includes(buried), 'the resumed history is not compressed');
      assert.ok(mains().every(r => r.status === 200 && r.outcome === 'complete'));
      assert.equal(mains().at(-1)!.blocks, 1);

      const [state] = saved('state.json');
      assert.ok(state, 'no state file');
      await writeFile(state, 'damaged');
      const count = log.length;
      const broken = await run(cwd, 'Reply with only the word six.', resume, 60_000);
      assert.ok(broken.result?.is_error);
      assert.match(broken.result.result ?? '', /milion-context stopped this request/);
      const stopped = done().slice(count).filter(r => r.outcome === 'stopped' || r.requestClass === 'main');
      assert.deepEqual(stopped.map(r => [r.requestClass, r.status]), [['main', 409]]);
      // Whatever its class, no request with this prompt may reach the API.
      assert.ok(!all.some(body => body.includes('only the word six')), 'the stopped request went upstream');
      assert.equal(await readFile(state, 'utf8'), 'damaged');
    });
  } catch (error) {
    t.diagnostic([...diagnostics, 'mc log:', ...log].join('\n'));
    throw error;
  } finally {
    await stop?.();
    api.close();
    api.closeAllConnections();
    upstream.destroy();
  }
});
