import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { createProxy, type Completion } from '../src/proxy.ts';
import { tempRoot } from './temp.ts';
import { createUpstream } from '../src/upstream.ts';

type Json = Record<string, unknown>;
interface Message { role: string; content: string | Json[] }
interface Body extends Json { messages: Message[]; tools: { name: string }[]; system: Json[] }
type Reply = (res: http.ServerResponse, body: Body) => void;

const events = (...list: Json[]) => list.map(e => `event: ${e.type as string}\ndata: ${JSON.stringify(e)}\n\n`).join('');

/** A streamed reply; each block is [start, ...deltas]. */
function stream(blocks: Json[][], stop: string, extra: Json = {}): string {
  return events(
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 7, cache_read_input_tokens: 100, output_tokens: 1 } } },
    ...blocks.flatMap(([start, ...deltas], index) => [
      { type: 'content_block_start', index, content_block: start },
      ...deltas.map(delta => ({ type: 'content_block_delta', index, delta })),
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 9 }, ...extra },
    { type: 'message_stop' },
  );
}
/** Closes a moment after the last event, as the real API does. */
const sse = (body: string): Reply => res => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(body);
  setTimeout(() => res.end(), 20);
};
const textBlock = (value: string) => [{ type: 'text', text: '' }, { type: 'text_delta', text: value }];
const thinking = (signature: string) => [{ type: 'thinking', thinking: '', signature: '' }, { type: 'signature_delta', signature }];
const call = (id: string, name: string, input: unknown) => {
  const args = typeof input === 'string' ? input : JSON.stringify(input);
  return [{ type: 'tool_use', id, name, input: {} },
    ...[args.slice(0, 9), args.slice(9)].map(partial_json => ({ type: 'input_json_delta', partial_json }))];
};
const fold = { content: 'm00002–m00003 Old work\nThe SUMMARY: the user asked for old work and the assistant finished all of it in src/old.ts.' };

const old = 'old words here '.repeat(4000);
// The kernel always keeps the first user message, so the old part starts after it.
const history: Message[] = [
  { role: 'user', content: [{ type: 'text', text: 'start' }] },
  { role: 'assistant', content: [{ type: 'text', text: old }] },
  { role: 'user', content: [{ type: 'text', text: old }] },
  ...Array.from({ length: 6 }, (_, i) => ({
    role: i % 2 ? 'user' : 'assistant', content: [{ type: 'text', text: `recent ${i} ${'new words '.repeat(1500)}` }],
  })),
];
const request = {
  model: 'm', max_tokens: 100, stream: true, safeguards: [{ type: 'x' }], future_field: { a: 1 },
  system: [{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral' } }],
  tools: [{ name: 'Bash', input_schema: { type: 'object' } }], messages: history,
};

async function setup(t: TestContext, replies: Reply[]) {
  const seen: Body[] = [];
  const raw: { body: string; encoding: unknown }[] = [];
  const listen = async (server: http.Server) => {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  };
  const base = await listen(http.createServer((req, res) => void (async () => {
    const sent = await text(req);
    raw.push({ body: sent, encoding: req.headers['accept-encoding'] });
    const body = JSON.parse(sent) as Body;
    seen.push(body);
    replies.shift()!(res, body);
  })()));
  const upstream = createUpstream(base);
  t.after(upstream.destroy);
  const logs: Completion[] = [];
  const warnings: string[] = [];
  const url = await listen(createProxy(upstream, info => logs.push(info), message => warnings.push(message), tempRoot(t)));
  async function send(body: unknown = request, headers: http.OutgoingHttpHeaders = {}) {
    const req = http.request(new URL('/v1/messages', url), { agent: false, method: 'POST', headers: {
      'x-claude-code-request-class': 'main', 'x-claude-code-session-id': 's1', 'accept-encoding': 'gzip', ...headers,
    } });
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
    const [res] = await once(req, 'response') as [http.IncomingMessage];
    const raw = await text(res);
    for (const sent of seen) assert.equal(sent.messages.findLast(m => m.role !== 'system')?.role, 'user');
    const frames = raw.split('\n\n').filter(Boolean).map(e => JSON.parse(e.split('data: ')[1] ?? e) as Json);
    return { status: res.statusCode, headers: res.headers, raw, frames };
  }
  return { send, seen, raw, logs, warnings };
}

const flat = (body: Body) => JSON.stringify(body.messages);

test('a 400 on a nudged request holds nudges until a success without usage', async t => {
  const ok: Reply = res => res.end(JSON.stringify({ content: [], stop_reason: 'end_turn' }));
  const reject: Reply = res => { res.writeHead(400).end('{}'); };
  // Warm the session to pressure, then reject the first nudged request.
  const { send, seen } = await setup(t, [ok, ok, reject, ok, ok]);
  const body = { ...request, stream: false, messages: Array.from({ length: 49 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(4500) + i,
  })) };
  for (const status of [200, 200, 400, 200, 200]) assert.equal((await send(body)).status, status);
  assert.deepEqual(seen.map(b => flat(b).includes('ACP marker integrity')), [false, false, true, false, true]);
});

test('a 400 in a later tool round does not reject the initial nudge', async t => {
  const ok: Reply = res => res.end(JSON.stringify({ content: [], stop_reason: 'end_turn', usage: { input_tokens: 249_000 } }));
  const tool: Reply = res => res.end(JSON.stringify({ stop_reason: 'tool_use', usage: { input_tokens: 249_000 },
    content: [{ type: 'tool_use', id: 'bad', name: 'compress', input: {} }] }));
  const { send, seen } = await setup(t, [ok, tool, res => res.writeHead(400).end('{}'), ok]);
  const body = { ...request, stream: false, messages: Array.from({ length: 21 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: 'new words '.repeat(1500) + i,
  })) };
  for (const status of [200, 400, 200]) assert.equal((await send(body)).status, status);
  assert.deepEqual(seen.map(b => flat(b).includes('ACP marker integrity')), [false, true, false, true]);
});

