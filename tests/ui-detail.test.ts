import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, get, request, type IncomingMessage } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import threads, { type WorkerOptions } from 'node:worker_threads';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { control } from '../src/control.ts';
import { sentContexts } from '../src/engine/sent.ts';
import { createProxy } from '../src/proxy.ts';
import { createConfig } from '../src/config.ts';
import { createEngine } from '../src/engine/host.ts';
import { openStore, projectName } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';
import { mergedSession } from './ui-fixture.ts';

async function setup(t: TestContext, fake = createServer()) {
  const root = tempRoot(t);
  writeFileSync(join(root, '.milion-context.json'), JSON.stringify({ models: { test: { modelContextLimit: 100_000, maxContextPercent: 70 } } }));
  const { resolve } = createConfig(root);
  const server = createProxy(createUpstream(await listen(fake)), () => {}, undefined, root, resolve);
  t.after(() => {
    server.shutdown();
    fake.close();
    fake.closeAllConnections();
  });
  const url = await listen(server);
  const headers = { 'Sec-Fetch-Site': 'same-origin', 'X-MC-Control': '1' };
  async function read(path: string, status = 200) {
    const req = get(new URL(`/_mc/api/sessions/${path}`, url), { headers });
    const [res] = await once(req, 'response') as [IncomingMessage];
    const body = await text(res);
    assert.equal(res.statusCode, status, path);
    return { body, type: res.headers['content-type'] };
  }
  return { root, url, read, server, resolve, headers, ...mergedSession(root) };
}

type Sent = { version: string; entries: { kind: string; role: string; ref?: string; tokens: number; preview: string; block?: string }[] };
type Wire = { system: { text: string }[]; tools: unknown[]; messages: { role: string; content: string | { type: string; text?: string; input?: unknown; content?: string | unknown[] }[] }[] };

async function conversation(t: TestContext) {
  const seen: Wire[] = [], replies: unknown[] = [];
  const { url, read, headers, root } = await setup(t, createServer((req, res) => {
    void text(req).then(async raw => {
      seen.push(JSON.parse(raw) as Wire);
      res.end(JSON.stringify(await replies.shift() ?? { stop_reason: 'end_turn', content: [] }));
    });
  }));
  async function send(id: string, messages: unknown[], lane = 'main') {
    const [session, agent] = id.split('/');
    const req = request(new URL('/v1/messages', url), { method: 'POST', headers: {
      'x-claude-code-session-id': session, 'x-claude-code-request-class': agent ? 'subagent' : lane,
      ...(agent && { 'x-claude-code-agent-id': agent }),
    } });
    req.end(JSON.stringify({ model: 'test', system: `cwd: ${root}`, messages }));
    const [res] = await once(req, 'response') as [IncomingMessage];
    return { status: res.statusCode, body: await text(res) };
  }
  const context = async (id: string) => JSON.parse((await read(`${id}/sent/context`)).body) as Sent;
  const entry = async (id: string, version: string, index: number) =>
    JSON.parse((await read(`${id}/sent/context/${index}?version=${version}`)).body) as { text: string };
  return { send, seen, replies, read, context, entry, root, url, headers };
}

