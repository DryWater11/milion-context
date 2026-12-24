import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { text as readText } from 'node:stream/consumers';
import { text, type Conversation, type Features, type Message, type Turn } from './replay-cases.ts';

type Block = Record<string, unknown>;
export type Body = Record<string, unknown>;
const model = 'claude-sonnet-4-6';
const cache_control = { type: 'ephemeral', ttl: '1h' };
export const fixtures = new URL('./fixtures/replay/', import.meta.url);

// Wall clock at ingest varies. Keep the attribute, refs, token counts and
// every ID (the harness and fake model supply deterministic IDs).
export function normalize(value: string) {
  // Tags can also start lines in restored messages. Don't rewrite the
  // literal example embedded mid-sentence in the system prompt.
  // Fold receipts also timestamp the commit and endpoints; status gives
  // the session start minute.
  return value
    .replace(/^(<acp [^>]* time=")\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(">m\d+<\/acp>)/gm, '$1TIME$2')
    .replace(/(?<=folded at |full summary \d+ch \[| – )\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'TIME')
    .replace(/^init: \d\d:\d\d —/m, 'init: TIME —')
    // Only the recorder's temporary home varies in the retrieval receipt.
    .replace(/(<acp-retrieved-file ref="m\d+" path=")[^"]*?mc-replay-\w{6}[\\/]/, '$1<TEMP>/');
}

export async function listen(server: http.Server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string' && address.port !== 18789);
  return new URL(`http://127.0.0.1:${address.port}`);
}

function stream(blocks: Block[], input_tokens: number, serial: number) {
  const events: Block[] = [{ type: 'message_start', message: { id: `msg_${serial}`, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens, output_tokens: 1 } } }];
  blocks.forEach((block, index) => {
    const [content_block, delta] = block.type === 'tool_use'
      ? [{ ...block, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }]
      : block.type === 'thinking'
        ? [{ ...block, signature: '' }, { type: 'signature_delta', signature: block.signature }]
        : [text(''), { type: 'text_delta', text: block.text }];
    events.push({ type: 'content_block_start', index, content_block }, { type: 'content_block_delta', index, delta },
      { type: 'content_block_stop', index });
  });
  const stop_reason = blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  events.push({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 12 } }, { type: 'message_stop' });
  return events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

// Reassemble the actual reply, not the script: hidden calls, injected markers
// and joined rounds all affect what the harness sends back on the next turn.
function assistant(sse: string): Message {
  const content: Block[] = [];
  // Each open block has its own tool-input buffer, even if deltas interleave.
  const open = new Map<number, string>();
  let stopped = false;
  for (const line of sse.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const event = JSON.parse(line.slice(5)) as Block;
    assert(!stopped, 'event after message_stop');
    const index = event.index;
    if (event.type === 'content_block_start') {
      assert.equal(index, content.length, 'out-of-order content block start');
      open.set(content.length, '');
      content.push(event.content_block as Block);
    } else if (event.type === 'content_block_delta' || event.type === 'content_block_stop') {
      assert(typeof index === 'number' && open.has(index), `no open block for ${line.slice(0, 100)}`);
      const block = content[index]!;
      const partial = open.get(index)!;
      if (event.type === 'content_block_stop') {
        if (partial) block.input = JSON.parse(partial) as unknown;
        open.delete(index);
        continue;
      }
      const delta = event.delta as Block;
      if (delta.type === 'input_json_delta') open.set(index, partial + String(delta.partial_json));
      for (const field of ['text', 'thinking', 'signature']) {
        if (typeof delta[field] === 'string') block[field] = ((block[field] as string | undefined) ?? '') + delta[field];
      }
    } else if (event.type === 'message_stop') {
      assert.equal(open.size, 0, 'unclosed content blocks at message_stop');
      stopped = true;
    }
    assert.notEqual(event.type, 'error', line);
  }
  assert(stopped, sse.slice(-500));
  return { role: 'assistant', content };
}