test('a compress call is answered inside one joined stream', async t => {
  const safeguards = { safeguard_results: [{ tool_use_id: 'toolu_bash', verdict: 'allow' }] };
  const { send, seen, raw: sent, logs } = await setup(t, [
    sse(stream([thinking('SIG1'), textBlock('First.'), call('toolu_own', 'compress', fold)], 'tool_use')),
    sse(stream([thinking('SIG2'), call('toolu_bash', 'Bash', { command: 'ls' })], 'tool_use', safeguards)),
    sse(stream([textBlock('Done.')], 'end_turn')),
  ]);
  const { frames, raw } = await send();
  assert.deepEqual(sent.map(r => r.encoding), ['identity', 'identity']);

  assert.deepEqual(seen[0]!.tools.map(tool => tool.name), ['Bash', 'compress', 'decompress', 'search_context', 'acp_status']);
  assert.deepEqual(seen[0]!.system[0], request.system[0]);
  assert.deepEqual([seen[0]!.safeguards, seen[0]!.future_field], [request.safeguards, request.future_field]);
  assert.ok(flat(seen[0]!).includes('old words'));

  assert.ok(!flat(seen[1]!).includes('old words') && flat(seen[1]!).includes('SUMMARY'));
  assert.deepEqual([seen[1]!.system, seen[1]!.tools, seen[1]!.safeguards], [seen[0]!.system, seen[0]!.tools, seen[0]!.safeguards]);
  const [assistant, result] = seen[1]!.messages.slice(-2) as { content: Json[] }[];
  assert.ok(assistant!.content.some(b => b.type === 'thinking' && b.signature === 'SIG1'));
  assert.deepEqual(assistant!.content.find(b => b.type === 'tool_use')!.input, fold);
  assert.equal(result!.content[0]!.tool_use_id, 'toolu_own');
  assert.match(JSON.stringify(result), /\[Compressed m00002–m00003 → 1 block/);

  assert.ok(!raw.includes('toolu_own') && !raw.includes('SUMMARY'));
  const starts = frames.filter(f => f.type === 'content_block_start');
  assert.deepEqual(starts.map(f => [f.index, (f.content_block as Json).type]), [[0, 'thinking'], [1, 'text'], [2, 'text'], [3, 'thinking'], [4, 'tool_use']]);
  assert.match(raw, /📦 \[ACP\] Compressed m00002–m00003/);
  assert.equal((starts[4]!.content_block as Json).id, 'toolu_bash');
  assert.ok(raw.includes('SIG1') && raw.includes('SIG2'));
  assert.equal(frames.filter(f => f.type === 'message_start').length, 1);
  const terminal = frames.filter(f => f.type === 'message_delta');
  assert.equal(terminal.length, 1);
  assert.deepEqual(terminal[0]!.safeguard_results, safeguards.safeguard_results);
  assert.equal((terminal[0]!.delta as Json).stop_reason, 'tool_use');
  assert.equal((terminal[0]!.usage as Json).cache_read_input_tokens, 100);
  assert.equal(frames.at(-1)!.type, 'message_stop');

  // The harness still sends its full history; the fold stays.
  await send();
  assert.ok(!flat(seen[2]!).includes('old words') && flat(seen[2]!).includes('SUMMARY'));
  assert.deepEqual(logs.map(l => [l.outcome, l.rounds, l.blocks]), [['complete', 2, 1], ['complete', 1, 1]]);
});

test('a reply starts with its context size, and its end replaces that after a fold', async t => {
  const reply = (block: Json[], stop: string, usage: Json) => events(
    { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [], usage: { ...usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block[0]! },
    ...block.slice(1).map(delta => ({ type: 'content_block_delta', index: 0, delta })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  );
  const { send } = await setup(t, [
    sse(reply(call('c', 'compress', fold), 'tool_use', { input_tokens: 3, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 97 })),
    sse(reply(textBlock('ok'), 'end_turn', { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 40_000 })),
  ]);
  const { frames } = await send();
  // Claude Code keeps every start count that the end does not replace with a value above 0.
  assert.deepEqual((frames.find(f => f.type === 'message_start')!.message as Json).usage, { input_tokens: 100_100, output_tokens: 0 });
  assert.deepEqual(frames.find(f => f.type === 'message_delta')!.usage,
    { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 40_000, output_tokens: 9 });
});

test('sessions and subagents do not share compression', async t => {
  const done = sse(stream([textBlock('ok')], 'end_turn'));
  const { send, seen } = await setup(t, [sse(stream([call('c', 'compress', fold)], 'tool_use')), done, done, done]);
  await send();
  await send(request, { 'x-claude-code-agent-id': 'a1', 'x-claude-code-request-class': 'subagent' });
  await send(request, { 'x-claude-code-session-id': 's2' });
  assert.ok(!flat(seen[1]!).includes('old words'));
  assert.ok(flat(seen[2]!).includes('old words') && flat(seen[3]!).includes('old words'));
});

test('a compress call beside a harness call runs without another round', async t => {
  const { send, seen, logs } = await setup(t, [
    sse(stream([call('c', 'compress', fold), call('b', 'Bash', { command: 'ls' })], 'tool_use')),
    sse(stream([textBlock('ok')], 'end_turn')),
  ]);
  const { raw, frames } = await send();
  assert.equal(seen.length, 1);
  assert.match(raw, /📦 \[ACP\] Compressed/);
  assert.deepEqual(frames.filter(f => f.type === 'content_block_start').map(f => [f.index, (f.content_block as Json).type]), [[0, 'text'], [1, 'tool_use']]);
  await send();
  assert.ok(!flat(seen[1]!).includes('old words'));
  assert.equal(logs[0]!.blocks, 1);
});

test('mixed failures and successes replay as call pairs, with only markers reaching the harness', async t => {
  const names = ['decompress', 'search_context', 'acp_status'];
  const { send, seen } = await setup(t, [
    sse(stream(names.map(name => call(`id_${name}`, name, {})), 'tool_use')),
    sse(stream([textBlock('Done.')], 'end_turn')),
  ]);
  const { raw } = await send();
  const results = seen[1]!.messages.flatMap(m => typeof m.content === 'string' ? [] : m.content.filter(b => b.type === 'tool_result'));
  assert.match(raw, /❌ \[ACP\] decompress FAILED.*❌ \[ACP\] search_context FAILED.*📊 \[ACP\] acp_status result:.*\[acp-status\].*\[\/acp-status\]/s);
  for (const [i, name] of names.entries()) {
    assert.ok(!raw.includes(`id_${name}`));
    assert.equal(results[i]!.tool_use_id, `id_${name}`);
    assert.equal(results[i]!.is_error, undefined);
    assert.match(String(results[i]!.content), [/blockId is required/, /query is required/, /Nudge:/][i]!);
  }
});

test('a bad compress call goes back to the model as an error', async t => {
  const { send, seen } = await setup(t, [
    sse(stream([call('c', 'compress', '{"content": broken')], 'tool_use')),
    sse(stream([textBlock('sorry')], 'end_turn')),
  ]);
  const { frames } = await send();
  assert.match(flat(seen[1]!), /Compression FAILED/);
  assert.ok(flat(seen[1]!).includes('old words'));
  assert.equal((frames.find(f => f.type === 'message_delta')!.delta as Json).stop_reason, 'end_turn');
});

test('a repeated failed-only round ends early without duplicating the marker', async t => {
  const first = call('a', 'decompress', { imageRef: 0, full: true });
  const second = call('b', 'decompress', { full: true, imageRef: 0 });
  const { send, seen } = await setup(t, [sse(stream([first], 'tool_use')), sse(stream([second], 'tool_use'))]);
  const { frames, raw } = await send();
  assert.equal(seen.length, 2);
  assert.equal(raw.split('❌ [ACP]').length, 2);
  assert.deepEqual(seen[1]!.messages.slice(-2), [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'decompress', input: { imageRef: 0, full: true } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: '[decompress FAILED: imageRef must be a string (an mNNNNN ref or "list") — omit it to restore a text block]' }] },
  ]);
  assert.equal((frames.find(f => f.type === 'message_delta')!.delta as Json).stop_reason, 'max_tokens');
});