const history = Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} ` + 'word '.repeat(3000) }));

test('the latest round has the actual wire order, tags, fold, tool pair and nudge', async t => {
  const { send, seen, replies, read, context, entry } = await conversation(t);
  replies.push({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'compress', id: 'c', input: {
    content: 'm00002–m00003 Work\nThe user requested a count of all articles and the assistant recorded the count in the inventory.',
  } }] }, { stop_reason: 'end_turn', content: [], usage: { input_tokens: 99_000 } });
  assert.equal((await send('fold', history)).status, 200);
  assert.equal(seen.length, 2);
  const { entries, version } = await context('fold');
  const wire = seen[1]!;
  assert.deepEqual(entries.slice(0, 2).map(e => e.kind), ['system', 'tools']);
  assert.equal((await entry('fold', version, 0)).text, wire.system.map(b => b.text).join('\n\n'));
  assert.deepEqual(JSON.parse((await entry('fold', version, 1)).text), wire.tools);
  const blocks = wire.messages.flatMap(m => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content)
    .map(part => ({ role: m.role, part })));
  assert.equal(entries.length, blocks.length + 2);
  assert.partialDeepStrictEqual(entries[3], { kind: 'block', block: 'b1' });
  assert.partialDeepStrictEqual(entries.at(-2), { kind: 'call', tool: 'compress' });
  assert.partialDeepStrictEqual(entries.at(-1), { kind: 'result', tool: 'compress' });
  for (const [i, { role, part }] of blocks.entries()) {
    const e = entries[i + 2]!;
    const expected = part.text ?? part.content ?? JSON.stringify(part.input);
    assert.ok(typeof expected === 'string');
    assert.equal(e.role, role);
    assert.equal(e.ref, /^<acp [^>]+>(m\d+)<\/acp>/.exec(expected)?.[1]);
    assert.ok(e.tokens > 0 && !e.preview.includes('\n'));
    assert.equal((await entry('fold', version, i + 2)).text, expected);
  }
  await read(`fold/sent/context?version=${version}`, 204);
  assert.equal((await send('fold', history)).status, 200);
  const next = await context('fold');
  assert.notEqual(next.version, version);
  assert.deepEqual(await entry('fold', version, 0), { gone: true });
  const nudge = seen.at(-1)!.messages.at(-1)!.content;
  assert.ok(typeof nudge === 'string');
  assert.match(nudge, /ACP marker integrity/);
  assert.equal((await entry('fold', next.version, next.entries.length - 1)).text, nudge);
});

test('agent images are placeholders, side lanes do not replace the capture, and delete clears both', async t => {
  const { send, seen, read, context, entry, root, url, headers } = await conversation(t);
  const secret = 'unfolded text not in the label';
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } };
  const messages = [{ role: 'user', content: 'Start' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: secret }, image] }, image] }];
  for (const id of ['parent', 'parent/worker']) assert.equal((await send(id, messages)).status, 200);
  const main = await context('parent'), agent = await context('parent/worker');
  assert.notEqual(main.version, agent.version);
  assert.match(JSON.stringify(seen[1]), /aW1hZ2U=/);
  assert.doesNotMatch(JSON.stringify(agent), /aW1hZ2U=/);
  assert.equal((await entry('parent/worker', agent.version, 4)).text, `${secret}\n\n[Image: image/png, 5 bytes]`);
  assert.equal((await entry('parent/worker', agent.version, 5)).text, '[Image: image/png, 5 bytes]');
  for (const lane of ['side_reply', 'compaction']) {
    assert.equal((await send('parent', [{ role: 'user', content: lane }], lane)).status, 200);
    await read(`parent/sent/context?version=${main.version}`, 204);
  }
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /unfolded text|aW1hZ2U=/);
  }
  const req = request(new URL('/_mc/api/sessions/parent?confirm=1', url), { method: 'DELETE', headers: { ...headers, Origin: url.origin } });
  req.end();
  const [res] = await once(req, 'response') as [IncomingMessage];
  assert.equal(res.statusCode, 200);
  res.resume();
  for (const id of ['parent', 'parent/worker']) assert.deepEqual((await context(id)).entries, []);
});

test('only a stored tool result gets the reference in its upstream placeholder', async t => {
  const { root, send, seen, context, entry } = await conversation(t);
  writeFileSync(join(root, '.milion-context.json'), JSON.stringify({ largeResults: true }));
  const pair = (id: string, content: string) => [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'list' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
  ];
  const messages = [{ role: 'user', content: 'List' }, ...pair('a', 'result '.repeat(15000))];
  assert.equal((await send('stored', messages)).status, 200);
  const result = seen[0]!.messages[2]!.content;
  assert.ok(Array.isArray(result) && typeof result[0]?.content === 'string');
  const placeholder = result[0].content;
  assert.match(placeholder, /📦 \[acp-stored #m00003/);
  assert.equal((await send('stored', [...messages, ...pair('b', placeholder)])).status, 200);
  const { entries, version } = await context('stored');
  for (const i of [2, 4]) {
    const wire = seen[1]!.messages[i]!.content;
    assert.ok(Array.isArray(wire));
    assert.equal(wire[0]!.content, placeholder);
    assert.equal((await entry('stored', version, i + 2)).text, placeholder);
    assert.equal(entries[i + 2]!.ref, i === 2 ? 'm00003' : undefined);
  }
});

test('tool arguments and server tool pairs match the assistant blocks sent upstream', async t => {
  const { send, seen, context, entry } = await conversation(t);
  const input = { type: 'image', path: 'diagram.png' };
  const blocks = [
    { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'diagram' } },
    { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', title: 'Diagrams' }] },
    { type: 'tool_use', id: 't', name: 'Draw', input },
  ];
  assert.equal((await send('tools', [
    { role: 'user', content: 'Draw' }, { role: 'assistant', content: blocks },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'Done' }] },
  ])).status, 200);
  const wire = seen[0]!.messages[1]!.content;
  assert.ok(Array.isArray(wire));
  assert.partialDeepStrictEqual(wire, blocks);
  const { entries, version } = await context('tools');
  for (const [i, part] of wire.entries()) {
    assert.partialDeepStrictEqual(entries[i + 3], {
      role: 'assistant', kind: i === 1 ? 'result' : 'call', tool: i === 2 ? 'Draw' : 'web_search',
    });
    const expected = Array.isArray(part.content) ? part.content.map(item => JSON.stringify(item)).join('\n\n') : JSON.stringify(part.input);
    assert.equal((await entry('tools', version, i + 3)).text, expected);
  }
});

test('documents keep their readable content but not binary sources at any depth', async t => {
  const { send, seen, context, entry } = await conversation(t);
  const data = Buffer.alloc(12000, 42).toString('base64');
  const pdf = { type: 'document', title: 'Report', context: 'Annual', source: { type: 'base64', media_type: 'application/pdf', data } };
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } };
  const nested = { type: 'document', source: { type: 'content', content: [image] } };
  const note = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Readable note' } };
  assert.equal((await send('docs', [
    { role: 'user', content: [pdf, nested, note] },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', id: 't', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [pdf, { type: 'unknown', items: [image] }] }] },
  ])).status, 200);
  assert.equal(JSON.stringify(seen[0]).split(data).length - 1, 4);
  const { entries, version } = await context('docs');
  const texts = await Promise.all(entries.map(async (_, i) => (await entry('docs', version, i)).text));
  assert.doesNotMatch(JSON.stringify([entries, texts]), /KioqKioq/);
  assert.match(texts[2]!, /Report/);
  assert.match(texts[2]!, /Annual/);
  assert.match(texts[2]!, /Document: application\/pdf, 12000 bytes/);
  assert.match(texts[3]!, /Image: image\/png, 12000 bytes/);
  assert.match(texts[4]!, /Readable note/);
  assert.match(texts.at(-1)!, /Document: application\/pdf, 12000 bytes/);
  assert.match(texts.at(-1)!, /Image: image\/png, 12000 bytes/);
});

test('a list overtaken during indexing returns the newer round, but an old entry is gone', async t => {
  const root = tempRoot(t), sent = sentContexts();
  const sessions = { root, sent, config: createConfig(root).resolve, busy: () => false, warn() {} };
  const save = (content: string) => sent.save('race', () => true, { model: 'test', messages: [{ role: 'user', content }] }, new WeakMap(), true);
  save('first');
  const server = createServer((req, res) => {
    control(req, res, 0, () => {}, undefined, sessions);
    // Replace synchronously before the pending read can resume, even for a tiny body.
    save(req.url?.includes('?') ? 'third' : 'second');
  });
  t.after(() => server.close());
  const url = new URL('/_mc/api/sessions/race/sent/context', await listen(server));
  const headers = { 'Sec-Fetch-Site': 'same-origin', 'X-MC-Control': '1' };
  const list = await fetch(url, { headers });
  const { entries, version } = await list.json() as Sent;
  assert.equal(entries.at(-1)?.preview, 'second');
  const old = await fetch(`${url.href}/2?version=${version}`, { headers });
  assert.deepEqual(await old.json(), { gone: true });
});

test('a late save cannot revive a dropped capture or replace a new one with the same ID', async () => {
  const sent = sentContexts();
  let valid = true;
  const old = (first: boolean) => sent.save('same', () => valid, { messages: [{ role: 'user', content: 'old' }] }, new WeakMap(), first);
  old(true);
  sent.drop('same');
  valid = false;
  old(false);
  // Let reads see any mistakenly saved body instead of filtering it out again.
  valid = true;
  assert.deepEqual(await sent.read('same'), { version: '', entries: [] });
  sent.save('same', () => true, { messages: [{ role: 'user', content: 'new' }] }, new WeakMap(), true);
  const newer = await sent.read('same');
  valid = false;
  old(false);
  assert.deepEqual(await sent.read('same'), newer);
});

test('a running request cannot restore the capture after external deletion', { timeout: 5000 }, async t => {
  const { root, context, send, replies } = await conversation(t);
  const held = Promise.withResolvers<unknown>();
  replies.push(held.promise);
  const pending = send('late', history);
  while (!(await context('late')).version) await wait(5);
  rmSync(join(root, 'sessions', projectName(root), 'late'), { recursive: true });
  assert.deepEqual((await context('late')).entries, []);
  held.resolve({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a', name: 'acp_status', input: {} }] });
  await pending;
  assert.deepEqual((await context('late')).entries, []);
});

test('daily expiry clears the parent and agent sent contexts', async t => {
  const day = 86_400_000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const { root, context, send } = await conversation(t);
  for (const id of ['expire', 'expire/worker']) {
    assert.equal((await send(id, [{ role: 'user', content: id }])).status, 200);
    assert.ok((await context(id)).version);
  }
  const folder = join(root, 'sessions', projectName(root), 'expire');
  for (const dir of [folder, join(folder, 'agents', 'worker')]) {
    const path = join(dir, 'meta.json');
    const meta = JSON.parse(readFileSync(path, 'utf8')) as { lastUsed: string };
    meta.lastUsed = new Date(Date.now() - 31 * day).toISOString();
    writeFileSync(path, JSON.stringify(meta));
  }
  t.mock.timers.tick(day);
  await t.waitFor(() => assert.ok(!existsSync(folder)));
  for (const id of ['expire', 'expire/worker']) assert.deepEqual((await context(id)).entries, []);
});

test('the 21st capture evicts the least recently sent, including agents', async t => {
  const { context, send } = await conversation(t);
  for (const id of [...Array.from({ length: 19 }, (_, i) => `s${i}`), 's0/worker', 's0', 'last']) {
    assert.equal((await send(id, [{ role: 'user', content: id }])).status, 200);
  }
  assert.ok((await context('s0')).version && (await context('s0/worker')).version);
  assert.deepEqual((await context('s1')).entries, []);
  assert.ok((await context('s2')).version && (await context('last')).version);
});

test('1 MB in 1000 messages is indexed once and polled without the entries', async t => {
  const { send, read, context } = await conversation(t);
  const messages = Array.from({ length: 1000 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i}` + 'x'.repeat(1000) }));
  assert.equal((await send('large', messages)).status, 200);
  const start = performance.now();
  const { entries, version } = await context('large');
  const indexed = performance.now();
  assert.ok(entries.length >= 1002);
  await read(`large/sent/context?version=${version}`, 204);
  t.diagnostic(`First read ${(indexed - start).toFixed(1)} ms, unchanged ${(performance.now() - indexed).toFixed(1)} ms`);
});

