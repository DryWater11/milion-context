import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { tempRoot } from './temp.ts';

const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');

async function listen(t: TestContext, handler: http.RequestListener) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}

function homeEnv(t: TestContext, config?: object) {
  const home = tempRoot(t);
  if (config) {
    const dir = join(home, '.config', 'milion-context');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  }
  return { ...process.env, USERPROFILE: home, HOME: home };
}

function failure(env: NodeJS.ProcessEnv, code: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, 'serve', ...args], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, code, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^[^\r\n]+\r?\n$/);
  assert.doesNotMatch(result.stderr, /planted/);
  return result.stderr;
}

test('bad options exit 2 without echoing credentials', t => {
  const env = homeEnv(t);
  for (const port of ['-1', '65536', '1.5', 'xyz', '']) failure(env, 2, '--port', port);
  for (const option of ['--upstream', '--upstream-proxy']) {
    failure(env, 2, option, 'ftp://planted:planted@localhost');
    failure(env, 2, option, 'http://planted:planted@[bad');
    failure(env, 2, option);
  }
  failure(env, 2, '--unknown=planted');
});

test('taken port exits 1 without falling back', async t => {
  const taken = await listen(t, () => {});
  const error = failure(homeEnv(t), 1, '--port', taken.port);
  assert.ok(error.includes(taken.port));
  assert.match(error, /in use/i);
});

test('serve uses the global port without falling back', async t => {
  const taken = await listen(t, () => {});
  const error = failure(homeEnv(t, { port: Number(taken.port) }), 1);
  assert.ok(error.includes(taken.port));
  assert.match(error, /in use/i);
});

test('bad global config exits 1 and names the file and key without credentials', t => {
  const env = homeEnv(t, { upstreamProxy: 'ftp://planted:planted@localhost' });
  const error = failure(env, 1, '--port', '0');
  assert.match(error, /config\.json/);
  assert.match(error, /upstreamProxy/);
});

async function start(t: TestContext, args: string[], env: NodeJS.ProcessEnv = homeEnv(t)) {
  // Windows kill() bypasses handlers. Emit the signal inside the real CLI process instead.
  const preload = `process.stdin.once('data', data => process.emit(data.toString()))`;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    cli, 'serve', '--port', '0', ...args], { env });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (data: string) => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
  const lines = createInterface({ input: child.stderr });
  const { value } = await lines[Symbol.asyncIterator]().next();
  assert.ok(typeof value === 'string', stderr);
  const address = /http:\/\/127\.0\.0\.1:\d+/.exec(value)?.[0];
  assert.ok(address, stderr);
  return {
    address,
    async stop(signal: 'SIGINT' | 'SIGTERM') {
      child.stdin.end(signal);
      assert.deepEqual(await closed, [0, null], stderr);
      assert.equal(stderr.trim(), value);
      assert.doesNotMatch(stderr + stdout, /planted/);
      const encoded = Buffer.from('planted:planted').toString('base64');
      assert.ok(!stdout.includes(encoded) && !stderr.includes(encoded));
      return { stdout, stderr };
    },
  };
}

test('direct ignores environment proxies and logs only completion fields', { timeout: 10000 }, async t => {
  const trap = await listen(t, (_, res) => res.end('wrong server'));
  const base = await listen(t, (req, res) => {
    assert.equal(req.url, '/messages?q=planted');
    res.end('planted reply');
  });
  base.password = 'planted';
  const env = { ...homeEnv(t), NODE_USE_ENV_PROXY: '1', HTTP_PROXY: trap.href, HTTPS_PROXY: trap.href,
    http_proxy: trap.href, https_proxy: trap.href, NO_PROXY: '', no_proxy: '' };
  const mc = await start(t, ['--upstream', base.href], env);
  for (const requestClass of ['main', 'subagent']) {
    const reply = await fetch(`${mc.address}/messages?q=planted`, {
      method: 'POST', headers: { authorization: 'Bearer planted', 'x-claude-code-request-class': requestClass },
      body: 'planted body',
    });
    assert.equal(await reply.text(), 'planted reply');
  }
  const { stdout, stderr } = await mc.stop('SIGINT');
  assert.ok(stderr.includes(base.host) && stderr.includes('direct'));
  const lines = stdout.split(/\r?\n/);
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 2);
  for (const [i, line] of lines.entries()) {
    const log = JSON.parse(line) as Record<string, unknown>;
    assert.equal(typeof log.time, 'string');
    assert.equal(typeof log.durationMs, 'number');
    assert.deepEqual(log, { time: log.time, method: 'POST', path: '/messages', requestClass: ['main', 'subagent'][i],
      status: 200, durationMs: log.durationMs, bytesIn: 12, bytesOut: 13, outcome: 'complete' });
  }
});

test('explicit upstream proxy receives the request', { timeout: 10000 }, async t => {
  const proxy = await listen(t, (req, res) => res.end(req.url));
  proxy.username = 'planted';
  proxy.password = 'planted';
  const base = await listen(t, (_, res) => res.end('not proxied'));
  const mc = await start(t, ['--upstream', base.href, '--upstream-proxy', proxy.href]);
  assert.equal(await (await fetch(`${mc.address}/test`)).text(), `${base.origin}/test`);
  const { stderr } = await mc.stop('SIGTERM');
  assert.ok(stderr.includes(base.host) && stderr.includes(proxy.host));
});

test('serve uses the global upstream proxy unless overridden and --port beats a busy global port', { timeout: 10000 }, async t => {
  const base = await listen(t, (_, res) => res.end('direct'));
  const proxy = await listen(t, (_, res) => res.end('global'));
  const override = await listen(t, (_, res) => res.end('override'));
  proxy.password = 'planted';
  const env = homeEnv(t, { port: Number(base.port), upstreamProxy: proxy.href });
  await Promise.all(['global', 'override'].map(async expected => {
    const args = ['--upstream', base.href];
    if (expected === 'override') args.push('--upstream-proxy', override.href);
    const mc = await start(t, args, env);
    assert.equal(await (await fetch(mc.address)).text(), expected);
    await mc.stop('SIGTERM');
  }));
});

test('SIGINT exits even when the upstream proxy never answers CONNECT', { timeout: 3000 }, async t => {
  const connected = Promise.withResolvers<void>();
  const proxy = createServer(socket => {
    t.after(() => { socket.destroy(); });
    socket.on('error', (error: NodeJS.ErrnoException) => assert.equal(error.code, 'ECONNRESET'));
    socket.once('data', (chunk: Buffer) => {
      assert.match(chunk.toString(), /^CONNECT /);
      connected.resolve();
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { proxy.close(); });
  const { port } = proxy.address() as AddressInfo;
  const mc = await start(t, ['--upstream', 'https://example.invalid', '--upstream-proxy', `http://127.0.0.1:${port}`]);
  const aborted = assert.rejects(fetch(mc.address));
  await connected.promise;
  await mc.stop('SIGINT');
  await aborted;
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`${signal} closes an open stream and exits cleanly`, { timeout: 5000 }, async t => {
    const base = await listen(t, (_, res) => { res.write('streaming'); });
    const mc = await start(t, ['--upstream', base.href]);
    const reply = await fetch(mc.address);
    const aborted = assert.rejects(reply.text());
    const { stdout } = await mc.stop(signal);
    await aborted;
    // Either socket can report the shutdown first.
    assert.match(stdout, /"outcome":"(client-abort|upstream-error)"/);
  });
}