async function send(url: URL, session: string, lane: Turn['lane'], history: Message[]) {
  for (const [i, message] of history.entries()) {
    if (message.role !== 'user') continue;
    const previous = history[i - 1];
    const calls = new Set(previous?.role === 'assistant'
      ? previous.content.filter(b => b.type === 'tool_use').map(b => b.id) : []);
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        assert(typeof block.tool_use_id === 'string' && calls.delete(block.tool_use_id),
          `no matching tool_use before messages[${i}] for ${String(block.tool_use_id)}`);
      }
    }
  }
  const user_id = JSON.stringify({ device_id: 'a'.repeat(64), account_uuid: '', session_id: session });
  const req = http.request(new URL('/v1/messages?beta=true', url), { method: 'POST', agent: false, signal: AbortSignal.timeout(8000), headers: {
    'content-type': 'application/json', authorization: 'Bearer invented', 'user-agent': 'claude-cli/2.1.100 (external, cli)',
    'anthropic-version': '2023-06-01', 'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14',
    'x-claude-code-session-id': session, 'x-claude-code-request-class': lane ?? 'main',
    ...(lane === 'subagent' && { 'x-claude-code-agent-id': 'agent-inventory' }),
  } });
  const messages = structuredClone(history);
  for (const message of messages.slice(-2)) message.content.at(-1)!.cache_control = cache_control;
  req.end(JSON.stringify({ model, messages, metadata: { user_id }, max_tokens: 4096, stream: true, safeguards: [],
    system: [text('Inventory assistant.'), { ...text('Check manifests.'), cache_control }, { ...text('Use the ledger.'), cache_control }],
    tools: [{ name: 'Bash', description: 'Run a command.', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }],
    thinking: { type: 'adaptive', display: 'omitted' }, context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
    output_config: { effort: 'medium' },
  }));
  const [res] = await once(req, 'response') as [http.IncomingMessage];
  const raw = await readText(res);
  assert.equal(res.statusCode, 200, raw.slice(-500));
  return assistant(raw);
}

interface ProxyHandle { url: URL; close(): Promise<void> }
export async function driver(
  start: (upstream: URL, features: Features) => Promise<ProxyHandle>,
  missingContinuation: Record<string, { turn: number; step: number }> = {},
) {
  let seen: Body[] = [];
  let rounds: Block[][] = [];
  let usage = 0;
  const fake = http.createServer((req, res) => {
    void readText(req).then(raw => {
      seen.push(JSON.parse(raw) as Body);
      const reply = rounds.shift();
      if (!reply) return res.writeHead(400).end('unexpected round');
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream(reply, usage, seen.length));
    });
  });
  const upstream = await listen(fake);
  const stop = () => { fake.close(); fake.closeAllConnections(); };
  let proxy: ProxyHandle | undefined;
  let active: Features | undefined;
  return {
    async play(script: Conversation, index: number) {
      seen = [];
      const history: Message[] = [{ role: 'user', content: [text(`Warehouse ${script.name}.`), text('Start inventory.')] },
        { role: 'system', content: [text('Local ledger available.')] }, ...script.history ?? []];
      const exception = missingContinuation[script.name];
      if (exception) assert(script.turns[exception.turn - 1], `stale round exception for ${script.name}`);
      for (const [i, turn] of script.turns.entries()) {
        if (!proxy || turn.restart || active !== script.features) {
          await proxy?.close();
          active = script.features;
          proxy = await start(upstream, active ?? {});
        }
        const session = `00000000-1234-4123-8123-${String(index * 2 + Number(!!turn.fork)).padStart(12, '0')}`;
        const branch = turn.fork || turn.lane === 'subagent' ? structuredClone(history) : history;
        if (branch.length === 2) branch[0]!.content.push(...turn.user);
        else branch.push({ role: 'user', content: turn.user });
        rounds = [...turn.rounds];
        usage = turn.usage ?? 18000;
        branch.push(await send(proxy.url, session, turn.lane, branch));
        const label = `${script.name} turn ${i + 1}`;
        if (exception?.turn === i + 1) {
          assert(rounds.length, `remove the step ${exception.step} round exception for ${label}`);
          assert.equal(rounds.length, 1, `${label}: expected only the final continuation to be missing`);
          break; // Later turns depend on the reply we never received.
        }
        assert.equal(rounds.length, 0, `${label}: unused scripted rounds`);
      }
      return seen;
    },
    async close() { try { await proxy?.close(); } finally { stop(); } },
  };
}