test('detail shows both folds, merged and inactive blocks, and a separate agent', async t => {
  const { read, data, store } = await setup(t);
  const { body } = await read('review');
  assert.doesNotMatch(body, /Original first|Original second/);
  const detail = JSON.parse(body) as { version: string; created: string; size: number; lastUse: number; blocks: { after: number }[] };
  assert.equal(new Date(detail.created).toISOString(), detail.created);
  assert.ok(detail.size > 0 && detail.lastUse >= Date.parse(detail.created));
  assert.partialDeepStrictEqual(detail, { id: 'review', label: 'Review changes', model: 'test',
    modelContextLimit: 100_000, maxContextPercent: 70, agents: [{ id: 'worker', label: 'Inspect files' }],
    samples: data.analysis.usage, folds: data.analysis.folds.map((fold, i) => ({ ...fold, blocks: i ? ['b3'] : ['b1', 'b2'] })),
    blocks: data.state.blocks.map(b => ({ id: b.blockId, topic: b.topic, summary: b.summary, active: b.active,
      before: b.compressedTokens, at: b.createdAt, tier: b.tier, startRef: b.startRef, endRef: b.endRef, merged: b.directBlockIds })) });
  assert.ok(detail.blocks.every(b => b.after > 0 && b.after < 2000));
  const agent = JSON.parse((await read('review/worker')).body) as { label: string; blocks: unknown[] };
  assert.equal(agent.label, 'Inspect files');
  assert.deepEqual(agent.blocks, []);
  const original = await read('review/blocks/b3/originals');
  assert.match(original.type!, /^text\/plain\b/);
  assert.equal(original.body, 'Original first\n\nOriginal second');
  for (const path of ['missing', 'review/missing', 'review/blocks/b4/originals', 'review/worker/blocks/b1/originals']) {
    await read(path, 404);
  }
  assert.ok(typeof detail.version === 'string' && detail.version);
  const poll = `review?version=${encodeURIComponent(detail.version)}`;
  await read(poll, 204);
  data.state.blocks[2]!.summary = 'Updated summary';
  store.save(data);
  assert.match((await read(poll)).body, /Updated summary/);
});

