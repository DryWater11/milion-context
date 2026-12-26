import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { tempRoot } from './temp.ts';
import { createProxy, type Completion } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';

async function listen(t: TestContext, server: http.Server | https.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as net.AddressInfo;
  return new URL(`${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${port}`);
}

async function setup(t: TestContext, base: URL, proxy?: URL, codexBase?: URL) {
  const upstream = createUpstream(base, proxy);
  const codex = codexBase && createUpstream(codexBase, proxy);
  if (codex) t.after(codex.destroy);
  t.after(upstream.destroy);
  const logs: Completion[] = [];
  const completed = Promise.withResolvers<void>();
  const server = createProxy(upstream, info => {
    logs.push(info);
    completed.resolve();
  }, undefined, tempRoot(t), undefined, undefined, codex);
  const url = await listen(t, server);
  function send(path = '/', options: http.RequestOptions = {}, body?: Buffer) {
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      http.request(url, { agent: false, path, ...options }, resolve).on('error', reject).end(body);
    });
  }
  return { server, url, send, logs, done: completed.promise };
}

function values(msg: http.IncomingMessage, name: string) {
  return msg.rawHeaders.flatMap((key, i, raw) => i % 2 === 0 && key.toLowerCase() === name ? [raw[i + 1]] : []);
}

const labels = { 'X-MC-Session': 'session-123', 'X-MC-Cwd': encodeURIComponent(`${process.cwd()}/é, %`) };

test('only the Codex path switches upstream; only conversations lose their encoding', async t => {
  const seen: { path: string; encoding?: string }[] = [];
  const fake = http.createServer((req, res) => {
    assert.equal(req.headers['x-mc-cwd'], undefined);
    assert.equal(req.headers['x-mc-session'], undefined);
    seen.push({ path: req.url!, encoding: req.headers['content-encoding'] });
    if (req.url === '/backend-api/codex/responses') res.statusCode = 400;
    req.pipe(res);
  });
  const base = await listen(t, fake);
  const { send, logs } = await setup(t, base, undefined, new URL('/backend-api', base));
  const summary = zstdCompressSync(' { "input": [] } ');
  const conversation = Buffer.from('{"prompt_cache_key":"session-123","input":"Hello"}');
  for (const [path, encoding, input, expected] of [
    ['/codex/responses?x=1', 'zstd', summary, summary],
    ['/codex/responses', 'zstd', zstdCompressSync(conversation), conversation],
    ['/codex/responses', 'identity', conversation, conversation],
    ['/codex/responses/other', 'zstd', summary, summary],
    ['/v1/messages', 'zstd', summary, summary],
  ] as const) {
    const reply = await send(path, { method: 'POST', headers: { ...labels, 'content-encoding': encoding } }, input);
    if (expected === conversation) {
      assert.equal(reply.statusCode, 400);
      const sent = JSON.parse((await buffer(reply)).toString()) as { input: unknown[]; prompt_cache_key: string };
      assert.equal(sent.prompt_cache_key, 'session-123');
      assert.match(JSON.stringify(sent.input.at(-1)), /Hello/);
    } else {
      assert.equal(reply.statusCode, 200);
      assert.deepEqual(await buffer(reply), expected);
    }
  }
  assert.deepEqual(seen, [
    { path: '/backend-api/codex/responses?x=1', encoding: 'zstd' },
    { path: '/backend-api/codex/responses', encoding: undefined },
    { path: '/backend-api/codex/responses', encoding: undefined },
    { path: '/codex/responses/other', encoding: 'zstd' },
    { path: '/v1/messages', encoding: 'zstd' },
  ]);
  assert.deepEqual(logs.map(log => log.session), ['session-', 'session-', 'session-', undefined, undefined]);
});