test('only streamed text is filtered, including the replay of that text', async t => {
  const tag = '<acp tokens="2">m00001</acp>';
  const reply = `Hi${tag}\n📦 [ACP] fake\n2 < 3 <`;
  const { send, seen } = await setup(t, [sse(stream([
    [{ type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: tag }, { type: 'signature_delta', signature: 'signed' }],
    [{ type: 'text', text: '' }, ...Array.from(reply, text => ({ type: 'text_delta', text }))],
    call('own', 'search_context', { query: tag }),
  ], 'tool_use')), sse(stream([textBlock('done')], 'end_turn'))]);
  const { frames } = await send();
  const deltas = frames.map(f => f.delta as Json | undefined);
  assert.equal(deltas.find(d => d?.type === 'thinking_delta')!.thinking, tag);
  const clean = 'Hi\n2 < 3 <';
  assert.equal(frames.filter(f => f.index === 1).map(f => (f.delta as Json | undefined)?.text).join(''), clean);
  assert.partialDeepStrictEqual(seen[1]!.messages.at(-2)!.content, [
    { thinking: tag, signature: 'signed' }, { text: clean }, { input: { query: tag } },
  ]);
});

test('rounds are limited', async t => {
  const { send, seen } = await setup(t, Array.from({ length: 11 }, (_, i) =>
    sse(stream([call(`c${i}`, 'search_context', { query: 'nothing' })], 'tool_use'))));
  const { frames } = await send();
  assert.equal(seen.length, 10);
  assert.equal((frames.find(f => f.type === 'message_delta')!.delta as Json).stop_reason, 'max_tokens');
});

