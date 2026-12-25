import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { control } from '../src/control.ts';
import { status, stop } from '../src/lifetime.ts';
import { createLogs, readLogs } from '../src/logs.ts';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { tempRoot } from './temp.ts';

const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
const headers = { 'x-mc-control': '1' };

// Keep ports handed off to the CLI below Windows' dynamic range (49152–65535),
// so parallel listen(0) calls cannot take them after the probe closes.
let nextPort = 30000;
async function listen(server: http.Server, handoff = false) {
  while (!handoff || nextPort < 31000) {
    server.listen(handoff ? nextPort++ : 0, '127.0.0.1');
    try {
      await once(server, 'listening');
      return (server.address() as AddressInfo).port;
    } catch (error) {
      if (!handoff || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('No free lifetime test port');
}

async function setup(t: TestContext, server?: http.Server, settings = {}) {
  // After hooks run in order and stop at the first error. A cancelled CLI can still
  // lock its cwd on Windows, so release the listeners before tempRoot removes it.
  const listener = server ?? http.createServer();
  const trap = http.createServer((_, res) => { res.end('unexpected proxy request'); });
  t.after(() => {
    for (const socket of [listener, trap]) {
      socket.close();
      socket.closeAllConnections();
    }
  });
  const home = tempRoot(t);
  const cwd = join(home, 'caller');
  mkdirSync(cwd);
  const port = await listen(listener, !server);
  if (!server) await new Promise<void>(resolve => listener.close(() => resolve()));
  const config = join(home, '.config', 'milion-context');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'config.json'), JSON.stringify({ port, ...settings }));
  const data = join(home, '.local', 'share', 'milion-context');
  t.signal.throwIfAborted();
  const proxy = `http://127.0.0.1:${await listen(trap)}`;
  const env = { BROWSER: join(home, 'missing-browser'), NODE_OPTIONS: process.env.NODE_OPTIONS };
  async function run(...args: string[]) {
    t.signal.throwIfAborted();
    const child = spawn(process.execPath, [cli, ...args], { cwd: args[0] === 'start' ? cwd : home,
      env: { ...process.env, ...env, USERPROFILE: home, HOME: home, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, http_proxy: proxy,
        NO_PROXY: '', no_proxy: '' } });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text; });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { err += text; });
    const [code] = await once(child, 'close') as [number];
    return { code, out, err };
  }
  function recordBrowser() {
    const recorder = join(home, 'browser.mjs');
    const opened = join(home, 'opened');
    // Node as BROWSER resolves its first argument as a filename before the preload runs.
    writeFileSync(recorder, `import { writeFileSync, renameSync } from 'node:fs';
      if (!process.argv[1].endsWith('cli.ts')) {
        const launch = { cwd: process.cwd(), args: process.argv.slice(1) };
        const file = new URL('./launch', import.meta.url);
        writeFileSync(file, JSON.stringify(launch));
        renameSync(file, new URL('./opened', import.meta.url));
        process.exit();
      }`);
    env.BROWSER = process.execPath;
    env.NODE_OPTIONS = `--import=${pathToFileURL(recorder).href}`;
    return async () => {
      // The detached browser can start after the CLI exits.
      for (let i = 0; i < 100 && !existsSync(opened); i++) await wait(30);
      if (!existsSync(opened)) return;
      return JSON.parse(readFileSync(opened, 'utf8')) as { cwd: string; args: string[] };
    };
  }
  return { cwd, home, port, data, run, env, recordBrowser };
}

const silent = { code: 0, out: '', err: '' };
const identity = { name: 'milion-context', version: '1', pid: 123, startedAt: new Date().toISOString(), uptime: 1, inFlight: 2 };

