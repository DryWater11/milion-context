import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { createProxy, type Completion } from '../src/proxy.ts';
import { maxRounds } from '../src/loop.ts';
import { createUpstream } from '../src/upstream.ts';
import { call, codex, message, model, reasoning, stream, type Body } from './pi-codex.ts';
import { listen as bind } from './replay-driver.ts';
import { safe } from '../src/store.ts';
import { tempRoot } from './temp.ts';

const install = join(homedir(), '.pi/agent/install');
const current = join(install, 'current-version');
const version = existsSync(current) ? readFileSync(current, 'utf8').trim() : undefined;
const pi = join(install, 'releases', version ?? '', 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js');
const options = { skip: version === undefined && 'pi is not installed', timeout: 30000 };
const src = join(import.meta.dirname, '..', 'src');

async function listen(t: TestContext, handler: http.RequestListener, connected?: () => void) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  if (connected) server.on('connection', connected);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return (server.address() as AddressInfo).port;
}

// Fail closed even if pi ignores a broken extension or the proxy uses the wrong upstream.
function localOnly(ports: number[]) {
  const guard = `import { Socket } from 'node:net';
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function (...args) {
      const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
      const host = typeof opts === 'object' ? opts.host : args[1];
      const port = typeof opts === 'object' ? opts.port : opts;
      if (host !== '127.0.0.1' || !${JSON.stringify(ports)}.includes(+port)) {
        console.error('Blocked non-test connection');
        throw Error('Blocked non-test connection');
      }
      return connect.apply(this, args);
    };`;
  return `--import=data:text/javascript,${encodeURIComponent(guard)}`;
}

function setup(t: TestContext, trap?: number) {
  const home = tempRoot(t);
  const cwd = join(home, 'pi project é');
  const agent = join(home, 'agent');
  const config = join(home, '.config', 'milion-context');
  for (const dir of [cwd, agent, config]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, 'sample.txt'), 'only in the sample file');
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'invented-account' } };
  const access = `fake.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fake`;
  writeFileSync(join(agent, 'auth.json'), JSON.stringify({
    anthropic: { type: 'api_key', key: 'invented' },
    'openai-codex': { type: 'oauth', access, refresh: 'invented', expires: Date.now() + 86400000 },
  }));
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { keepRecentTokens: 0 } }));

  function run(ports: number[], ...args: string[]) {
    const proxy = `http://127.0.0.1:${trap}`;
    const env = { ...trap && { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'example.invalid' }, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      TEMP: home, TMP: home, TMPDIR: home, PI_CODING_AGENT_DIR: agent, NODE_OPTIONS: localOnly(trap ? [...ports, trap] : ports) };
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, signal: t.signal });
    const closed = once(child, 'close');
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
    return { child, errors: () => errors, async stop() {
      child.kill();
      await closed;
    } };
  }

  function configure(port: number) {
    writeFileSync(join(config, 'config.json'), JSON.stringify({ port }));
  }
  const rpc = [pi, '--offline', '-ne', '-e', join(src, 'pi-extension.ts'), '--no-mcp', '-ns', '-nc', '-np',
    '--no-themes', '-na', '--no-session', '--mode', 'rpc', '--provider', 'openai-codex', '--tools', 'read'];

  async function turn(port: number, summaryPort?: number, followUp?: string) {
    configure(port);
    const router = join(home, 'router.ts');
    if (summaryPort) {
      // Keep ctx.model on Codex while dispatching the summary to a different provider.
      writeFileSync(router, `export default function (pi) {
        pi.registerProvider('anthropic', { baseUrl: 'http://127.0.0.1:${summaryPort}' });
        pi.registerVirtualModel({ provider: 'openai-codex', id: 'auto-test', name: 'Test',
          route(request, ctx) {
            const registry = ctx.modelRegistry;
            const model = request.reason === 'direct' ? registry.find('anthropic', 'claude-sonnet-4-6')
              : registry.find('openai-codex', '${model}');
            return { model, thinkingLevel: 'off' };
          } });
      }`);
    }
    const proc = run(summaryPort ? [port, summaryPort] : [port, 0], ...rpc,
      ...summaryPort ? ['-e', router, '--model', 'auto-test'] : ['--model', model]);
    const notices: string[] = [];
    const answers: { stopReason: string; content: { text: string }[]; errorMessage?: string }[] = [];
    try {
      proc.child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Read sample.txt' }) + '\n');
      for await (const line of createInterface({ input: proc.child.stdout })) {
        const event = JSON.parse(line) as { type: string; command?: string; method?: string; message: string | (typeof answers[number] & { role: string }) };
        if (event.method === 'notify' && typeof event.message === 'string') notices.push(event.message);
        if (event.type === 'message_end' && typeof event.message === 'object' && event.message.role === 'assistant') answers.push(event.message);
        if (event.type === 'agent_settled') {
          if (followUp) {
            proc.child.stdin.write(JSON.stringify({ type: 'prompt', message: followUp }) + '\n');
            followUp = undefined;
            continue;
          }
          if (!summaryPort) return { notices, answers };
          proc.child.stdin.write(JSON.stringify({ type: 'compact' }) + '\n');
        }
        if (event.command === 'compact') return { notices, answers, compact: line };
      }
      assert.fail(`pi exited before the turn finished: ${proc.errors()}`);
    } finally {
      await proc.stop();
      assert.doesNotMatch(proc.errors(), /Blocked non-test connection/);
    }
  }
  return { run, turn, rpc, configure, home, cwd };
}