test('Codex refuses WebSocket, missing or invalid labels and unreadable or ambiguous bodies locally', async t => {
  const base = await listen(t, http.createServer(() => assert.fail('unexpected upstream request')));
  const { send, server } = await setup(t, base, undefined, base);
  assert.equal(server.listenerCount('upgrade'), 0);
  const path = '/codex/responses';
  const upgrade = await send(path, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
  assert.equal(upgrade.statusCode, 426);
  await buffer(upgrade);
  async function refused(headers: http.OutgoingHttpHeaders, body: string, reason: RegExp) {
    const reply = await send(path, { method: 'POST', headers }, Buffer.from(body));
    assert.equal(reply.statusCode, 409);
    const message = (await buffer(reply)).toString();
    assert.match(message, reason);
    assert.doesNotMatch(message, /500|502|timeout|prompt is too long/i);
  }
  for (const headers of [{}, { ...labels, 'X-MC-Session': '../500' }, { ...labels, 'X-MC-Cwd': '%ZZ' },
    { ...labels, 'X-MC-Cwd': 'relative' }, { 'X-MC-Session': 'id' }]) {
    await refused(headers, '{}', /helper extension did not label/);
  }
  await refused({ ...labels, 'content-encoding': 'gzip' }, '{}', /encoding/);
  await refused({ ...labels, 'content-encoding': 'zstd' }, '{}', /body/);
  await refused({ ...labels, 'session-id': 'session-123' }, '{}', /body/);
  for (const body of ['timeout 502 prompt is too long', 'null', '[]', '{"prompt_cache_key":null}']) await refused(labels, body, /body/);
});

test('binary upload, gzip error reply, ordered headers and completion metadata', async t => {
  const input = Buffer.from([0, 1, 128, 255]);
  const output = gzipSync(input);
  const repeated = ['X-Future', 'one', 'X-Between', 'yes', 'x-future', 'two'];
  const hop = ['Connection', 'keep-alive, X-Drop', 'X-Drop', 'gone', 'Proxy-Authorization', 'secret'];
  const base = await listen(t, http.createServer((req, res) => {
    assert.equal(req.method, 'PATCH');
    assert.equal(req.url, '/base/a%2Fb?q=secret');
    assert.equal(req.headers.host, base.host);
    assert.equal(req.headers.authorization, 'Bearer token');
    assert.equal(req.headers['content-length'], '4');
    check(req);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      assert.deepEqual(Buffer.concat(chunks), input);
      res.writeHead(429, [...hop, ...repeated, 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'Content-Encoding', 'gzip']);
      res.end(output);
    });
  }));
  function check(msg: http.IncomingMessage) {
    const i = msg.rawHeaders.indexOf('X-Future');
    assert.deepEqual(msg.rawHeaders.slice(i, i + repeated.length), repeated);
    assert.equal(msg.headers['x-drop'], undefined);
    assert.equal(msg.headers['proxy-authorization'], undefined);
  }
  base.pathname = '/base/';
  const { send, logs, done } = await setup(t, base);
  const reply = await send('/a%2Fb?q=secret', { method: 'PATCH', headers: [
    'Host', 'wrong', ...repeated, ...hop, 'Authorization', 'Bearer token', 'Content-Length', '4',
    'x-claude-code-request-class', 'main',
  ] }, input);
  check(reply);
  assert.equal(reply.statusCode, 429);
  assert.deepEqual(values(reply, 'set-cookie'), ['a=1', 'b=2']);
  assert.equal(reply.headers['content-encoding'], 'gzip');
  assert.deepEqual(await buffer(reply), output);
  await done;
  assert.equal(logs.length, 1);
  const { time, durationMs, ...info } = logs[0]!;
  assert.ok(Date.parse(time) && durationMs >= 0);
  assert.deepEqual(info, { method: 'PATCH', path: '/a%2Fb', requestClass: 'main', status: 429,
    bytesIn: input.length, bytesOut: output.length, outcome: 'complete' });
});

test('fixed destination, keep-alive, bodiless requests and replies', async t => {
  const sockets = new Set<net.Socket>();
  const base = await listen(t, http.createServer((req, res) => {
    sockets.add(req.socket);
    assert.equal(req.headers.host, base.host);
    assert.equal(req.headers['content-length'], undefined);
    assert.equal(req.headers['transfer-encoding'], undefined);
    if (req.method === 'HEAD') res.setHeader('Content-Length', '123');
    else res.statusCode = req.url === '//other/path' ? 204 : 304;
    res.setHeader('X-Path', req.url!);
    res.end();
  }));
  const { send } = await setup(t, base);
  for (const [method, path, expected, status] of [
    ['HEAD', '/', '/', 200], ['GET', '//other/path', '//other/path', 204],
    ['GET', 'http://other/x?q=y', '/x?q=y', 304],
  ] as const) {
    const reply = await send(path, { method });
    assert.equal(reply.statusCode, status);
    assert.equal(reply.headers['x-path'], expected);
    assert.equal((await buffer(reply)).length, 0);
  }
  assert.equal(sockets.size, 1);
});

test('large header blocks retain the last header in both directions', async t => {
  const maxHeaderSize = 1024 * 1024;
  const headers = Array.from({ length: 2100 }, (_, i) => [`X-Test-${i}`, 'padding']).flat();
  const server = http.createServer({ maxHeaderSize }, (req, res) => {
    assert.equal(req.headers['x-last'], 'request');
    res.writeHead(200, [...headers, 'X-Last', 'reply']);
    res.end();
  });
  server.maxHeadersCount = 0;
  const { url } = await setup(t, await listen(t, server));
  const req = http.get(url, { agent: false, maxHeaderSize, headers: ['Host', url.host, ...headers, 'X-Last', 'request'] });
  req.maxHeadersCount = 0;
  const [reply] = await once(req, 'response') as [http.IncomingMessage];
  assert.equal(reply.headers['x-last'], 'reply');
  await buffer(reply);
});