describe('proxy lifetime', { concurrency: true, timeout: 20000 }, () => {
  test('concurrent starts leave one proxy, independent of the caller; stop waits and is idempotent', async t => {
    const { port, run, cwd } = await setup(t);
    try {
      assert.deepEqual(await Promise.all([run('start'), run('start')]), [silent, silent]);
      const first = await status(port);
      assert.ok(first?.pid && first.version && Date.parse(first.startedAt) && first.uptime >= 0);
      assert.equal(first.inFlight, 0);
      assert.deepEqual(await run('start'), silent);
      rmSync(cwd, { recursive: true });
      assert.equal((await status(port))?.pid, first.pid);
      assert.equal((await run('stop')).code, 0);
      assert.equal(await status(port), undefined);
      const again = await run('stop');
      assert.equal(again.code, 0);
      assert.match(again.out, /not running/i);
    } finally { await stopIfRunning(port); }
  });

  test('ui starts once and prints the address even if the browser is missing', async t => {
    const { port, run, recordBrowser } = await setup(t);
    const url = `http://127.0.0.1:${port}/_mc/ui`;
    try {
      assert.deepEqual(await run('ui'), { ...silent, out: `${url}\n` });
      const first = await status(port);
      assert.ok(first?.ui);
      const recorded = recordBrowser();
      assert.deepEqual(await run('ui'), { ...silent, out: `${url}\n` });
      const launch = await recorded();
      assert.ok(launch);
      assert.deepEqual(launch.args, [join(launch.cwd, url)]);
      assert.equal((await status(port))?.pid, first.pid);
    } finally { await stopIfRunning(port); }
  });

  test('output after mc start has returned goes to the log and does not end the proxy', async t => {
    const { port, run, home, data, env } = await setup(t);
    const preload = join(home, 'preload.mjs'), trigger = join(home, 'trigger');
    writeFileSync(preload, `
      import { existsSync } from 'node:fs';
      if (process.argv.includes('serve')) {
        const timer = setInterval(() => {
          if (!existsSync(${JSON.stringify(trigger)})) return;
          clearInterval(timer);
          process.stderr.write('raw output\\n');
          process.emitWarning('runtime warning');
          console.warn('[acp-kernel] %s', 'late warning');
          setTimeout(() => console.error('last output'), 100);
        }, 20);
      }`);
    env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
    try {
      assert.deepEqual(await run('start'), silent);
      const first = await status(port);
      assert.ok(first);
      writeFileSync(trigger, '');
      const read = () => {
        try { return readdirSync(join(data, 'logs')).map(name => readFileSync(join(data, 'logs', name), 'utf8')).join(''); } catch { return ''; }
      };
      const deadline = performance.now() + 5000;
      while (!/last output|Uncaught/.test(read()) && performance.now() < deadline) await wait(20);
      assert.doesNotMatch(read(), /Uncaught/);
      assert.match(read(), /"warning":"\[acp-kernel\] late warning"/);
      assert.match(read(), /"warning":"last output"/);
      assert.equal((await status(port))?.pid, first.pid);
    } finally { await stopIfRunning(port); }
  });

  test('ui asks for a restart instead of opening a proxy without the page', async t => {
    const { run, recordBrowser } = await setup(t, http.createServer((_, res) => res.end(JSON.stringify(identity))));
    const recorded = recordBrowser();
    const result = await run('ui');
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.match(result.err, /^[^\r\n]*mc stop.*mc start.*\r?\n$/);
    assert.equal(await recorded(), undefined);
  });

  test('foreign server is never asked to stop', async t => {
    const seen: string[] = [];
    const { run, port } = await setup(t, http.createServer((req, res) => {
      seen.push(req.url!);
      res.end('{"name":"milion-context"}');
    }));
    const [start, end] = await Promise.all([run('start'), run('stop')]);
    assert.equal(start.code, 2);
    assert.equal(start.out, '');
    assert.match(start.err, /^[^\r\n]+\r?\n$/);
    assert.ok(start.err.includes(String(port)));
    assert.equal(end.code, 1);
    assert.deepEqual(seen, ['/_mc/status', '/_mc/status']);
  });

  test('an unsolicited upgrade is a one-line start hook failure', async t => {
    const { run, port } = await setup(t, http.createServer((_, res) => {
      res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'websocket' }).end();
    }));
    const result = await run('start');
    assert.equal(result.code, 2);
    assert.equal(result.out, '');
    assert.match(result.err, /^[^\r\n]+\r?\n$/);
    assert.ok(result.err.includes(String(port)));
  });

  test('start retries a status probe that times out while the proxy is busy', async t => {
    let probes = 0;
    const { run } = await setup(t, http.createServer((_, res) => {
      if (++probes === 1) return;
      res.end(JSON.stringify(identity));
    }));
    assert.deepEqual(await run('start'), silent);
    assert.equal(probes, 2);
  });

  test('stop retries after resets with the original identity on every POST', async t => {
    const seen: string[] = [];
    const { run } = await setup(t, http.createServer((req, res) => {
      seen.push(req.method!);
      if (req.method === 'POST') {
        assert.equal(req.headers['x-mc-pid'], String(identity.pid));
        assert.equal(req.headers['x-mc-started-at'], identity.startedAt);
      }
      if (seen.length === 1 || seen.length === 3) return req.socket.destroy();
      if (req.method === 'GET') return res.end(JSON.stringify(identity));
      res.writeHead(409).end('{"inFlight":2}');
    }));
    const result = await run('stop');
    assert.equal(result.code, 1);
    assert.match(result.err, /2 requests/);
    assert.deepEqual(seen, ['GET', 'GET', 'POST', 'POST']);
  });

  test('a replacement between the first status and stop rejects the original identity', async t => {
    const seen: string[] = [];
    const { run } = await setup(t, http.createServer((req, res) => {
      seen.push(req.method!);
      if (seen.length === 1) return res.end(JSON.stringify(identity));
      assert.equal(req.headers['x-mc-pid'], String(identity.pid));
      assert.equal(req.headers['x-mc-started-at'], identity.startedAt);
      control(req, res, 1, () => assert.fail('stopped replacement'));
    }));
    assert.deepEqual(await run('stop'), silent);
    assert.deepEqual(seen, ['GET', 'POST']);
  });

  for (const lost of [true, false]) {
    test(`stop leaves a replacement alone after a ${lost ? 'lost' : 'received'} acknowledgement`, async t => {
      const replacement = lost ? { ...identity, pid: identity.pid + 1 } : { ...identity, startedAt: new Date(0).toISOString() };
      let stops = 0;
      const { run } = await setup(t, http.createServer((req, res) => {
        const current = stops ? replacement : identity;
        if (req.method === 'GET') return res.end(JSON.stringify(current));
        if (req.headers['x-mc-pid'] !== String(current.pid)) return res.writeHead(412).end('{}');
        stops++;
        if (lost) return req.socket.destroy();
        res.end('{}');
      }));
      assert.deepEqual(await run('stop'), silent);
      assert.equal(stops, 1);
    });
  }

  test('invalid config is a single hook error', async t => {
    const { run, port } = await setup(t, undefined, { upstreamProxy: 'ftp://planted:planted@host' });
    try {
      const result = await run('start');
      assert.equal(result.code, 2);
      assert.equal(result.out, '');
      assert.match(result.err, /^[^\r\n]*config\.json[^\r\n]*\r?\n$/);
      assert.doesNotMatch(result.err, /planted/);
    } finally { await stopIfRunning(port); }
  });

  test('an uncaught exception is logged and still terminates the background proxy', async t => {
    const { home, data } = await setup(t);
    const preload = `process.stdin.once('data', data => { throw new Error(data.toString()) })`;
    const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, cli, 'serve'], {
      cwd: home, env: { ...process.env, USERPROFILE: home, HOME: home, MC_BACKGROUND: '1' },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const closed = once(child, 'close');
    await once(child.stderr, 'data', { signal: AbortSignal.timeout(5000) });
    child.stdin.end('unexpected failure in /sessions/project/long_id_secret/state.json');
    assert.equal((await closed)[0], 1);
    const logs = join(data, 'logs');
    const text = readFileSync(join(logs, readdirSync(logs)[0]!), 'utf8');
    assert.match(text, /Uncaught exception: Error: unexpected failure .*long_id_\/state.json/);
    assert.doesNotMatch(text, /secret/);
  });

  test('a pending reply blocks stop until forced', async t => {
    const tunnel = http.createServer();
    const proxyPort = await listen(tunnel);
    t.after(() => { tunnel.close(); });
    tunnel.on('connect', (_, socket) => {
      socket.on('error', () => {});
      t.after(() => { socket.destroy(); });
    });
    const { run, port } = await setup(t, undefined, { upstreamProxy: `http://127.0.0.1:${proxyPort}` });
    try {
      assert.deepEqual(await run('start'), silent);
      const connected = once(tunnel, 'connect', { signal: AbortSignal.timeout(5000) });
      const pending = fetch(`http://127.0.0.1:${port}/pending`).catch(() => null);
      await connected;
      assert.equal((await status(port))?.inFlight, 1);
      const result = await run('stop');
      assert.equal(result.code, 1);
      assert.match(result.err, /1 .*--force/);
      assert.equal((await status(port))?.inFlight, 1);
      assert.equal((await run('stop', '--force')).code, 0);
      assert.equal(await pending, null);
      assert.equal(await status(port), undefined);
    } finally { await stopIfRunning(port); }
  });

  test('a broken project config logs the file and key', async t => {
    const { cwd, data, port, run } = await setup(t);
    const file = join(cwd, '.milion-context.json');
    writeFileSync(file, '{"images":"planted"}');
    try {
      assert.deepEqual(await run('start'), silent);
      const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST', headers: { 'x-claude-code-session-id': 'project-test', 'x-claude-code-request-class': 'main' },
        body: JSON.stringify({ system: `Working directory: ${cwd}`, messages: [] }),
      });
      assert.equal(reply.status, 409);
      await reply.text();
      const logs = join(data, 'logs');
      const first = readFileSync(join(logs, readdirSync(logs)[0]!), 'utf8').split('\n')[0]!;
      const { warning } = JSON.parse(first) as { warning: string };
      assert.ok(warning.includes(`${file}: images`), warning);
      assert.doesNotMatch(warning, /planted/);
    } finally { await stopIfRunning(port); }
  });

  test('only the client sees full session paths; logs omit request data and control calls', async t => {
    const { home, data, port, run } = await setup(t);
    const session = 'session_123-secret', agent = 'agent-id_secret';
    const folder = join(data, 'sessions', 'project', session, 'agents', agent);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'meta.json'), JSON.stringify({ sessionId: session, agentId: agent, project: 'project', cwd: home,
      created: '', lastUsed: '', model: '', chain: { depth: 0, items: [], prefix: '', tail: '' } }));
    writeFileSync(join(folder, 'state.json'), '{"x":planted}');
    try {
      assert.deepEqual(await run('start'), silent);
      const reply = await fetch(`http://127.0.0.1:${port}/v1/messages?q=planted`, {
        method: 'POST', headers: { 'x-claude-code-session-id': session, 'x-claude-code-agent-id': agent,
          'x-claude-code-request-class': 'main', authorization: 'Bearer planted' },
        body: JSON.stringify({ system: `Working directory: ${home}`, messages: [{ role: 'user', content: 'planted' }] }),
      });
      assert.equal(reply.status, 409);
      assert.ok((await reply.text()).includes(session));
      await stop(port, false);
      const directory = join(data, 'logs');
      const text = readdirSync(directory).map(file => readFileSync(join(directory, file), 'utf8')).join('');
      assert.doesNotMatch(text, /secret|planted|_mc/);
      assert.match(text, /session_[\\/]+agents[\\/]+agent-id/);
      assert.match(text, /Unreadable state\.json/);
      assert.match(text, /"status":409/);
      assert.match(text, /"session":"session_"/);
      assert.match(text, /"outcome":"stopped"/);
      assert.equal(text.trim().split('\n').length, 2);
    } finally { await stopIfRunning(port); }
  });
});