const read = (id: number, path = 'sample.txt') => call(String(id), 'read', { path });

test('installed pi keeps the fold on the next prompt and displays the round-limited reply', options, async t => {
  const { turn, cwd, home } = setup(t);
  writeFileSync(join(cwd, 'sample.txt'), 'old inventory '.repeat(2400));
  writeFileSync(join(cwd, 'recent.txt'), 'recent stock '.repeat(2400));
  const fold = { content: 'm00002–m00003 Inventory\nThe assistant read sample.txt and found the old records for the inventory.' };
  const fake = codex((res, body, n) => {
    const items = n <= 5 ? [read(n, n === 1 ? 'sample.txt' : 'recent.txt')]
      : n === 6 ? [reasoning('fold'), message('before', 'Checking.'), call('hidden', 'compress', fold)]
      : n === 7 ? [message('after', 'FOLD_OK')]
      : n <= 7 + maxRounds ? [message(String(n), `Checking ${n}.`), call(String(n), 'search_context', { query: 'absent' })]
      : [message('extra', 'Too many rounds')];
    stream(items)(res, body, n);
  });
  const port = await listen(t, fake.handler);
  const upstream = createUpstream(new URL(`http://127.0.0.1:${port}`));
  const proxy = createProxy(upstream, () => {}, undefined, home, {}, undefined, upstream);
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.destroy(); });
  const { answers, notices } = await turn(Number((await bind(proxy)).port), undefined, 'Check again.');
  assert.deepEqual(notices, []);
  assert.equal(answers.length, 7, answers.map(a => a.errorMessage ?? a.stopReason).join(', '));
  assert.match(JSON.stringify(answers[5]!.content), /Checking\..*📦 \[ACP\] Compressed.*FOLD_OK/s);
  assert.equal(fake.seen.length, 7 + maxRounds);
  assert.match(JSON.stringify(fake.seen[5]!.input), /old inventory/);
  for (const request of fake.seen.slice(6, 8)) {
    const history = JSON.stringify(request.input.slice(request.input.findIndex(item => item.role === 'user')));
    assert.match(history, /old records/);
    assert.doesNotMatch(history, /old inventory|📦 \[ACP\] Compressed/);
  }
  const next = JSON.stringify(fake.seen[7]!.input);
  assert.match(next, /encrypted_fold.*Checking\..*FOLD_OK.*Check again\./s);
  assert.doesNotMatch(next, /call_hidden/);
  assert.equal(answers[6]!.stopReason, 'stop', answers[6]!.errorMessage);
  assert.ok(JSON.stringify(answers[6]!.content).includes(`Checking ${7 + maxRounds}.`));
});

test('pi falls back from WebSocket and completes a real read through the proxy', options, async t => {
  let connections = 0;
  const trap = await listen(t, (_, res) => res.writeHead(403).end(), () => { connections++; });
  const { run, turn } = setup(t, trap);
  const requests: { url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const port = await listen(t, (req, res) => {
    void text(req).then(body => {
      requests.push({ url: req.url, headers: req.headers, body });
      stream([requests.length === 1 ? read(1) : message('2', 'READ_OK')])(res, JSON.parse(body) as Body, requests.length);
    }, () => res.destroy());
  });
  const base = `http://127.0.0.1:${port}`;
  const summaries: http.IncomingHttpHeaders[] = [];
  const summaryPort = await listen(t, (req, res) => {
    summaries.push(req.headers);
    res.writeHead(400).end('end of summary test');
  });
  const proxy = run([port], join(src, 'cli.ts'), 'serve', '--port', '0', '--upstream', base, '--codex-upstream', `${base}/backend-api`);
  const logs = text(proxy.child.stdout);
  try {
    const lines = createInterface({ input: proxy.child.stderr });
    const { value } = await lines[Symbol.asyncIterator]().next();
    const address = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(value));
    assert.ok(address, proxy.errors());
    const { answers, notices, compact } = await turn(Number(address[1]), summaryPort);
    assert.deepEqual(notices, []);
    assert.equal(answers.at(-1)?.content[0]?.text, 'READ_OK', JSON.stringify(answers));
    assert.ok(summaries.length, compact);
    for (const headers of summaries) assert.deepEqual(Object.keys(headers).filter(key => key.startsWith('x-mc-')), []);
  } finally {
    await proxy.stop();
  }
  assert.equal(connections, 0);
  const events = (await logs).trim().split('\n').map(line => JSON.parse(line) as Completion);
  assert.deepEqual(events.map(e => [e.method, e.status]), [['GET', 426], ['POST', 200], ['POST', 200]]);
  assert.equal(requests.length, 2);
  const session = requests[0]!.headers['session-id'];
  assert.ok(session);
  for (const [i, req] of requests.entries()) {
    assert.equal(req.url, '/backend-api/codex/responses');
    for (const name of ['x-mc-session', 'x-mc-cwd', 'x-mc-provider', 'content-encoding']) assert.equal(req.headers[name], undefined);
    assert.equal(req.headers['session-id'], session);
    const body = JSON.parse(req.body) as { model: string; prompt_cache_key: string; input: { type: string; call_id?: string; output?: unknown }[] };
    assert.equal(body.model, model);
    assert.equal(body.prompt_cache_key, session);
    assert.match(JSON.stringify(body.input), /Read sample\.txt/);
    const result = body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_1');
    if (i === 0) assert.equal(result, undefined);
    else assert.match(JSON.stringify(result?.output), /only in the sample file/);
  }
});

