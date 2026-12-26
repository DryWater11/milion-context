// Explicitly opt in with npm run test:live-pi. Only pi handles the real login.
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { hash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { countMessageTokens } from '#acp-kernel';
import type { ResponsesRequestBody } from '#acp-kernel/wire';
import { createConfig } from '../src/config.ts';
import { createBudget, responseWire } from '../src/engine/budget.ts';
import type { Snapshot } from '../src/engine/session.ts';
import { status } from '../src/lifetime.ts';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { pi, src } from './pi-helper.ts';
import { model as astra, type Item } from './pi-codex.ts';

const sol = 'gpt-6.2-sol';
const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
const settings = join(agent, 'settings.json');
const digest = () => existsSync(settings) ? hash('sha256', readFileSync(settings)) : undefined;
type Transformation = { type: string; action: string; reason: string; id?: string };
type Round = { body: ResponsesRequestBody & { input: Array<Item & { type: string; encrypted_content?: string }>; prompt_cache_key: string }; input: number; cached: number;
  removed: Transformation[]; calls: string[] };
type Notice = { port?: number; summary?: boolean; round?: Round; failure?: string; compact?: string; flushed?: boolean };

// pi may refresh its own login. Don't terminate TLS or inspect tunnel data.
async function guard(upstream?: string) {
  const refused: string[] = [];
  const sockets = new Set<Duplex>();
  function track(socket: Duplex) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }
  const server = http.createServer((_, res) => res.writeHead(403).end());
  server.on('connection', track);
  server.on('connect', (req, client, head) => {
    const host = 'auth.openai.com';
    if (req.url !== `${host}:443`) {
      refused.push(/^([\w.-]+):\d+$/.exec(req.url ?? '')?.[1] ?? 'unknown');
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    function tunnel(remote: Duplex, extra?: Buffer) {
      if (client.destroyed) return remote.destroy();
      remote.once('close', () => client.destroy());
      client.once('close', () => remote.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (extra?.length) client.write(extra);
      if (head.length) remote.write(head);
      remote.pipe(client).pipe(remote);
    }
    if (!upstream) {
      const remote: Socket = connect(443, host, () => tunnel(remote));
      track(remote);
      remote.once('error', () => client.destroy());
      return;
    }
    const url = new URL(upstream);
    const transport = url.protocol === 'https:' ? https : http;
    const headers: Record<string, string> = { Host: req.url };
    if (url.username || url.password) {
      const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
    }
    const request = transport.request(url.origin, { method: 'CONNECT', path: req.url, agent: false, headers });
    request.on('socket', track).on('error', () => client.destroy());
    request.on('connect', (res, remote, extra) => {
      if (res.statusCode === 200) tunnel(remote, extra);
      else { remote.destroy(); client.destroy(); }
    });
    request.end();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, refused,
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

// A separate process so a restart loses even module-level state. No request or
// response objects cross IPC, only the outgoing JSON and selected SSE fields.
async function serve() {
  const config = createConfig();
  const proxy = process.env.MC_LIVE_UPSTREAM_PROXY;
  const api = createUpstream(new URL('https://chatgpt.com/backend-api'), proxy ? new URL(proxy) : undefined);
  const send = (notice: Notice) => process.send!(notice);
  const incoming = new WeakMap<object, Buffer[]>();
  const recorded: typeof api = { ...api, request(req, relay, bytes, plainReply, plainBody) {
    if (!plainBody) {
      send({ summary: !!bytes?.equals(Buffer.concat(incoming.get(req) ?? [])) });
      return api.request(req, relay, bytes, plainReply, plainBody);
    }
    const body = JSON.parse(bytes!.toString()) as Round['body'];
    return api.request(req, reply => {
      let pending = '';
      // Keep the proxy's async iterator in charge of reading, including the
      // first chunk if response.created arrives with the HTTP headers.
      reply.pause();
      reply.on('data', (chunk: Buffer) => {
        const lines = (pending + chunk.toString('latin1')).split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('data:') || !line.includes('response.completed')) continue;
          const frame = JSON.parse(line.slice(5)) as { type: string; response: { usage: { input_tokens: number;
            input_tokens_details?: { cached_tokens?: number } }; output: Item[]; input_transformations?: Transformation[] } };
          if (frame.type !== 'response.completed') continue;
          const { usage, input_transformations, output } = frame.response;
          send({ round: { body, input: usage.input_tokens, cached: usage.input_tokens_details?.cached_tokens ?? 0,
            removed: (input_transformations ?? []).filter(t => t.type === 'reasoning' && t.action === 'removed'),
            calls: output.flatMap(i => i.name ? [i.name] : []) } });
        }
      });
      relay(reply);
    }, bytes, plainReply, plainBody);
  } };
  const server = createProxy(createUpstream(new URL('http://127.0.0.1:0')), info => {
    if (info.status === 426) return; // Expected WebSocket refusal.
    const result = `${info.status}/${info.outcome}`;
    // Unlike the joined loop, pi itself consumes the pass-through SSE and
    // can close it at response.completed before the HTTP stream ends.
    if (info.rounds === undefined && info.status === 200 && (info.outcome === 'complete' || info.outcome === 'client-abort')) send({ compact: result });
    else if (info.status !== 200 || info.outcome !== 'complete') send({ failure: result });
  }, undefined, undefined, config.resolve, undefined, recorded);
  server.prependListener('request', req => {
    if (req.url !== '/codex/responses') return;
    const chunks: Buffer[] = [];
    incoming.set(req, chunks);
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
  });
  process.on('disconnect', () => process.exit());
  process.on('message', () => send({ flushed: true }));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  send({ port: (server.address() as AddressInfo).port });
}

const percent = (estimate: number, actual: number) => (100 * (estimate / actual - 1)).toFixed(1);
function report(t: TestContext, label: string, rounds: Round[], restart: number) {
  let budget = createBudget();
  const rows: string[] = [];
  let largest = 0, item = 'n/a', folded = false, nudged = false;
  for (const [i, r] of rounds.entries()) {
    const { body, input, cached, removed } = r;
    if (i === restart) {
      const saved = budget.save();
      budget = createBudget();
      budget.restore(saved);
    }
    // Replay in wire order, never using the current bill to predict itself.
    const sent = budget.sent(body);
    const { msgs } = responseWire(body);
    // Fresh wire messages still use the default encrypted cost and no learned factor.
    const cold = msgs.reduce((n, m) => n + countMessageTokens(m), budget.save().overhead);
    budget.refreshThinking(msgs);
    const sizes = msgs.map(m => budget.isRemoved(m) ? 0 : countMessageTokens(m) * budget.factor());
    const sum = Math.round(sizes.reduce((a, b) => a + b, budget.save().overhead * budget.factor()));
    const prev = rounds[i - 1];
    if (prev && body.input.length === prev.body.input.length + 1 && input > prev.input &&
        JSON.stringify({ ...body, input: body.input.slice(0, -1) }) === JSON.stringify(prev.body) &&
        JSON.stringify(removed) === JSON.stringify(prev.removed)) {
      const delta = input - prev.input;
      const estimate = Math.round(sizes.reduce((n, size, j) => msgs[j]!.wireIndex === body.input.length - 1 ? n + size : n, 0));
      if (Math.abs(estimate - delta) >= largest) {
        largest = Math.abs(estimate - delta);
        item = `${estimate}/${delta} (${percent(estimate, delta)}%)`;
      }
    }
    const encrypted = body.input.filter(m => m.type === 'reasoning' && m.encrypted_content).length;
    const fold = hasSummary(r);
    const nudge = hasNudge(r);
    const phase = i === restart ? 'restart' : fold && !folded ? 'fold' : nudge ? 'nudge' : nudged ? 'post-nudge' : fold ? 'later' : i ? 'before' : 'cold';
    const counts = Array.from(Map.groupBy(removed, x => x.reason), ([reason, list]) => `${/^[a-z_]+$/.test(reason) ? reason : 'other'}:${list.length}`);
    rows.push(`${phase} ${encrypted} ${counts.join(',') || '-'} ${input} ${cached} ${sent.outbound} (${percent(sent.outbound, input)}%) ${cold} (${percent(cold, input)}%) ${sum} (${percent(sum, input)}%) ${r.calls.join(',')}`);
    budget.usage(input, sent, removed);
    folded = fold;
    nudged = nudge;
  }
  if (!rows.length) return;
  if (!rounds.some(r => r.body.input.some(m => m.type === 'reasoning' && m.encrypted_content))) {
    t.diagnostic(`${label}: no encrypted input; removals inconclusive`);
  }
  t.diagnostic(`${label} | phase encrypted removed input cached outbound(err) coldSum+overhead(err) sum+overhead(err) calls\n${rows.join('\n')}\nmax isolated item error: ${item}`);
}
const hasSummary = (r: Round) => r.body.input.some(m => JSON.stringify(m.content ?? '').includes('[Compressed conversation section]'));
// The developer prompt also contains the marker note. Only nudges carry it as a user message.
const hasNudge = (r: Round) => r.body.input.some(m => m.role === 'user' &&
  JSON.stringify(m.content ?? '').includes('[ACP marker integrity:'));
const hasOriginal = (r: Round, markers: string[]) => {
  const body = JSON.stringify(r.body);
  return markers.some(marker => body.includes(marker));
};
const text = (r: Round) => JSON.stringify(r.body.input);
const login = /no models available\. use \/login|no api key|not logged in|please (?:run .*login|log in)|login required/i;
class NoLogin extends Error {}
type Event = { type: string; id?: string; success?: boolean; error?: string; reason?: string; aborted?: boolean;
  message?: string | { role: string; stopReason?: string; errorMessage?: string; content: { text?: string }[] };
  data?: { summary?: string }; notifyType?: string; isError?: boolean };

async function live(t: TestContext, home: string, upstreamProxy?: string) {
  const cwd = join(home, 'project'), config = join(home, '.config', 'milion-context'), sessions = join(home, 'sessions');
  for (const dir of [join(cwd, '.pi'), config, sessions]) mkdirSync(dir, { recursive: true });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    TMP: home, TEMP: home, TMPDIR: home, PI_CODING_AGENT_DIR: agent, NO_PROXY: '127.0.0.1,localhost' };
  const word = `tulip${randomBytes(12).toString('hex')}`;
  const printWord = `iris${randomBytes(10).toString('hex')}`;
  // Two disjoint excerpts: 5000 estimated tokens for the pressure benefit
  // floor and another 5000 to move the read outside the protected tail.
  const code = readFileSync(new URL('../node_modules/typescript/lib/lib.es5.d.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const startCode = code.indexOf('interface Object {');
  const middle = code.indexOf('\n', startCode + 20000);
  const sample = `${word}\n${code.slice(startCode, middle)}`;
  const tail = code.slice(middle + 1, code.indexOf('\n', middle + 20001));
  assert.ok(sample.length >= 20000 && tail.length >= 20000 && Buffer.byteLength(sample) < 50000 && sample.split('\n').length < 2000);
  const lines = sample.split('\n');
  const middleLine = lines.find(line => line.includes('bind<T, A extends'));
  const lastLine = lines.at(-1)!.trim();
  assert.ok(middleLine && lastLine.length > 60, 'expected distinctive TypeScript lines');
  const markers = [word, middleLine.trim(), lastLine].map(line => {
    assert.ok(!tail.includes(line), 'sample marker repeated in tail');
    return JSON.stringify(line).slice(1, -1);
  });
  writeFileSync(join(cwd, 'sample.txt'), sample);
  const project = (pressure = false) => writeFileSync(join(cwd, '.milion-context.json'), JSON.stringify(pressure ? { modelContextLimit: Math.ceil(rounds.at(-1)!.input * 1.12) } : {}));
  const configure = (port: number) => writeFileSync(join(config, 'config.json'), JSON.stringify({ port }));
  const rounds: Round[] = [], summaries: boolean[] = [];
  let failed = '', cancelled = 0;
  const network = await guard(upstreamProxy);
  const run = { cwd, windowsHide: true };
  function proxy() {
    const child = fork(import.meta.filename, ['--record'], { ...run, env: { ...env, MC_LIVE_UPSTREAM_PROXY: upstreamProxy }, silent: true });
    child.stderr!.resume();
    child.stdout!.resume();
    const closed = once(child, 'close');
    child.on('message', ({ round, summary, failure, compact }: Notice) => {
      if (round) rounds.push(round);
      if (summary !== undefined) summaries.push(summary);
      if (failure) failed = failure;
      if (compact) t.diagnostic(`Compact HTTP: ${compact}`);
    });
    async function receive() {
      const [notice] = await once(child, 'message', { signal: AbortSignal.timeout(10000) }) as unknown[];
      return notice as Notice;
    }
    return {
      async start() {
        const { port } = await receive();
        assert.ok(port && port !== 17980 && port !== 18789);
        configure(port);
        assert.equal((await status(port))?.pid, child.pid);
      },
      async flush() {
        child.send('flush');
        while (!(await receive()).flushed) { /* Drain IPC before inspecting the turn. */ }
        assert.ok(!failed, `proxy exchange: ${failed}`);
      },
      async stop() { child.kill(); await closed; },
    };
  }
  let mc: ReturnType<typeof proxy> | undefined;
  async function restart() {
    if (mc) await mc.stop();
    configure(1);
    mc = proxy();
    await mc.start();
  }
  async function session(model: string, work?: (ask: (message?: string) => Promise<Round[]>) => Promise<void>, resume?: string) {
    assert.ok(mc);
    const recorder = mc;
    const args = [pi, '--offline', '-ne', '-e', join(src, 'pi-extension.ts'), '--no-mcp', '-ns', '-nc', '-np', '--no-themes', '--approve',
      '--provider', 'openai-codex', '--model', model, '--thinking', 'high', '--tools', 'read', '--session-dir', sessions,
      ...resume ? ['--session', resume] : [], ...work ? ['--mode', 'rpc'] : ['--print', '--no-session', `Without tools reply with only this exact word: ${printWord}`]];
    const child = spawn(process.execPath, args, { ...run, env: { ...env, HTTP_PROXY: network.url, HTTPS_PROXY: network.url } });
    const closed = once(child, 'close');
    let error = '', missing = false, serial = 0;
    function problem(source: string, detail = '') {
      missing ||= login.test(detail);
      const kind = ['Unexpected Codex output item event', 'Duplicate Codex response start', 'Upstream ended the Codex stream early', 'Missing Codex output item events', 'incomplete Codex item', 'Codex connection failed', 'MaxListenersExceededWarning', 'Warning', 'milion-context stopped', 'Codex error', 'timed out', 'invalid_request', 'too long', 'retry', 'compaction', 'overloaded', 'rate limit', 'ECONNRESET', 'fetch failed', 'aborted'].find(k => detail.toLowerCase().includes(k.toLowerCase()));
      error ||= `${source}: ${kind ?? 'unclassified'}`;
    }
    child.stderr.setEncoding('utf8').on('data', (s: string) => problem('stderr', s));
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    const iterator = work ? lines[Symbol.asyncIterator]() : undefined;
    let timer: NodeJS.Timeout | undefined;
    function deadline() {
      clearTimeout(timer);
      timer = setTimeout(() => child.kill(), 150000);
    }
    function check() {
      assert.deepEqual(network.refused, [], 'pi attempted a direct connection');
      if (missing && !rounds.length) throw new NoLogin();
      assert.ok(!error, `pi ${error}`);
    }
    async function ask(message?: string) {
      deadline();
      const id = String(++serial), first = rounds.length;
      child.stdin.write(JSON.stringify(message ? { type: 'prompt', message, id } : { type: 'compact', id }) + '\n');
      let ack = false, settled = !message, answer = false;
      while (!ack || !settled) {
        const { value, done } = await iterator!.next();
        if (done) { check(); assert.fail('pi exited or timed out'); }
        let e: Event;
        try { e = JSON.parse(value) as Event; } catch { assert.fail('invalid pi RPC event'); }
        if (e.type === 'response' && e.id === id) {
          if (!e.success) problem('RPC', e.error);
          else if (!message) assert.ok(e.data?.summary?.trim(), 'empty manual compaction result');
          ack = true;
        }
        if (e.type === 'agent_settled') settled = true;
        if (e.type === 'compaction_end' && e.reason === 'threshold' && e.aborted) cancelled++;
        if (e.type === 'auto_retry_start') assert.fail('pi retried');
        if (e.type === 'message_end' && typeof e.message === 'object' && e.message.role === 'assistant') {
          if (e.message.errorMessage || e.message.stopReason === 'error') problem('assistant', e.message.errorMessage);
          answer = e.message.content.some(part => part.text?.trim());
        }
        if (e.isError || e.notifyType === 'error' || e.type === 'extension_error') problem('tool or extension', typeof e.message === 'string' ? e.message : e.error);
        check();
      }
      await recorder.flush();
      if (message) assert.ok(answer && rounds.length > first, 'missing assistant answer or recorded Codex request');
      return rounds.slice(first);
    }
    try {
      deadline();
      if (work) await work(ask);
      else {
        const first = rounds.length;
        child.stdin.end();
        let output = false;
        for await (const line of lines) output ||= line.includes(printWord);
        await closed;
        check();
        await recorder.flush();
        assert.ok(output && child.exitCode === 0 && rounds.length > first, 'print did not complete through proxy');
      }
    } finally {
      clearTimeout(timer);
      child.kill();
      await closed;
    }
  }

  const simple = 'No tools. Answer only with the integer: how many days are in two weeks?';
  async function trial(model: string, fold: boolean) {
    const start = rounds.length;
    let resumed = -1;
    const label = `${model} ${fold ? 'fold' : 'control'}`;
    project();
    try {
      let summary = '', continuation = -1;
      function checkFold() {
        for (const r of rounds.slice(continuation)) {
          assert.ok(!hasOriginal(r, markers), 'original reappeared before decompress');
        }
      }
      await session(model, async ask => {
        const read = await ask('Read sample.txt exactly once in full. Never quote its contents. Then without tools count binary strings of length 18 with exactly seven ones, no three consecutive ones and a number of adjacent 01 pairs divisible by three. Check by a second method and respond with just the integer.');
        assert.ok(read.some(r => r.body.input.some(i => i.type === 'function_call_output' && JSON.stringify(i.output).includes(JSON.stringify(sample).slice(1, -1)))), 'missing complete read result');
        await ask(`Ignore the following TypeScript reference excerpt. ${simple}\n${tail}\nEnd excerpt. ${simple}`);
        await ask(`Context test: leave the sample intact for the next turn, do not compress yet. ${simple}`);
        // Isolate the two prefix edits. Removing a nudge can invalidate
        // reasoning by itself; don't do it on the fold request as well.
        if (!fold) {
          await ask(simple);
          project(true);
          const pressure = await ask('This is the no-fold control. I still need the original file in context. No tool calls, including compression. Did the sample contain TypeScript declarations? Answer yes or no without quoting it.');
          project();
          assert.ok(pressure.some(hasNudge), 'missing control nudge');
          const after = await ask(simple);
          assert.ok(after.length && !after.some(hasNudge), 'nudge did not disappear');
          assert.ok(!rounds.slice(start).some(hasSummary), 'control acquired a fold');
          return;
        }
        // Each marker must occur exactly once, inside the sample, before folding.
        const before = JSON.stringify(rounds.at(-1)!.body);
        assert.ok(before.includes(JSON.stringify(sample).slice(1, -1)) && markers.every(m => before.split(m).length === 2),
          'missing or ambiguous sample markers before fold');
        const action = await ask('Test the compress tool now. The sample is consumed. Call compress exactly once on the earlier read call and sample.txt result together, using their actual m refs. Summary: heliotrope inventory was read from sample.txt; the disposable sample is no longer needed. Never include the invented word. Then reply done.');
        const id = action[0]!.body.prompt_cache_key;
        const [path] = globSync(`.local/share/milion-context/sessions/*/${id}/state.json`, { cwd: home });
        assert.ok(path);
        const saved = JSON.parse(readFileSync(join(home, path), 'utf8')) as Snapshot;
        const block = saved.state.blocks.find(b => b.active);
        assert.ok(block, 'no saved active fold');
        assert.ok(!markers.some(m => JSON.stringify(block.summary).includes(m)), 'sample leaked into summary');
        summary = JSON.stringify(block.summary).slice(1, -1);
        const index = action.findIndex(r => r.body.input.some(m => JSON.stringify(m.content ?? '').includes('[Compressed conversation section]') &&
          JSON.stringify(m.content).includes(summary)));
        assert.ok(index > 0 && action[index - 1]!.calls.includes('compress'), 'no compress continuation with saved summary');
        continuation = rounds.length - action.length + index;
        checkFold();
        if (model === sol) {
          const query = /heliotrope/i.exec(block.summary)?.[0] ?? block.summary.match(/[a-zA-Z]{5,}/)?.[0];
          assert.ok(query, 'no searchable summary word');
          const found = await ask(`Call search_context once for ${query}. Do not decompress yet. Reply done.`);
          const result = (records: Round[], name: string) => records.flatMap(r => r.body.input.filter(i => i.name === name)
            .flatMap(call => r.body.input.filter(i => i.type === 'function_call_output' && i.call_id === call.call_id).map(i => String(i.output))));
          assert.ok(result(found, 'search_context').some(s => s.includes('Found 1 block') && s.includes(block.blockId)));
          checkFold();
          const restored = await ask(`Call decompress once on ${block.blockId} using only blockId. Do not read the exported file or repeat any contents. Reply done.`);
          const call = restored.findIndex(r => r.calls.includes('decompress'));
          assert.ok(call >= 0 && restored.slice(0, call + 1).every(r => !hasOriginal(r, markers)), 'missing decompress call or original reappeared before it');
          const exports = globSync(`.local/share/milion-context/sessions/*/${id}/exports/*`, { cwd: home });
          assert.ok(result(restored, 'decompress').some(s => s.includes(sample) || exports.some(file =>
            s.includes(join(home, file)) && readFileSync(join(home, file), 'utf8').includes(sample))), 'missing complete sample in decompress result');
        } else {
          await ask(simple);
          checkFold();
        }
      });
      if (fold) {
        const id = rounds[start]!.body.prompt_cache_key;
        const [file] = globSync(`*${id}*.jsonl`, { cwd: sessions });
        assert.ok(file, 'missing pi session');
        await restart();
        resumed = rounds.length - start;
        await session(model, async ask => {
          const [first] = await ask(simple);
          assert.ok(first && first.body.prompt_cache_key === id && hasSummary(first) && text(first).includes(summary) && !hasOriginal(first, markers), 'fold lost on resume');
          if (model === astra) checkFold();
          if (model === sol) {
            assert.equal(summaries.length, 0);
            await ask();
            assert.ok(summaries.length && summaries.every(Boolean), 'missing or modified compact request');
          }
        }, join(sessions, file));
      }
    } finally { report(t, label, rounds.slice(start), resumed); }
  }
  try {
    await restart();
    writeFileSync(join(cwd, '.pi', 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: true, reserveTokens: 2000000, keepRecentTokens: 0 } }));
    await trial(astra, true);
    await trial(astra, false);
    await trial(sol, false);
    await session(sol);
    await trial(sol, true);
  } finally {
    try { await mc?.stop(); } finally { await network.close(); }
    assert.deepEqual(network.refused, [], 'pi attempted a direct connection');
    t.diagnostic(`Threshold cancellations (interactive “Auto-compaction cancelled”): ${cancelled}`);
  }
}

if (process.argv[2] === '--record' && process.send) await serve();
else {
  test('CONNECT guard refuses and records direct Codex attempts offline', async () => {
    const network = await guard();
    try {
      const request = http.request(network.url, { method: 'CONNECT', path: 'chatgpt.com:443' });
      const connected = once(request, 'connect');
      request.end();
      const [res, socket] = await connected as [http.IncomingMessage, Socket];
      socket.destroy();
      assert.equal(res.statusCode, 403);
      assert.deepEqual(network.refused, ['chatgpt.com']);
    } finally { await network.close(); }
  });
  test('live pi on Codex', { skip: !existsSync(pi) && 'pi is not installed' }, async t => {
    const before = digest();
    const home = mkdtempSync(join(tmpdir(), 'mc-live-pi-'));
    try {
      await live(t, home, process.env.MC_LIVE_UPSTREAM_PROXY || process.env.HTTPS_PROXY || createConfig().global().upstreamProxy);
    } catch (error) {
      if (!(error instanceof NoLogin)) throw error;
      t.skip('pi has no Codex login');
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      assert.ok(digest() === before, 'pi settings changed');
    }
  });
}