test('detail uses global limits for a parent without a directory, but agents inherit from parents', async t => {
  const { root, read, data } = await setup(t);
  const body = { model: 'test', messages: [{ role: 'user' as const, content: 'Task' }] };
  openStore('global', undefined, body, () => {}, root).save(data);
  openStore('global', 'local', { ...body, system: `cwd: ${root}` }, () => {}, root).save(data);
  openStore('review', 'inherited', body, () => {}, root).save(data);
  for (const [path, modelContextLimit] of [['global', 256000], ['global/local', 100000], ['review/inherited', 100000]] as const) {
    assert.partialDeepStrictEqual(JSON.parse((await read(path)).body), { modelContextLimit });
  }
});

for (const [name, ranges, expected] of [
  ['merge', ['m00002–m00003', 'm00004–m00005', 'b1–b2'], [2, 3, 4, 5]],
  ['mixed merge', ['m00003–m00004', 'm00007–m00008', 'm00002–m00009'], [2, 3, 4, 5, 6, 7, 8, 9]],
  ['nested merge', ['m00002–m00003', 'm00004–m00005', 'b1–b2', 'b3–m00007'], [2, 3, 4, 5, 6, 7]],
] as const) test(`${name} returns original messages once in conversation order`, async t => {
  const { root, read } = await setup(t);
  const messages = Array.from({ length: 31 }, (_, i) => ({
    role: i % 2 ? 'assistant' as const : 'user' as const,
    content: `Entry ${i + 1}: ` + 'x'.repeat(6000) + (i === 1 ? '\n\n[user]\nQuoted label' : ''),
  }));
  const body = { model: 'test', system: `cwd: ${root}`, messages };
  const store = openStore('merge', undefined, body, () => {}, root);
  const engine = createEngine();
  const summary = 'Both inventories were checked and recorded in the stock ledger.';
  const [left, right, both, nested] = ranges;
  for (const content of [`${left} Left\n${'left summary '.repeat(35)}\n${right} Right\n${'right summary '.repeat(35)}`,
    `${both} Both\n${summary.repeat(4)}`, ...(nested ? [`${nested} Final\n${summary}`] : [])]) {
    const turn = engine.begin('merge', body, store);
    const results = turn.run([{ name: 'compress', id: 'c', json: JSON.stringify({ content }) }]);
    assert.ok(results[0]!.ok, results[0]!.text);
    turn.feedback(results);
  }
  const original = await read(`merge/blocks/b${ranges.length}/originals`);
  assert.deepEqual(original.body.match(/Entry \d+:/g), expected.map(i => `Entry ${i}:`));
  assert.ok(original.body.indexOf('Quoted label') > 0 && original.body.indexOf('Quoted label') < original.body.indexOf('Entry 3:'));
  assert.doesNotMatch(original.body, /missing|summary|inventories/);
});

