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
import type { Completion } from '../src/proxy.ts';
import { safe } from '../src/store.ts';
import { tempRoot } from './temp.ts';

const install = join(homedir(), '.pi/agent/install');
const current = join(install, 'current-version');
const version = existsSync(current) ? readFileSync(current, 'utf8').trim() : undefined;
const pi = join(install, 'releases', version ?? '', 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js');
const options = { skip: version === undefined && 'pi is not installed', timeout: 30000 };
const src = join(import.meta.dirname, '..', 'src');
const model = 'gpt-6.3-astra';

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

  async function turn(port: number, summaryPort?: number) {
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

function reply(res: http.ServerResponse, read: boolean) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let sequence = 0;
  function emit(type: string, fields: object) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`);
  }
  const response = { id: read ? 'resp_1' : 'resp_2', object: 'response', model, status: 'in_progress', output: [] };
  emit('response.created', { response });
  const item = read ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '' }
    : { type: 'message', id: 'msg_2', role: 'assistant', content: [] };
  const index = { output_index: 0, item_id: item.id };
  emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
  const args = JSON.stringify({ path: 'sample.txt' });
  const part = { type: 'output_text', annotations: [], text: 'READ_OK' };
  if (read) {
    emit('response.function_call_arguments.delta', { ...index, delta: args });
    emit('response.function_call_arguments.done', { ...index, name: 'read', arguments: args });
  } else {
    const at = { ...index, content_index: 0 };
    emit('response.content_part.added', { ...at, part: { ...part, text: '' } });
    emit('response.output_text.delta', { ...at, delta: part.text });
    emit('response.output_text.done', { ...at, text: part.text });
    emit('response.content_part.done', { ...at, part });
  }
  const done = { ...item, status: 'completed', ...(read ? { arguments: args } : { content: [part] }) };
  emit('response.output_item.done', { output_index: 0, item: done });
  const usage = { input_tokens: 20, output_tokens: 10, total_tokens: 30, input_tokens_details: { cached_tokens: 0 } };
  emit('response.completed', { response: { ...response, status: 'completed', output: [done], usage } });
  res.end();
}

test('pi falls back from WebSocket and completes a real read through the proxy', options, async t => {
  let connections = 0;
  const trap = await listen(t, (_, res) => res.writeHead(403).end(), () => { connections++; });
  const { run, turn } = setup(t, trap);
  const requests: { url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const port = await listen(t, (req, res) => {
    void text(req).then(body => {
      requests.push({ url: req.url, headers: req.headers, body });
      reply(res, requests.length === 1);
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