test('cycling --models after reload uses the new proxy or fails locally', options, async t => {
  const { run, rpc, configure, home, cwd } = setup(t);
  const requests: number[] = [];
  const conversations: http.IncomingHttpHeaders[] = [];
  function listener(available: boolean) {
    return listen(t, (req, res) => {
      if (req.url === '/_mc/status' && available) {
        res.end(JSON.stringify({ name: 'milion-context', version: '1', pid: 123, startedAt: 'now', uptime: 1, inFlight: 0, pi: true }));
        return;
      }
      if (req.url !== '/_mc/status') requests.push(req.socket.localPort!);
      if (req.method === 'POST' && req.url === '/codex/responses') conversations.push(req.headers);
      res.writeHead(409).end('{"error":{"message":"end of test"}}');
    });
  }
  const first = await listener(true), second = await listener(true), busy = await listener(false);
  configure(first);
  const command = join(home, 'reload.ts');
  writeFileSync(command, `export default function (pi) {
    pi.registerCommand('test-reload', { handler: async (_, ctx) => { await ctx.reload(); } });
  }`);
  const other = 'gpt-6.2-sol';
  const proc = run([first, second, busy, 0], ...rpc, '-e', command, '--model', model, '--models', `${model},${other}`);
  const lines = createInterface({ input: proc.child.stdout })[Symbol.asyncIterator]();
  async function send(type: string, message?: string, until = 'response') {
    proc.child.stdin.write(JSON.stringify({ type, message }) + '\n');
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, proc.errors());
      const event = JSON.parse(line.value) as { type: string; success?: boolean; data?: { model: { id: string; baseUrl: string } } };
      assert.notEqual(event.success, false, line.value);
      if (event.type === until) return event.data?.model;
    }
  }
  try {
    assert.equal((await send('get_state'))?.baseUrl, `http://127.0.0.1:${first}`);
    for (const port of [second, busy]) {
      configure(port);
      await send('prompt', '/test-reload');
      const selected = await send('cycle_model');
      assert.equal(selected?.id, port === second ? other : model);
      await send('prompt', 'hello', 'agent_settled');
      assert.equal(selected?.baseUrl, `http://127.0.0.1:${port === second ? second : 0}`);
      assert.deepEqual(requests, port === second ? [second, second] : []);
      requests.length = 0;
    }
    assert.equal(conversations.length, 1);
    for (const headers of conversations) {
      const session = headers['x-mc-session'];
      assert.ok(typeof session === 'string' && safe(session));
      assert.equal(session, headers['session-id']);
      assert.equal(headers['x-mc-cwd'], encodeURIComponent(cwd));
      assert.equal(headers['x-mc-provider'], undefined);
    }
  } finally {
    await proc.stop();
    assert.doesNotMatch(proc.errors(), /Blocked non-test connection/);
  }
});

for (const listener of ['another program', 'an older proxy']) {
  test(`pi sends only control probes to ${listener}`, options, async t => {
    const { turn } = setup(t);
    const old = listener === 'an older proxy';
    const paths: string[] = [];
    const port = await listen(t, (req, res) => {
      paths.push(`${req.method} ${req.url}`);
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers['x-mc-control'], '1');
      res.writeHead(old ? 200 : 409, { 'content-type': 'application/json' });
      res.end(JSON.stringify(old ? { name: 'milion-context', version: '1', pid: 123, startedAt: 'now', uptime: 1, inFlight: 0, ui: true } : {}));
    });
    const { answers, notices } = await turn(port);
    assert.deepEqual([...new Set(paths)], ['GET /_mc/status']);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, old ? /mc stop.*mc start.*\/reload/ : /in use by another program.*\/reload/);
    assert.doesNotMatch(notices[0]!, /cli\.ts|Command failed|[\r\n]/);
    assert.equal(answers.at(-1)?.stopReason, 'error');
  });
}