test('a partial archive returns surviving originals and warns, an empty one returns 404', async t => {
  const { read, store, data } = await setup(t);
  delete data.archive.blocks.b1;
  store.save(data);
  const { body } = await read('review/blocks/b3/originals');
  assert.match(body, /missing/);
  assert.match(body, /Original second/);
  delete data.archive.blocks.b2;
  store.save(data);
  await read('review/blocks/b3/originals', 404);
});

test('cache use reaches the detail from each round, but not from a side reply', async t => {
  const { send, replies, read } = await conversation(t);
  const usage = (cached: number, written: number) => ({ input_tokens: 0, output_tokens: 5, cache_read_input_tokens: cached,
    cache_creation_input_tokens: written, cache_creation: { ephemeral_5m_input_tokens: written, ephemeral_1h_input_tokens: 0 } });
  type Cached = { cache?: { hit: number }; samples: { hit?: number; value: number; estimated?: boolean }[]; folds: { payback?: { cost: number; after: number } }[] };
  const detail = async () => JSON.parse((await read('cached')).body) as Cached;
  replies.push({ stop_reason: 'end_turn', content: [] });
  await send('cached', history);
  assert.equal((await detail()).cache, undefined);
  replies.push({ stop_reason: 'tool_use', usage: usage(80_000, 20_000), content: [{ type: 'tool_use', name: 'compress', id: 'c', input: {
    content: 'm00002–m00003 Work\nThe user requested a count of all articles and the assistant recorded the count in the inventory.',
  } }] }, { stop_reason: 'end_turn', content: [], usage: usage(60_000, 40_000) },
  { stop_reason: 'end_turn', content: [], usage: usage(0, 100_000) });
  await send('cached', history);
  await send('cached', history, 'side_reply');
  const { cache, samples, folds } = await detail();
  assert.equal(cache!.hit, 70);
  assert.equal(samples[1]!.value, 100_000);
  assert.deepEqual(samples.map(s => s.estimated), [true, undefined, true]);
  assert.deepEqual(samples.map(s => s.hit), [undefined, 70, undefined]);
  assert.equal(folds[0]!.payback!.after, 1);
  assert.ok(folds[0]!.payback!.cost > 40_000);
});