async function stopIfRunning(port: number) {
  if (await status(port)) await stop(port, true);
}

test('control requests require local headers and no alias is forwarded or logged', async t => {
  const seen: string[] = [];
  const origin = http.createServer((req, res) => { seen.push(req.url!); res.end(); });
  const upstream = createUpstream(new URL(`http://127.0.0.1:${await listen(origin)}`));
  const server = createProxy(upstream, info => seen.push(info.path), undefined, tempRoot(t));
  t.after(() => { server.shutdown(); origin.close(); });
  const port = await listen(server);
  async function check(path: string, code: number, extra: Record<string, string> = headers) {
    const req = http.get({ hostname: '127.0.0.1', port, path, headers: extra, agent: false });
    const [res] = await once(req, 'response') as [http.IncomingMessage];
    res.resume();
    assert.equal(res.statusCode, code, path);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  await Promise.all([{}, { ...headers, Origin: '' }, { ...headers, 'Sec-Fetch-Site': 'same-origin' },
    { ...headers, Host: `example.org:${port}` }, { ...headers, Host: 'localhost:1' }].map(h => check('/_mc/status', 403, h)));
  const current = await status(port);
  assert.ok(current);
  for (const wrong of [{ 'x-mc-pid': '0' }, { 'x-mc-started-at': 'wrong' }]) {
    const reply = await fetch(`http://127.0.0.1:${port}/_mc/stop`, { method: 'POST', headers: {
      ...headers, 'x-mc-force': '1', 'x-mc-pid': String(current.pid), 'x-mc-started-at': current.startedAt, ...wrong,
    } });
    assert.equal(reply.status, 412);
    await reply.text();
  }
  await check('/_mc/status', 200, { ...headers, Host: `localhost:${port}` });
  await Promise.all(['/_mc', '/_mc/', '/_mc/status?foo', '/_mc/other', '//_mc//status', '/%5fm%63/status',
    '/foo%3F/%2e%2e/_mc/status', '/_mc%3Fq',
    '/foo/../_mc', '/foo/%2e%2e/%5Fmc%2fstop', 'http://example.org/_mc/status', '/%255fmc/status', '/_mc/../other']
    .map(path => check(path, 404)));
  assert.deepEqual(seen, []);
});

test('compressed and failed requests log only the session prefix, never the agent', async t => {
  const root = tempRoot(t);
  let round = 0;
  const model = http.createServer((req, res) => {
    req.resume();
    if (++round > 2) return req.socket.destroy();
    res.end(JSON.stringify(round === 1 ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tool1', name: 'compress',
      input: { content: 'm00002–m00003 Earlier work\nThe user asked about the old work and the assistant finished it.' } }] }
      : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] }));
  });
  t.after(() => { model.close(); model.closeAllConnections(); });
  const upstream = createUpstream(new URL(`http://127.0.0.1:${await listen(model)}`));
  const dir = join(root, 'logs');
  const logs = createLogs(dir);
  const server = createProxy(upstream, logs.complete, logs.warn, root);
  t.after(() => server.shutdown());
  const url = `http://127.0.0.1:${await listen(server)}/v1/messages`;
  const body = JSON.stringify({ model: 'test', system: `Working directory: ${root}`, messages: Array.from({ length: 9 }, (_, i) =>
    ({ role: i % 2 ? 'assistant' : 'user', content: `${i} ` + 'old words '.repeat(3000) })) });
  for (const [id, status] of [['abcdefgh_private', 200], ['abcdefgh_private', 502], ['invalid/private', 409]] as const) {
    const reply = await fetch(url, { method: 'POST', body, headers: { 'x-claude-code-session-id': id,
      'x-claude-code-agent-id': 'agent-id_private', 'x-claude-code-request-class': 'subagent' } });
    await reply.text();
    assert.equal(reply.status, status);
  }
  const text = readdirSync(dir).map(file => readFileSync(join(dir, file), 'utf8')).join('');
  assert.doesNotMatch(text, /private|agent-id|old words/);
  const lines = text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(lines.filter(l => l.outcome).map(l => [l.session, l.outcome]),
    [['abcdefgh', 'complete'], ['abcdefgh', 'upstream-error'], [undefined, 'stopped']]);
  assert.equal(lines.find(l => l.outcome === 'complete')?.blocks, 1);
  assert.ok(lines.every(l => l.outcome || !('session' in l)));
});