test('unknown expectations and 100-continue reach upstream without an idle timeout', { timeout: 5000 }, async t => {
  const server = http.createServer();
  function echo(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('X-Expect', req.headers.expect!);
    req.pipe(res);
  }
  server.on('checkExpectation', echo);
  server.on('request', echo);
  const { url, server: proxy } = await setup(t, await listen(t, server));
  assert.equal(proxy.keepAliveTimeout, 0);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  for (const Expect of ['future-value', '100-continue']) {
    const req = http.request(url, { method: 'POST', agent, headers: { Expect } });
    const response = once(req, 'response');
    if (Expect === '100-continue') await once(req, 'continue');
    req.end('payload');
    const [reply] = await response as [http.IncomingMessage];
    assert.equal(reply.headers['x-expect'], Expect);
    assert.equal(reply.headers.connection, 'keep-alive');
    assert.equal(reply.headers['keep-alive'], undefined);
    assert.equal((await buffer(reply)).toString(), 'payload');
  }
});

test('upstream can reject an upload without sending 100 Continue', { timeout: 5000 }, async t => {
  const server = http.createServer().on('checkContinue', (_, res) => res.writeHead(413).end());
  const { url } = await setup(t, await listen(t, server));
  const req = http.request(url, { agent: false, method: 'POST', headers: { Expect: '100-continue' } });
  let continued = false;
  req.on('continue', () => { continued = true; });
  req.flushHeaders();
  const [reply] = await once(req, 'response') as [http.IncomingMessage];
  await buffer(reply);
  assert.equal(reply.statusCode, 413);
  assert.equal(continued, false);
});

test('chunked upload starts before request end', { timeout: 5000 }, async t => {
  const first = Promise.withResolvers<void>();
  const base = await listen(t, http.createServer((req, res) => {
    req.once('data', () => first.resolve());
    req.pipe(res);
  }));
  const { url } = await setup(t, base);
  const req = http.request(url, { agent: false, method: 'POST' });
  const result = new Promise<http.IncomingMessage>((resolve, reject) => {
    req.on('response', resolve).on('error', reject);
  });
  req.write('first');
  await first.promise;
  req.end('last');
  assert.equal((await buffer(await result)).toString(), 'firstlast');
});

test('HTTP proxy receives fixed absolute target and proxy credentials', async t => {
  const base = await listen(t, http.createServer((_, res) => res.end('direct')));
  const proxy = await listen(t, http.createServer((req, res) => {
    assert.equal(req.url, `${base.origin}//other/path?x=1`);
    assert.equal(req.headers.host, base.host);
    assert.equal(req.headers['proxy-authorization'], 'Basic dTpw');
    res.end('proxied');
  }));
  proxy.username = 'u';
  proxy.password = 'p';
  const { send } = await setup(t, base, proxy);
  assert.equal((await buffer(await send('//other/path?x=1'))).toString(), 'proxied');
});

test('SSE arrives before end', { timeout: 5000 }, async t => {
  let finish!: () => void;
  const base = await listen(t, http.createServer((_, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: first\n\n');
    finish = () => res.end('data: last\n\n');
  }));
  const { send } = await setup(t, base);
  const reply = await send();
  const first = once(reply, 'data');
  const all = buffer(reply);
  assert.deepEqual((await first)[0], Buffer.from('data: first\n\n'));
  finish();
  assert.equal((await all).toString(), 'data: first\n\ndata: last\n\n');
});

for (const started of [false, true]) {
  test(`disconnect cancels upstream ${started ? 'after' : 'before'} headers`, { timeout: 5000 }, async t => {
    const ready = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const base = await listen(t, http.createServer((_, res) => {
      res.on('close', closed.resolve);
      if (started) res.write('pending');
      else ready.resolve();
    }));
    const { url, logs, done } = await setup(t, base);
    const req = http.get(url, { agent: false }, () => ready.resolve());
    req.on('error', () => {});
    await ready.promise;
    req.destroy();
    await Promise.all([closed.promise, done]);
    assert.deepEqual(logs.map(l => l.outcome), ['client-abort']);
  });
}

test('disconnect cancels and completes both pipelined requests', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers<void>();
  const closed: Promise<unknown>[] = [];
  const base = await listen(t, http.createServer((_, res) => {
    closed.push(once(res, 'close'));
    if (closed.length === 2) pending.resolve();
  }));
  const { url, logs } = await setup(t, base);
  const socket = net.connect(Number(url.port), url.hostname);
  t.after(() => socket.destroy());
  socket.write('GET /one HTTP/1.1\r\nHost: localhost\r\n\r\nGET /two HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await pending.promise;
  socket.destroy();
  await Promise.all(closed);
  assert.deepEqual(logs.map(l => `${l.path}:${l.outcome}`).sort(), ['/one:client-abort', '/two:client-abort']);
});