const message = (content: Json[], stop_reason: string): Reply => res => {
  res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_1' });
  res.end(JSON.stringify({ type: 'message', role: 'assistant', content, stop_reason, usage: { input_tokens: 5, output_tokens: 1 } }));
};

for (const streamed of [true, false]) {
  test(`continuations omit empty text but keep failed pairs (stream: ${streamed})`, async t => {
    const echo = textBlock('<acp tokens="2">m00001</acp>');
    const empty = { type: 'text', text: '' };
    const bad = { imageRef: 0 };
    const search = { query: 'x' };
    const { send, seen } = await setup(t, streamed ? [
      sse(stream([echo, call('a', 'decompress', bad), call('b', 'search_context', search)], 'tool_use')),
      sse(stream([echo, call('c', 'decompress', bad)], 'tool_use')),
      sse(stream([textBlock('done')], 'end_turn')),
    ] : [
      message([empty, { type: 'tool_use', id: 'a', name: 'decompress', input: bad },
        { type: 'tool_use', id: 'b', name: 'search_context', input: search }], 'tool_use'),
      message([empty, { type: 'tool_use', id: 'c', name: 'decompress', input: bad }], 'tool_use'),
      message([{ type: 'text', text: 'done' }], 'end_turn'),
    ]);
    await send({ ...request, stream: streamed });
    assert.equal(seen.length, 3);
    for (const body of seen) for (const { content } of body.messages) {
      assert.ok(content.length);
      if (Array.isArray(content)) assert.ok(!content.some(b => b.type === 'text' && b.text === ''));
    }
    // Marker deduplication must not suppress the second call's receipt.
    assert.deepEqual(seen[2]!.messages.slice(0, -2), seen[1]!.messages);
    assert.partialDeepStrictEqual(seen[2]!.messages.slice(-2), [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c' }] },
    ]);
  });
}