test('a rewrite links both saved folds to the same block', async t => {
  const { root, read } = await setup(t);
  const messages = Array.from({ length: 21 }, (_, i) => ({
    role: i % 2 ? 'assistant' as const : 'user' as const, content: 'x'.repeat(6000) + i,
  }));
  const body = { model: 'test', system: `cwd: ${root}`, messages };
  const store = openStore('rewrite', undefined, body, () => {}, root);
  const turn = createEngine().begin('rewrite', body, store);
  const summary = 'Completed the work and recorded the details in the report.';
  for (const [name, input] of [
    ['compress', { content: `m00002–m00002\n${summary} The report is ready for review.` }],
    ['decompress', { blockId: 'b1' }],
    ['compress', { content: `m00002–m00002\n${summary}` }],
  ] as const) {
    const results = turn.run([{ name, id: 'c', json: JSON.stringify(input) }]);
    assert.ok(results[0]!.ok, results[0]!.text);
    turn.feedback(results);
  }
  const detail = JSON.parse((await read('rewrite')).body) as { folds: { blocks: string[] }[]; blocks: { summary: string }[] };
  assert.deepEqual(detail.blocks.map(b => b.summary), [summary]);
  assert.deepEqual(detail.folds.map(f => f.blocks), [['b1'], ['b1']]);
});

test('only legacy folds infer blocks from timestamps, and missing IDs are omitted', async t => {
  const { read, data, store } = await setup(t);
  data.analysis.folds[0]!.at += 5;
  data.analysis.folds[1]!.blockIds = ['b1', 'gone'];
  store.save(data);
  const detail = JSON.parse((await read('review')).body) as { folds: { blocks: string[] }[] };
  assert.deepEqual(detail.folds.map(f => f.blocks), [['b1', 'b2'], ['b1']]);
});

test('polling sees changed limits, missing metadata and a fold left after compaction', async t => {
  const { root, read, store, data } = await setup(t);
  const folder = join(root, 'sessions', projectName(root), 'review');
  symlinkSync(join(folder, 'agents', 'worker'), join(folder, 'agents', 'alias'), 'junction');
  await read('review/alias', 404);
  const { version } = JSON.parse((await read('review')).body) as { version: string };
  writeFileSync(join(root, '.milion-context.json'), '{"maxContextPercent":75}');
  assert.match((await read(`review?version=${version}`)).body, /"maxContextPercent":75/);
  data.state.blocks = [];
  store.save(data);
  writeFileSync(join(folder, 'meta.json'), 'broken');
  const saved = JSON.parse((await read('review')).body) as { folds: { blocks: string[] }[]; error: string };
  assert.match(saved.error, /session information/);
  assert.deepEqual(saved.folds.map(f => f.blocks), [[], []]);
  await read('review/blocks/b1/originals', 404);
});

test('checksum damage leaves metadata readable without exposing or repairing the state', async t => {
  const { root, read } = await setup(t);
  const path = join(root, 'sessions', projectName(root), 'review', 'state.json');
  const damaged = readFileSync(path, 'utf8').replace('Combined', 'Tampered');
  writeFileSync(path, damaged);
  const { body } = await read('review');
  const detail = JSON.parse(body) as { label: string; error: string };
  assert.equal(detail.label, 'Review changes');
  assert.match(detail.error, /^[^\r\n]+\.$/);
  assert.doesNotMatch(body, /Tampered|Original first|state\.json/);
  assert.equal(readFileSync(path, 'utf8'), damaged);
});