test('a same-day restart separates the first new record from a cut-off line', async t => {
  const root = tempRoot(t), dir = join(root, 'logs');
  const today = new Date();
  createLogs(dir, () => today).warn('before');
  appendFileSync(join(dir, readdirSync(dir)[0]!), '{"time":"unfinished');
  const restarted = createLogs(dir, () => today);
  restarted.warn('after');
  restarted.warn('next');
  const { rows } = await readLogs(root, new URLSearchParams(), () => false);
  assert.deepEqual(rows.map(row => row.warning), ['next', 'after', 'before']);
});

test('log cursors cross midnight and skip damaged lines, and filters search beyond the first page', async t => {
  const root = tempRoot(t), dir = join(root, 'logs');
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  const url = `http://127.0.0.1:${await listen(server)}/_mc/api/logs?`;
  async function page(query = '') {
    const req = http.get(url + query, { headers: { ...headers, 'sec-fetch-site': 'same-origin' } });
    const [res] = await once(req, 'response') as [http.IncomingMessage];
    assert.equal(res.statusCode, 200);
    return JSON.parse(await text(res)) as { head: string; older: string; rows: { warning?: string; status?: number }[] };
  }
  const now = new Date();
  now.setDate(now.getDate() - 1);
  const logs = createLogs(dir, () => now);
  const request = { time: '', method: 'POST', path: '/v1/messages', requestClass: 'main', status: 200,
    durationMs: 10, bytesIn: 20, bytesOut: 30, outcome: 'complete' as const, session: 'yesterday'.slice(0, 8) };
  logs.complete({ ...request, status: 400 });
  logs.complete({ ...request, outcome: 'client-abort' });
  logs.complete({ ...request, outcome: 'upstream-error', status: null });
  logs.complete({ ...request, outcome: 'stopped', status: 409 });
  logs.warn('Uncaught exception: crash');
  const file = join(dir, readdirSync(dir)[0]!);
  appendFileSync(file, '{"time":');
  writeFileSync(join(dir, 'notes.log'), readFileSync(file));
  now.setDate(now.getDate() + 1);
  for (let i = 0; i < 105; i++) logs.warn(`${i} ${'界'.repeat(300)}`);
  const first = await page();
  assert.equal(first.rows.length, 100);
  logs.warn('just arrived');
  const next = await page(`before=${first.older}`);
  assert.equal(next.older, '');
  assert.equal(next.rows.length, 10);
  assert.deepEqual([...first.rows, ...next.rows].slice(0, 105).map(l => l.warning),
    Array.from({ length: 105 }, (_, i) => `${104 - i} ${'界'.repeat(300)}`));
  assert.deepEqual((await page(`after=${first.head}`)).rows.map(l => l.warning), ['just arrived']);
  assert.deepEqual((await page('session=yesterda&problems=1')).rows.map(l => l.status), [409, null, 400]);
  assert.equal((await page('session=yesterda')).rows.length, 4);
  assert.equal((await page(`before=${first.older}&problems=1`)).rows.length, 9);
});