test('an unstreamed reply is joined too', async t => {
  const { send, seen } = await setup(t, [
    message([{ type: 'text', text: 'One.' }, { type: 'tool_use', id: 'c', name: 'compress', input: fold }], 'tool_use'),
    message([{ type: 'text', text: 'Two.' }], 'end_turn'),
  ]);
  const { frames: [reply], headers } = await send({ ...request, stream: false });
  assert.equal(headers['request-id'], 'req_1');
  const texts = (reply!.content as Json[]).map(b => b.text);
  assert.deepEqual([texts[0], texts[2], texts.length], ['One.', 'Two.', 3]);
  assert.match(String(texts[1]), /^\n📦 \[ACP\] Compressed m00002–m00003 .*\n$/);
  assert.equal(reply!.stop_reason, 'end_turn');
  assert.ok(!flat(seen[1]!).includes('old words'));
});

test('a reply cut off inside a compress call ends there', async t => {
  const { send, seen, logs } = await setup(t, [sse(stream([textBlock('a'), call('c', 'compress', '{"content": "m00002')], 'max_tokens'))]);
  const { frames } = await send();
  assert.equal(seen.length, 1);
  assert.equal((frames.find(f => f.type === 'message_delta')!.delta as Json).stop_reason, 'max_tokens');
  assert.equal(logs[0]!.blocks, 0);
});

test('a reply with an unfinished block is an error', async t => {
  const broken = stream([textBlock('a')], 'end_turn').split('\n\n').filter(e => !e.includes('content_block_stop')).join('\n\n');
  const { send } = await setup(t, [sse(broken)]);
  const { frames } = await send();
  assert.equal(frames.at(-1)!.type, 'error');
  assert.ok(!frames.some(f => f.type === 'message_stop'));
});

