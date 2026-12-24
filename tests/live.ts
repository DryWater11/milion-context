import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { tempRoot } from './temp.ts';
import { createProxy, type Completion } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import type { Body } from '../src/engine/host.ts';

interface Event {
  type: string;
  subtype?: string;
  permissionMode?: string;
  parent_tool_use_id?: string | null;
  message?: { content: {
    type: string;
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

async function session(address: string, kind: 'read' | 'agent' | 'auto' | 'compress', diagnostics: string[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'mc-live-'));
  try {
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
    const settings = { env: { ANTHROPIC_BASE_URL: address, CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1' } };
    const child = spawn('claude', ['-p', prompt, '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--setting-sources', 'project', '--strict-mcp-config',
      '--no-session-persistence', '--model', 'sonnet', '--settings', JSON.stringify(settings), ...options],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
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
    }, kind === 'compress' ? 90_000 : 180_000);
    await once(child, 'close').finally(() => clearTimeout(timeout));
    diagnostics.push(`${kind}: ${stderr}`);
    assert.ok(!timedOut, `${kind} timed out`);
    assert.equal(child.signalCode, null, `${kind} killed by ${child.signalCode}`);
    const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as Event);
    const result = events.find(e => e.type === 'result');
    diagnostics.push(result?.result || result?.errors?.join('\n') || 'No result');
    assert.equal(child.exitCode, 0);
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
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('live Claude Code through mc serve', async t => {
  const proxy = process.env.MC_LIVE_UPSTREAM_PROXY;
  const home = tempRoot(t);
  const mc = spawn(process.execPath, ['src/cli.ts', 'serve', '--port', '0',
    ...(proxy ? ['--upstream-proxy', proxy] : [])], { env: { ...env, HOME: home, USERPROFILE: home } });
  const closed = once(mc, 'close');
  const diagnostics: string[] = [];
  const log: string[] = [];
  createInterface({ input: mc.stdout }).on('line', line => log.push(line));
  const parse = (line: string) => JSON.parse(line) as Completion;
  const startup = setTimeout(() => mc.kill(), 10_000);
  try {
    try {
      const lines = createInterface({ input: mc.stderr });
      const { value } = await lines[Symbol.asyncIterator]().next();
      clearTimeout(startup);
      const address = /^Listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(String(value))?.[1];
      assert.ok(address, String(value));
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
      clearTimeout(startup);
      mc.kill();
      await closed;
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
  const mc = createProxy(recorded, info => log.push(info), message => diagnostics.push(message), tempRoot(t));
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