test('detail queues one worker, skips abandoned reads and shares live ones after a crash', { timeout: 10000 }, async t => {
  const { root, url, read, server, resolve, headers } = await setup(t);
  const { Worker } = threads;
  const first = Promise.withResolvers<threads.Worker>();
  let started = 0, running = 0, peak = 0;
  // Hold the first worker until all HTTP requests are queued, then crash it on command.
  threads.Worker = class extends Worker {
    constructor(path: string | URL, options?: WorkerOptions) {
      if (++started === 1) {
        super(`require('node:worker_threads').parentPort.once('message', () => { throw Error('crash'); })`, { eval: true });
        first.resolve(this);
      } else super(path, options);
      peak = Math.max(peak, ++running);
      this.once('exit', () => running--);
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    threads.Worker = Worker;
    syncBuiltinESMExports();
  });
  const failed = read('review', 500);
  const worker = await first.promise;
  t.after(() => worker.terminate());
  // Queueing follows config resolution in the same turn. Observe the server end of each disconnect.
  let queued = Promise.withResolvers<void>();
  const lookup = resolve.forPage;
  resolve.forPage = async (...args) => {
    const settings = await lookup(...args);
    setImmediate(queued.resolve);
    return settings;
  };
  const abandoned = [];
  for (const id of ['b1', 'b2']) {
    queued = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    server.once('request', (_, res) => res.once('close', closed.resolve));
    const req = get(new URL(`/_mc/api/sessions/review/blocks/${id}/originals`, url), { headers });
    req.on('error', () => {});
    await queued.promise;
    abandoned.push({ req, closed });
  }
  const shared = [];
  for (let i = 0; i < 2; i++) {
    queued = Promise.withResolvers<void>();
    shared.push(read('review/blocks/b2/originals'));
    await queued.promise;
  }
  for (const { req, closed } of abandoned) {
    req.destroy();
    await closed.promise;
  }
  queued = Promise.withResolvers<void>();
  const agent = read('review/worker');
  await queued.promise;
  const folder = join(root, 'sessions', projectName(root), 'review');
  copyFileSync(join(folder, 'state.json'), join(folder, 'agents', 'worker', 'state.json'));
  worker.postMessage('release');
  const [, originals, updated] = await Promise.all([failed, Promise.all(shared), agent]);
  for (const original of originals) assert.equal(original.body, 'Original second');
  assert.match(updated.body, /Combined/);
  assert.equal(peak, 1);
  assert.equal(started, 3); // crash, shared b2, updated agent; neither b1 nor the stale agent
});

test('readers see a save during opening instead of a damage report', async t => {
  const { read, store, data } = await setup(t);
  const pending = Promise.all([read('review'), read('review')]);
  await wait(20);
  data.state.blocks[2]!.summary = 'Saved during opening';
  store.save(data);
  for (const { body } of await pending) assert.match(body, /Saved during opening/);
});

test('opening a 50 MB session does not stall a streaming reply', { timeout: 15_000 }, async t => {
  const { url, read, store, data } = await setup(t, createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    const timer = setInterval(() => res.write('data: tick\n\n'), 10);
    res.on('close', () => clearInterval(timer));
  }));
  // UTF-8 decoding and parsing alone should exceed the gap budget on the proxy thread.
  data.archive.blocks.b1!.full.text = 'é'.repeat(25_000_000);
  store.save(data);
  const [stream] = await once(get(new URL('/stream', url)), 'response') as [IncomingMessage];
  let last = performance.now(), gap = 0, chunks = 0;
  stream.on('data', () => {
    const now = performance.now();
    if (chunks) gap = Math.max(gap, now - last);
    last = now;
    chunks++;
  });
  await once(stream, 'data');
  const { body } = await read('review');
  // Include the first chunk after the read, even if the entire read blocked the event loop.
  await once(stream, 'data');
  stream.destroy();
  assert.match(body, /Combined/);
  assert.ok(body.length < 10_000 && chunks > 2);
  assert.ok(gap < 120, `Largest gap between chunks: ${gap.toFixed(1)} ms`);
});