test('a tool result without content is accepted', async t => {
  const { send, seen } = await setup(t, [sse(stream([textBlock('ok')], 'end_turn'))]);
  const { status } = await send({ ...request, messages: [
    { role: 'user', content: 'run it' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' }] },
  ] });
  assert.equal(status, 200);
  assert.ok(flat(seen[0]!).includes('"tool_use_id":"t"'));
});

test('an unstreamed error between rounds is JSON whatever upstream sent', async t => {
  const { send } = await setup(t, [
    res => res.end(JSON.stringify({ content: [{ type: 'tool_use', id: 'c', name: 'compress', input: fold }], stop_reason: 'tool_use' })),
    res => { res.writeHead(502, { 'content-type': 'text/html', 'retry-after': '3' }); res.end('<html>'); },
  ]);
  const { status, headers, frames: [reply] } = await send({ ...request, stream: false });
  assert.deepEqual([status, headers['content-type'], headers['retry-after'], reply!.type], [502, 'application/json', '3', 'error']);
});

test('auxiliary, unlabelled, Threads and global-scope requests are forwarded byte for byte', async t => {
  const echo: Reply = (res, body) => res.end(JSON.stringify(body));
  const bodies = {
    auxiliary: [request, { 'x-claude-code-request-class': 'auxiliary' }],
    thread: [{ ...request, thread: { type: 'continue' } }, {}],
    global: [{ ...request, system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral', scope: 'global' } }] }, {}],
  } as const;
  const { send, raw, warnings, logs } = await setup(t, Object.values(bodies).map(() => echo));
  for (const [body, headers] of Object.values(bodies)) await send(JSON.stringify(body, null, 1), headers);
  assert.deepEqual(raw, Object.values(bodies).map(([body]) => ({ body: JSON.stringify(body, null, 1), encoding: 'gzip' })));
  assert.equal(warnings.length, 2);
  assert.ok(logs.every(l => l.rounds === undefined));
});

test('upstream errors: before the reply unchanged, between rounds as an error event', async t => {
  const error: Reply = res => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end('{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}');
  };
  const { send } = await setup(t, [error, sse(stream([call('c', 'compress', fold)], 'tool_use')), error]);
  const first = await send();
  assert.equal(first.status, 429);
  assert.match(first.raw, /^\{"type":"error"/);
  const { frames } = await send();
  assert.deepEqual(frames.at(-1), { type: 'error', error: { type: 'rate_limit_error', message: 'slow' } });
});

test('an error event inside the stream reaches the harness and ends the reply', async t => {
  const error = { type: 'error', error: { type: 'overloaded_error', message: 'busy' } };
  const { send, logs } = await setup(t, [sse(events({ type: 'message_start', message: {} }, error))]);
  const { frames } = await send();
  assert.deepEqual(frames.at(-1), error);
  assert.equal(logs[0]!.outcome, 'complete');
});

test('a body the engine cannot read stops the request', async t => {
  const { send, seen, logs } = await setup(t, []);
  const { status, raw } = await send('{"messages": 5');
  assert.equal(status, 409);
  assert.match(raw, /invalid_request_error.*milion-context stopped this request/);
  assert.equal(seen.length, 0);
  assert.equal(logs[0]!.outcome, 'stopped');
});

// 12 tool results of about 6500 tokens each: far below the limit in tokens, above it in characters.
const words = 'alpha beta gamma delta river stone cloud paper light north'.split(' ');
const longText = (n: number) => Array.from({ length: 6500 }, (_, i) => words[(i * 7 + n * 3 + (i >> 3)) % 10]).join(' ');
const toolHistory: Message[] = [{ role: 'user', content: 'start' }, ...Array.from({ length: 12 }, (_, i): Message[] => [
  { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: longText(i) }] },
]).flat()];
const measured = (input_tokens: number): Reply => res => res.end(JSON.stringify({ content: [], stop_reason: 'end_turn', usage: { input_tokens, output_tokens: 1 } }));
const cuts = (body: Body) => flat(body).split('[truncated for context space]').length - 1;

test('a retry after a lost reply does not cut tool results on an estimate', async t => {
  const { send, seen } = await setup(t, [measured(90_000), res => res.destroy(), measured(90_000), measured(90_000)]);
  const body = { ...request, stream: false, messages: toolHistory };
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await send(body)).status);
  assert.deepEqual(statuses, [200, 502, 200, 200]);
  assert.deepEqual(seen.map(cuts), [0, 0, 0, 0]);
});

test('a context measured as nearly full is still cut, and stays cut after a lost reply', async t => {
  const { send, seen } = await setup(t, [measured(250_000), res => res.destroy(), measured(200_000)]);
  const body = { ...request, stream: false, messages: toolHistory };
  for (let i = 0; i < 3; i++) await send(body);
  const counts = seen.map(cuts);
  assert.equal(counts[0], 0);
  assert.ok(counts[1]! > 0);
  assert.equal(counts[2], counts[1]);
});