test('warnings retain diagnostics but shorten repeated IDs, redact credentials and bound the line', t => {
  const root = tempRoot(t);
  const logs = createLogs(root);
  logs.warn('Cannot read session test-id_secret/agent-id-secret: ENOENT /sessions/p/test-id_secret/agents/agent-id-secret/state.json');
  logs.warn(String.raw`EPERM C:\sessions\p\short\agents\agent-id-secret\exports\important-file.txt`);
  logs.warn('Forwarded unchanged: request body is secret authorization: token-encoded, so nothing is compressed');
  logs.warn('proxy http://user:secret@localhost:1234 ' + 'x'.repeat(10000));
  const text = readdirSync(root).map(file => readFileSync(join(root, file), 'utf8')).join('');
  assert.doesNotMatch(text, /secret/);
  assert.match(text, /Cannot read session test-id_\/agent-id: ENOENT .*\/agent-id\/state.json/);
  assert.match(text, /EPERM .*agent-id.*important-file.txt/);
  assert.match(text, /request body is encoded, so nothing is compressed/);
  assert.ok(text.split('\n').every(line => line.length < 2048));
});

test('an idle proxy cleans expired logs every local midnight without writing a record', t => {
  const root = tempRoot(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 0, 8, 23, 59).getTime() });
  for (const file of ['2026-01-01.log', '2026-01-02.log']) writeFileSync(join(root, file), '');
  createLogs(root);
  assert.equal(readdirSync(root).length, 2);
  t.mock.timers.tick(60_000);
  assert.deepEqual(readdirSync(root), ['2026-01-02.log']);
  t.mock.timers.tick(24 * 60 * 60_000);
  assert.deepEqual(readdirSync(root), []);
});

test('local midnight rotates and cleans only valid log dates older than seven days; write failure is harmless', t => {
  const root = tempRoot(t);
  for (const file of ['2025-12-31.log', '2026-01-01.log', '2025-02-30.log', 'notes.log']) writeFileSync(join(root, file), '');
  let now = new Date(2026, 0, 8, 23, 59);
  const logs = createLogs(root, () => now);
  assert.deepEqual(readdirSync(root).sort(), ['2025-02-30.log', '2026-01-01.log', 'notes.log']);
  logs.warn('planted');
  now = new Date(2026, 0, 9);
  logs.warn('Unexpected local error');
  assert.deepEqual(readdirSync(root).sort(), ['2025-02-30.log', '2026-01-08.log', '2026-01-09.log', 'notes.log']);
  const line = readFileSync(join(root, '2026-01-09.log'), 'utf8');
  assert.ok(line.includes(now.toISOString()) && line.includes('Unexpected local error'));
  createLogs(join(root, 'notes.log'), () => now).warn('unwritable');
});