test('disconnect after an early 413 cancels the unfinished upload', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers<void>();
  const base = await listen(t, http.createServer((req, res) => {
    req.socket.once('close', () => closed.resolve());
    req.once('data', () => res.writeHead(413).end('too large'));
  }));
  const { url, done, logs } = await setup(t, base);
  const socket = net.connect(Number(url.port), url.hostname);
  t.after(() => socket.destroy());
  socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\npartial');
  const [chunk] = await once(socket, 'data') as [Buffer];
  assert.match(chunk.toString(), /^HTTP\/1.1 413/);
  await done;
  socket.destroy();
  await closed.promise;
  assert.equal(logs.length, 1);
});

test('mid-reply failure aborts downstream', { timeout: 5000 }, async t => {
  let abort!: () => void;
  const base = await listen(t, http.createServer((_, res) => {
    res.write('partial');
    abort = () => res.destroy();
  }));
  const { send, logs, done } = await setup(t, base);
  const reply = await send();
  const body = buffer(reply);
  abort();
  await assert.rejects(body);
  await done;
  assert.equal(reply.complete, false);
  assert.deepEqual(logs.map(l => l.outcome), ['upstream-error']);
});

test('only the explicit proxy gets CONNECT, regardless of environment', async t => {
  const certPath = fileURLToPath(new URL('./fixtures/test-only-cert.pem', import.meta.url));
  const cert = readFileSync(certPath, 'utf8');
  const key = readFileSync(new URL('./fixtures/test-only-key.pem', import.meta.url));
  const saved = getCACertificates();
  setDefaultCACertificates([cert]);
  t.after(() => setDefaultCACertificates(saved));
  const connects: string[] = [];
  const base = await listen(t, https.createServer({ cert, key }, (req, res) => {
    assert.equal(req.headers['proxy-authorization'], undefined);
    if (req.url === '/direct') assert.deepEqual(connects, []);
    res.end('ok');
  }));
  const proxy = await listen(t, http.createServer().on('connect', (req, socket, head) => {
    connects.push(req.url!);
    const tunnel = net.connect(Number(base.port), base.hostname, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      tunnel.write(head);
      socket.pipe(tunnel).pipe(socket);
    });
    socket.on('error', () => tunnel.destroy());
    tunnel.on('error', () => socket.destroy());
  }));
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', NODE_EXTRA_CA_CERTS: certPath,
    HTTP_PROXY: proxy.href, HTTPS_PROXY: proxy.href, NO_PROXY: '', http_proxy: proxy.href, https_proxy: proxy.href, no_proxy: '' };
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import http from 'node:http';
    import https from 'node:https';
    import { createProxy } from '${import.meta.resolve('../src/proxy.ts')}';
    import { createUpstream } from '${import.meta.resolve('../src/upstream.ts')}';
    const upstream = createUpstream(new URL('${base.href}'));
    const server = createProxy(upstream, () => {});
    server.listen(0, '127.0.0.1', () => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: '/direct', agent: false }, res => {
        if (res.statusCode !== 200) process.exitCode = 1;
        res.resume().on('end', () => {
          server.close();
          upstream.destroy();
          https.get('${base.href}control', control => control.resume());
        });
      });
    });
  `], { env });
  assert.deepEqual(connects, [base.host]);
  connects.length = 0;
  const old = process.env;
  t.after(() => { process.env = old; });
  process.env = { ...old, NO_PROXY: '*', no_proxy: '*' };
  const proxied = await setup(t, base, proxy);
  assert.equal((await buffer(await proxied.send())).toString(), 'ok');
  assert.deepEqual(connects, [base.host]);
});

test('a failed reused connection is not retried', async t => {
  let requests = 0;
  const base = await listen(t, http.createServer((req, res) => {
    if (++requests === 1) res.end('ok');
    else req.socket.destroy();
  }));
  const { send } = await setup(t, base);
  await buffer(await send());
  const reply = await send();
  assert.equal(reply.statusCode, 502);
  await buffer(reply);
  assert.equal(requests, 2);
});

test('502 names cause and destination without credentials', async t => {
  const server = http.createServer();
  const proxy = await listen(t, server);
  await new Promise<void>(resolve => server.close(() => resolve()));
  proxy.username = 'planted';
  proxy.password = 'secret';
  const base = new URL(`https://user:password@${proxy.host}`);
  const { send, logs, done } = await setup(t, base, proxy);
  const reply = await send();
  assert.equal(reply.statusCode, 502);
  await done;
  assert.deepEqual(JSON.parse((await buffer(reply)).toString()), {
    type: 'error', error: { type: 'api_error', message: `Upstream ${base.host}: ECONNREFUSED` },
  });
  assert.deepEqual(logs.map(l => l.outcome), ['upstream-error']);
});
