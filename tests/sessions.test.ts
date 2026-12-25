import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

const history = Array.from({ length: 11 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user',
  content: i === 0 ? 'start' : `${i === 1 ? 'needle' : 'entry'} ${i} ${'inventory '.repeat(1150)}` }));
const extended = [...history, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }];
const tool = (name: string, input: object) => ({ type: 'tool_use', id: 'call', name, input });
const fold = tool('compress', { content: 'm00002–m00003 Record\nThe inventory was checked and the first two entries were recorded.' });
const stateOf = (dir: string) => join(dir, 'state.json');
const contents = (dir: string) => readFileSync(stateOf(dir), 'utf8');
const label = (dir: string) => (JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as { label?: string }).label;
const blocks = (dir: string) => (JSON.parse(contents(dir)) as { state: { blocks: { blockId: string }[] } }).state.blocks.map(b => b.blockId);

async function setup(t: TestContext) {
  const root = tempRoot(t);
  const folder = (id = 'main') => join(root, 'sessions', 'unknown-project', id);
  const seen: string[] = [], warnings: string[] = [];
  const replies: (ReturnType<typeof tool> | (() => ReturnType<typeof tool> | undefined) | 'stream' | 'unavailable' | ReturnType<typeof tool>[])[] = [];
  const resume = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  const fake = createServer((req, res) => void (async () => {
    seen.push(await text(req));
    const reply = replies.shift();
    if (reply === 'unavailable') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"unavailable"}}');
      return;
    }
    if (reply === 'stream' || Array.isArray(reply)) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { role: 'assistant', content: [], usage: { input_tokens: 123 } } });
      await resume.promise;
      const calls = reply === 'stream' ? [] : reply;
      calls.forEach(({ input, ...call }, index) => {
        event('content_block_start', { index, content_block: { ...call, id: `call${index}`, input: {} } });
        event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
        event('content_block_stop', { index });
      });
      event('message_delta', { delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
      event('message_stop', {});
      res.end();
      return;
    }
    const call = typeof reply === 'function' ? reply() : reply;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content: call ? [call] : [{ type: 'text', text: 'ok' }], stop_reason: call ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 24000 } }));
  })());
  const base = await listen(fake);
  t.after(() => { fake.close(); fake.closeAllConnections(); });
  async function start() {
    const upstream = createUpstream(base);
    const proxy = createProxy(upstream, () => {}, m => warnings.push(m), root);
    t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.destroy(); });
    return listen(proxy);
  }
  let url = await start();
  function request(body: object, id = 'main', lane = 'main', agent?: string, address = url) {
    return fetch(new URL('/v1/messages', address), { method: 'POST', headers: {
      'x-claude-code-session-id': id, 'x-claude-code-request-class': lane, ...(agent && { 'x-claude-code-agent-id': agent }),
    }, body: JSON.stringify({ model: 'test', max_tokens: 1000, ...body }) });
  }
  async function send(id = 'main', messages = history, lane = 'main', agent?: string, system?: string, address = url) {
    const response = await request({ messages, system }, id, lane, agent, address);
    return { status: response.status, body: await response.text() };
  }
  return { root, folder, base, seen, warnings, replies, send, request, resume, restart: async () => { url = await start(); } };
}

test('a restart preserves the next upstream body, archives, historic search and exports', async t => {
  const { replies, send, seen, restart, folder } = await setup(t);
  replies.push(fold);
  assert.equal((await send()).status, 200);
  const checkpoint = contents(folder());
  await send();
  const next = seen.at(-1);
  assert.doesNotMatch(next!, /needle/);
  writeFileSync(stateOf(folder()), checkpoint);
  await restart();
  await send();
  assert.equal(seen.at(-1), next);
  replies.push(tool('decompress', { blockId: 'b1' }));
  await send();
  assert.match(seen.at(-1)!, /written to:/);
  replies.push(tool('search_context', { query: 'needle' }));
  await send();
  assert.match(seen.at(-1)!, /original text, not in any summary/);
  replies.push(tool('search_context', { conversation_id: 'main', query: 'needle' }));
  await send('reader', history.slice(0, 1));
  assert.match(seen.at(-1)!, /historical session main/);
  replies.push(tool('search_context', { conversation_id: '../main', query: 'needle' }));
  await send('reader', history.slice(0, 1));
  assert.match(seen.at(-1)!, /unknown session/);
  replies.push(tool('decompress', { blockId: 'b1', toFile: '../../outside' }));
  await send();
  const exports = join(folder(), 'exports');
  const files = readdirSync(exports);
  assert.equal(files.length, 2);
  assert.ok(files.some(name => name.endsWith('-outside')));
  for (const file of files) assert.match(readFileSync(join(exports, file), 'utf8'), /needle/);
});

test('historical search reads an agent after restart and rejects unsafe selectors', async t => {
  const { replies, restart, send, seen } = await setup(t);
  replies.push(fold);
  await send('owner', history, 'subagent', 'worker');
  await restart();
  for (const id of ['owner/worker', 'owner/', '/worker', 'owner//worker', 'owner/worker/extra', 'owner/..',
    '../worker', 'owner/../worker', 'owner\\worker', 'owner/CON', 'owner/worker.', 'owner/worker%2f']) {
    replies.push(tool('search_context', { conversation_id: id, query: 'needle' }));
    await send('reader', history.slice(0, 1));
    if (id === 'owner/worker') {
      assert.match(seen.at(-1)!, /historical session owner\/worker/);
      assert.match(seen.at(-1)!, /original text, not in any summary/);
    } else assert.match(seen.at(-1)!, /unknown session/);
  }
});

test('bad state stops before upstream, survives intact and can be repaired without restart', async t => {
  const { send, folder, seen, replies, warnings } = await setup(t);
  replies.push(fold);
  await send();
  const file = stateOf(folder()), valid = contents(folder());
  for (const damaged of ['not json', valid.slice(0, -5), '{"version":1,"state":[]}', valid.replace('"version":1', '"version":2'),
    valid.replace('needle', 'damage')]) {
    writeFileSync(file, damaged);
    const count = seen.length;
    const r = await send();
    assert.equal(r.status, 409);
    assert.match(r.body, /invalid_request_error.*Retry.*delete/);
    assert.ok(r.body.includes(JSON.stringify(folder()).slice(1, -1)));
    assert.equal(contents(folder()), damaged);
    assert.equal(seen.length, count);
  }
  assert.equal((await send('main', history, 'auxiliary')).status, 200);
  assert.equal((await send('other', extended)).status, 200);
  assert.match(seen.at(-1)!, /needle/);
  assert.match(warnings.at(-1)!, /checksum/);
  writeFileSync(file, valid);
  assert.equal((await send()).status, 200);
  assert.doesNotMatch(seen.at(-1)!, /needle/);
});

test('unwritable state fails closed, including between a compress and its receipt', async t => {
  const { send, folder, seen, replies } = await setup(t);
  await send();
  const file = stateOf(folder()), original = contents(folder());
  chmodSync(file, 0o444);
  try {
    assert.equal((await send()).status, 409);
    assert.equal(seen.length, 1);
    assert.equal(contents(folder()), original);
  } finally { chmodSync(file, 0o600); }
  replies.push(() => { chmodSync(file, 0o444); return fold; });
  try {
    const result = await send();
    assert.equal(result.status, 409);
    assert.doesNotMatch(result.body, /\[ACP\] Compressed/);
    assert.deepEqual(blocks(folder()), []);
  } finally { chmodSync(file, 0o600); }
  await send();
  assert.match(seen.at(-1)!, /needle/);
});

test('deletion while running forgets state and leaves no ID in data or OS temporary files', async t => {
  const { root, folder, send, replies, seen, restart } = await setup(t);
  // Isolate the process temp directory so the scan never reads another program’s data.
  const temp = join(root, 'tmp');
  mkdirSync(temp);
  const env = process.env;
  process.env = { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
  t.after(() => { process.env = env; });
  assert.equal(tmpdir(), temp);
  const id = randomUUID();
  replies.push(fold, () => undefined, tool('decompress', { blockId: 'b1', toFile: id }));
  await send(id);
  await send(id);
  assert.ok(readdirSync(join(folder(id), 'exports')).length);
  function erase() {
    rmSync(folder(id), { recursive: true });
    for (const dir of [root, tmpdir()]) {
      for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        assert.ok(!e.name.includes(id));
        if (e.isFile()) assert.ok(!readFileSync(join(e.parentPath, e.name)).includes(id));
      }
    }
  }
  erase();
  await send(id);
  assert.match(seen.at(-1)!, /needle/);
  erase();
  await restart();
  await send('unrelated', history.slice(0, 1));
  assert.deepEqual(readdirSync(join(root, 'sessions', 'unknown-project')), ['unrelated']);
});

test('saved parent seeds a fork and agent; neither writes the parent or shares later folds', async t => {
  const { folder, send, replies, restart, seen } = await setup(t);
  replies.push(fold);
  await send();
  await restart();
  const original = contents(folder()), meta = readFileSync(join(folder(), 'meta.json'), 'utf8');
  for (const agent of [false, true]) {
    const path = agent ? join(folder(), 'agents', 'worker') : folder('fork');
    replies.push(tool('compress', { content: 'm00004–m00005 Labels\nEvery serial number was verified. The current ledger is next.' }));
    const r = agent ? await send('main', extended, 'subagent', 'worker') : await send('fork', extended);
    assert.equal(r.status, 200);
    assert.doesNotMatch(seen.at(-2)!, /needle/);
    assert.deepEqual(blocks(path), ['b1', 'b2']);
    assert.equal(contents(folder()), original);
    assert.equal(readFileSync(join(folder(), 'meta.json'), 'utf8'), meta);
  }
  await send('main', extended);
  assert.match(seen.at(-1)!, /entry 3/);
  await send('fork', extended);
  assert.doesNotMatch(seen.at(-1)!, /entry 3/);
  assert.deepEqual(blocks(folder()), ['b1']);
});

test('97 verified turns beat an exact 11-turn parent', async t => {
  const { send, replies, folder, seen } = await setup(t);
  await send('short');
  const parent = [...history, ...Array.from({ length: 89 }, (_, i) => ({
    role: i % 2 ? 'user' : 'assistant', content: `parent ${i}`,
  }))];
  replies.push(fold);
  await send('parent', parent);
  assert.deepEqual(blocks(folder('parent')), ['b1']);
  const fork = parent.map((m, i) => i < 97 ? m : { ...m, content: `changed ${i}` });
  await send('fork', [...fork, { role: 'user', content: 'next' }]);
  assert.deepEqual(blocks(folder('fork')), ['b1']);
  assert.doesNotMatch(seen.at(-1)!, /needle/);
});

test('an exact prefix beats an equally long newer drift match', async t => {
  const { send, replies, folder } = await setup(t);
  await send('exact');
  replies.push(fold);
  await send('newer', extended);
  assert.deepEqual(blocks(folder('newer')), ['b1']);
  await send('fork', [...history, { role: 'assistant', content: 'changed' }, { role: 'user', content: 'go' }]);
  assert.deepEqual(blocks(folder('fork')), []);
});

test('a deeper unrelated session cannot mask a verified weak parent', async t => {
  const { send, replies, seen, folder } = await setup(t);
  const parent = [...history, ...Array.from({ length: 89 }, (_, i) => ({
    role: i % 2 ? 'user' : 'assistant', content: `parent ${i}`,
  }))];
  replies.push(fold);
  await send('parent', parent);
  assert.deepEqual(blocks(folder('parent')), ['b1']);
  await send('other', Array.from({ length: 101 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `other ${i}` })));
  const fork = [...parent, { role: 'user', content: 'next' }, { role: 'assistant', content: 'ok' }];
  fork[97] = { role: 'assistant', content: 'drift' };
  await send('fork', fork);
  assert.deepEqual(blocks(folder('fork')), ['b1']);
  assert.doesNotMatch(seen.at(-1)!, /needle/);
});

for (const divergence of [90, 97]) {
  test(`weak matches prefer ${divergence === 90 ? 'longest verified prefix' : 'newest on equal prefix'} over depth`, async t => {
    const { send, replies, folder } = await setup(t);
    const fork = [...history, ...Array.from({ length: 91 }, (_, i) => ({
      role: i % 2 ? 'user' : 'assistant', content: `line ${i}`,
    }))];
    const deeper = fork.slice(0, 101);
    deeper[divergence] = { ...deeper[divergence]!, content: 'other drift' };
    await send('deeper', deeper);
    const parent = fork.slice(0, 100);
    parent[97] = { ...parent[97]!, content: 'parent drift' };
    replies.push(fold);
    await send('parent', parent);
    assert.deepEqual(blocks(folder('parent')), ['b1']);
    await send('fork', fork);
    assert.deepEqual(blocks(folder('fork')), ['b1']);
  });
}

test('long weak matches require evidence before the retained tail', async t => {
  const { replies, send, seen, restart, folder } = await setup(t);
  const long = [...history, ...Array.from({ length: 690 }, (_, i) => ({
    role: i % 2 ? 'user' : 'assistant', content: `parent line ${i}`,
  }))];
  replies.push(fold);
  await send('parent', long);
  assert.deepEqual(blocks(folder('parent')), ['b1']);
  await restart();
  const continued = [...long, ...extended.slice(-2)];
  continued[698] = { ...continued[698]!, content: 'late drift' };
  await send('child', continued);
  assert.doesNotMatch(seen.at(-1)!, /needle/);
  assert.deepEqual(blocks(folder('child')), ['b1']);
  const unrelated = long.map((m, i) => i < history.length ? m : { ...m, content: `other line ${i}` });
  await send('unrelated', unrelated, 'main', undefined, 'Working directory: C:\\other');
  assert.match(seen.at(-1)!, /needle/);
});

test('equal and truncated replays stay fresh; a changed tail inherits only fully present blocks', async t => {
  const { folder, send, replies, seen } = await setup(t);
  // Put the fold inside the last fifth of the chain, outside the protected tail.
  const prefix = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `line ${i}` }));
  const long = [...prefix, ...history];
  replies.push(tool('compress', { content: 'm00042–m00043 Count\nThe inventory totals were verified against the ledger.' }));
  await send('parent', long);
  assert.deepEqual(blocks(folder('parent')), ['b1']);
  await send('equal', long);
  assert.match(seen.at(-1)!, /needle/);
  await send('short', long.slice(0, 49));
  assert.match(seen.at(-1)!, /needle/);
  // Limit candidates to the parent for the two independent drift cases.
  rmSync(folder('equal'), { recursive: true });
  rmSync(folder('short'), { recursive: true });
  const changed = [...long, ...extended.slice(-2)];
  changed[50] = { role: 'user', content: 'decorated' };
  await send('drift', changed);
  assert.doesNotMatch(seen.at(-1)!, /needle/);
  rmSync(folder('drift'), { recursive: true });
  changed[42] = { role: 'user', content: 'corrected' };
  await send('partial', changed);
  assert.match(seen.at(-1)!, /needle/);
  assert.deepEqual(blocks(folder('partial')), []);
  assert.doesNotMatch(contents(folder('partial')), /needle/);
  assert.match(contents(folder('partial')), /"nextBlockId":2/);
});

test('labels skip Claude Code additions and tool results without changing the upstream text', async t => {
  const { folder, request, seen, warnings } = await setup(t);
  const prompt = '  Check\t\u0000this <b>file</b>  ';
  const messages = [
    { role: 'user', content: '<local-command-caveat>Caveat: ignore this</local-command-caveat>' },
    { role: 'user', content: '<local-command-stdout>done</local-command-stdout>' },
    { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: old.' },
    { role: 'assistant', content: [tool('Read', {})] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'not the prompt' },
      { type: 'text', text: `<system-reminder>one\ntwo</system-reminder>${prompt}` },
      { type: 'text', text: 'please\n<system-reminder>three</system-reminder>' }] },
  ];
  assert.equal((await request({ messages })).status, 200);
  assert.equal(label(folder()), 'Check this <b>file</b> please');
  assert.ok(seen[0]!.includes(JSON.stringify(prompt).slice(1, -1)));
  assert.doesNotMatch(warnings.join('\n'), /Check/);
});

test('nested reminder wrappers do not leak injected text into the label', async t => {
  const { folder, send } = await setup(t);
  const nested = '<system-reminder>outer<system-reminder>inner</system-reminder>injected</system-reminder>';
  const content = `${nested}<system-reminder>Real ${nested}request`;
  assert.equal((await send('main', [{ role: 'user', content }])).status, 200);
  assert.equal(label(folder()), 'Real request');
});

test('unmatched reminder tags do not hide the first real text', async t => {
  const { folder, send } = await setup(t);
  const content = '<system-reminder>'.repeat(10000) + 'Review the changes';
  assert.equal((await send('main', [{ role: 'user', content }])).status, 200);
  assert.equal(label(folder()), 'Review the changes');
});

test('a damaged meta.json never quotes the label in errors or warnings', async t => {
  const { folder, send, warnings } = await setup(t);
  await send();
  writeFileSync(join(folder(), 'meta.json'), '{"label":secret-task}');
  const result = await send();
  assert.equal(result.status, 409);
  assert.doesNotMatch(result.body, /secret-task/);
  await send('other');
  assert.doesNotMatch(warnings.join('\n'), /secret-task/);
});

test('session and agent labels are independent and survive restart and /compact', async t => {
  const { folder, request, send, restart } = await setup(t);
  const command = ['<command-message>review</command-message>', '<command-name>/review</command-name>',
    '<command-args> tests\n  only </command-args>'];
  const messages = [{ role: 'user', content: command.map(text => ({ type: 'text', text })) }];
  assert.equal((await request({ messages })).status, 200);
  const task = 'a'.repeat(79) + '🙂';
  await send('main', [{ role: 'user', content: task + ' more' }], 'subagent', 'worker');
  await restart();
  const summary = 'This session is being continued from a previous conversation that ran out of context. Summary: old.';
  await send('main', [{ role: 'user', content: summary }, { role: 'user', content: 'new task' }]);
  assert.equal(label(folder()), '/review tests only');
  assert.equal(label(join(folder(), 'agents', 'worker')), task);
});

test('only a conversation with real user text supplies a missing or invalid label', async t => {
  const { folder, send, request, replies, resume } = await setup(t);
  await send('main', history, 'compaction');
  assert.equal(label(folder()), undefined);
  await send('main', [{ role: 'user', content: '<system-reminder>ignore me</system-reminder>' }]);
  assert.equal(label(folder()), undefined);
  const file = join(folder(), 'meta.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')) as object, label: 42 }));
  replies.push('stream');
  const side = await request({ messages: history, stream: true }, 'main', 'side_reply');
  assert.equal(label(folder()), undefined);
  assert.equal((await send('main', [{ role: 'user', content: 'real task' }])).status, 200);
  resume.resolve();
  await side.text();
  assert.equal(label(folder()), 'real task');
});

test('a side reply and rewind preserve folds; a manual compact removes originals without reusing refs', async t => {
  const { folder, send, replies, seen } = await setup(t);
  replies.push(fold);
  await send();
  for (const lane of ['side_reply', 'main']) {
    await send('main', history.slice(0, 1), lane);
    assert.match(contents(folder()), /needle/);
    await send();
    assert.doesNotMatch(seen.at(-1)!, /needle/);
  }
  await send('main', history, 'compaction');
  assert.match(contents(folder()), /needle/);
  await send('main', [{ role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: done.' }]);
  assert.deepEqual(blocks(folder()), []);
  assert.doesNotMatch(contents(folder()), /needle/);
  assert.match(JSON.stringify((JSON.parse(contents(folder())) as { state: { messageRefs: object } }).state.messageRefs), /m00012/);
});

for (const complete of [false, true]) {
  test(`explicit compact keeps only complete coverage (whole range: ${complete})`, async t => {
    const { send, replies, seen, folder } = await setup(t);
    const before = [...history];
    before[1] = { role: 'assistant', content: 'needle ' + 'inventory '.repeat(850) };
    before[2] = { role: 'user', content: 'continue' };
    replies.push(fold);
    await send('main', before);
    assert.deepEqual(blocks(folder()), ['b1']);
    const summary = 'This session is being continued from a previous conversation that ran out of context. Summary: stock.';
    const after = [{ role: 'user', content: summary }, ...before.slice(complete ? 1 : 2, 3)];
    replies.push(tool('decompress', { blockId: 'b1' }));
    await send('main', after);
    assert.match(seen.at(-2)!, /Summary: stock/);
    if (complete) {
      assert.deepEqual(blocks(folder()), ['b1']);
      assert.match(seen.at(-2)!, /inventory was checked/);
      assert.match(seen.at(-1)!, /needle/);
    } else {
      assert.deepEqual(blocks(folder()), []);
      assert.doesNotMatch(contents(folder()), /needle/);
      const sent = JSON.stringify((JSON.parse(seen.at(-2)!) as { messages: unknown[] }).messages);
      assert.match(sent, /m00003<\/acp>\\ncontinue"/);
      assert.doesNotMatch(seen.at(-2)!, /inventory was checked/);
      assert.match(seen.at(-1)!, /Block b1 not found/);
    }
  });
}

test('compact drops a partial tier and its missing child but keeps a complete child and its archive', async t => {
  const { send, replies, folder, seen } = await setup(t);
  replies.push(tool('compress', { content: `m00002–m00003 Left\n${'left summary '.repeat(35)}\nm00004–m00005 Right\n${'right summary '.repeat(35)}` }));
  await send();
  assert.deepEqual(blocks(folder()), ['b1', 'b2']);
  replies.push(tool('compress', { content: 'b1–b2 Both\nBoth inventories were checked and recorded in the stock ledger.' }));
  assert.match((await send()).body, /Compressed/);
  assert.deepEqual(blocks(folder()), ['b1', 'b2', 'b3']);
  const summary = 'This session is being continued from a previous conversation that ran out of context. Summary: stock.';
  await send('main', [{ role: 'user', content: summary }, ...history.slice(1, 4)]);
  assert.deepEqual(blocks(folder()), ['b1']);
  const saved = JSON.parse(contents(folder())) as { archive: { blocks: object } };
  assert.deepEqual(Object.keys(saved.archive.blocks), ['b1']);
  assert.match(contents(folder()), /needle/);
  assert.match(seen.at(-1)!, /left summary/);
  assert.match(seen.at(-1)!, /entry 3/);
  assert.doesNotMatch(seen.at(-1)!, /needle|right summary|Both inventories/);
});

test('a failed second compaction still commits the first boundary and isolates a late compress', async t => {
  const { replies, request, resume, send, seen, folder } = await setup(t);
  replies.push(fold);
  await send();
  replies.push([tool('compress', { content: 'm00004–m00005 Late\nThese old inventory counts must not survive the compaction boundary.' })]);
  const old = await request({ messages: history, stream: true }, 'main', 'side_reply');
  await send('main', history, 'compaction');
  assert.deepEqual(blocks(folder()), ['b1']);
  const summary = { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: first.' };
  replies.push('unavailable');
  const failed = await send('main', [summary, { role: 'user', content: 'compact again' }], 'compaction');
  assert.equal(failed.status, 503);
  assert.deepEqual(blocks(folder()), []);
  assert.doesNotMatch(contents(folder()), /needle/);
  await send('main', [summary, { role: 'user', content: 'continue' }]);
  assert.doesNotMatch(seen.at(-1)!, /inventory was checked|needle/);
  const committed = contents(folder());
  replies.push('stream');
  resume.resolve();
  const reply = await old.text();
  assert.match(reply, /history was compacted meanwhile/);
  assert.match(reply, /message_stop/);
  assert.equal(contents(folder()), committed);
});

test('a detached turn restores small blocks inline but cannot export or return oversized search results', async t => {
  const { replies, request, resume, send, seen, folder } = await setup(t);
  const small = [...history];
  small[1] = { role: 'assistant', content: 'needle ' + 'inventory '.repeat(800) };
  small[2] = { role: 'user', content: 'continue' };
  replies.push(fold);
  await send('main', small);
  replies.push([tool('decompress', { blockId: 'b1' }), tool('decompress', { blockId: 'b1', toFile: 'old.txt' }),
    tool('search_context', { query: 'z'.repeat(11000) })]);
  const old = await request({ messages: small, stream: true }, 'main', 'side_reply');
  await send('main', [{ role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: fresh.' }]);
  replies.push('stream');
  resume.resolve();
  assert.match(await old.text(), /message_stop/);
  const next = seen.at(-1)!;
  assert.match(next, /Block b1 content/);
  assert.match(next, /needle inventory/);
  assert.match(next, /decompress FAILED: cannot export files because history was compacted meanwhile/);
  assert.match(next, /search_context FAILED:.*history was compacted meanwhile/);
  assert.ok(!readdirSync(folder()).includes('exports'));
});

for (const priorFold of [false, true]) {
  test(`a pre-compact side stream can read but not commit after the boundary (prior fold: ${priorFold})`, async t => {
    const { replies, request, resume, send, seen, folder } = await setup(t);
    if (priorFold) replies.push(fold);
    await send();
    replies.push([tool('compress', { content: 'm00004–m00005 Late\nLate summary of the pre-compact inventory and the original stock counts.' }),
      tool('compress', { content: 'invalid range' }), tool('search_context', { query: 'needle' }),
      tool('decompress', { blockId: 'b1' })]);
    const side = await request({ messages: history, stream: true }, 'main', 'side_reply');
    const summary = [{ role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: fresh.' }];
    await send('main', summary);
    const committed = contents(folder());
    replies.push('stream');
    resume.resolve();
    const reply = await side.text();
    assert.match(reply, /history was compacted/);
    assert.match(reply, /message_stop/);
    assert.doesNotMatch(reply, /invalid_request_error/);
    assert.match(seen.at(-1)!, /history was compacted/);
    assert.match(seen.at(-1)!, /entry 3/);
    if (priorFold) {
      assert.match(seen.at(-1)!, /original text, not in any summary/);
      assert.match(seen.at(-1)!, /decompress FAILED: cannot export files because history was compacted meanwhile/);
      assert.doesNotMatch(seen.at(-1)!, /Block b1 content|entry 2 inventory/);
      assert.ok(!readdirSync(folder()).includes('exports'));
    } else assert.match(seen.at(-1)!, /Block b1 not found/);
    assert.doesNotMatch(seen.at(-1)!, /Batch rejected/);
    assert.equal(contents(folder()), committed);
    assert.doesNotMatch(committed, /needle|entry 3|Late summary/);
    const refs = (JSON.parse(committed) as { state: { messageRefs: { byRef: object } } }).state.messageRefs;
    assert.deepEqual(Object.keys(refs.byRef), ['m00012']);
    const echoed = reply.split('\n').filter(line => line.startsWith('data: ') && line.includes('[ACP]'))
      .map(line => (JSON.parse(line.slice(6)) as { delta: { text: string } }).delta.text).join('');
    assert.ok(echoed);
    await send('main', [...summary, { role: 'assistant', content: echoed + 'done' }, { role: 'user', content: 'next' }]);
    const messages = JSON.stringify((JSON.parse(seen.at(-1)!) as { messages: unknown[] }).messages);
    assert.match(messages, /done/);
    assert.doesNotMatch(messages, /\[ACP\]|needle|entry 3|Late summary/);
  });
}

test('a post-compact side reply clears old originals even while a pre-compact stream is open', async t => {
  const { replies, request, resume, send, seen, folder } = await setup(t);
  replies.push(fold);
  await send();
  replies.push('stream');
  const old = await request({ messages: history, stream: true });
  await send('main', history, 'compaction');
  assert.match(contents(folder()), /needle/);
  const summary = [{ role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: next.' }];
  await send('main', summary, 'side_reply');
  assert.deepEqual(blocks(folder()), []);
  assert.doesNotMatch(contents(folder()), /needle/);
  replies.push(tool('decompress', { blockId: 'b1' }));
  await send('main', summary);
  assert.match(seen.at(-1)!, /Block b1 not found/);
  // The old completion must neither revive b1 nor undo new work after the boundary.
  const fresh = [...summary, ...history.slice(1).map(m => ({ ...m, content: `new ${m.content.replace('needle', 'marker')}` }))];
  replies.push(tool('compress', { content: 'm00013–m00014 Count\nThe new stock totals were verified against the ledger.' }));
  await send('main', fresh);
  assert.deepEqual(blocks(folder()), ['b2']);
  resume.resolve();
  assert.match(await old.text(), /message_stop/);
  assert.deepEqual(blocks(folder()), ['b2']);
  assert.doesNotMatch(contents(folder()), /needle/);
  assert.match(contents(folder()), /new marker/);
  await send('main', fresh);
  assert.doesNotMatch(seen.at(-1)!, /new marker/);
});

for (const compress of [false, true]) {
  test(`compaction switches TTL without changing the next main request (fold: ${compress})`, async t => {
    const { request, replies, seen, folder } = await setup(t);
    if (compress) replies.push(fold);
    for (const [i, lane] of ['main', 'compaction', 'main'].entries()) {
      const cache_control = lane === 'main' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
      const messages: object[] = [...history];
      if (!i) messages[8] = { role: 'user', content: [{ type: 'text', text: history[8]!.content, cache_control }] };
      messages[6] = { role: 'user', content: [{ type: 'document', source: {}, cache_control }] };
      messages.push({ role: 'system', content: [{ type: 'text', text: 'tail', cache_control }] });
      const from = seen.length;
      const response = await request({ messages, tools: [{ name: 'read', cache_control }] }, 'main', lane);
      assert.equal(response.status, 200);
      await response.text();
      for (const raw of seen.slice(from)) {
        type Entry = { cache_control?: { ttl?: string } };
        const body = JSON.parse(raw) as { tools: Entry[]; system: Entry[]; messages: { content: Entry[] | string }[] };
        const entries = [...body.tools, ...body.system, ...body.messages.flatMap(m => typeof m.content === 'string' ? [] : m.content)];
        const controls = entries.flatMap(b => b.cache_control ? [b.cache_control] : []);
        assert.deepEqual(controls, Array(4).fill(cache_control));
      }
    }
    assert.deepEqual(blocks(folder()), compress ? ['b1'] : []);
  });
}

test('tool membership survives sequential requests and resets on compact', async t => {
  const { request, folder, restart } = await setup(t);
  const messages = (id: string, first: string) => [{ role: 'user', content: first },
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }];
  const budget = () => (JSON.parse(contents(folder())) as { budget: { stale: boolean; needle: string; needleUpper: number } }).budget;
  await (await request({ messages: messages('main-tool', 'big '.repeat(20000)) })).text();
  await restart();
  await (await request({ messages: messages('foreign', 'small') }, 'main', 'side_reply')).text();
  assert.equal(budget().stale, true);
  assert.equal(budget().needle, 'main-tool');
  assert.ok(budget().needleUpper > 80000);
  await (await request({ messages: messages('fresh', 'This session is being continued from a previous conversation that ran out of context. Summary: new.') })).text();
  assert.equal(budget().stale, false);
  assert.equal(budget().needle, 'fresh');
});

test('side usage with unrelated tool IDs cannot replace a live conversation anchor', async t => {
  const { request, resume, replies, folder } = await setup(t);
  const messages = (id: string) => [history[0],
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }];
  replies.push('stream');
  const first = await request({ messages: messages('a'), stream: true });
  const budget = () => (JSON.parse(contents(folder())) as { budget: { measured: number } }).budget;
  await (await request({ messages: messages('b') }, 'main', 'side_reply')).text();
  assert.equal(budget().measured, 0);
  await (await request({ messages: messages('b') }, 'main', 'side_reply')).text();
  assert.equal(budget().measured, 24000);
  resume.resolve();
  await first.text();
  assert.equal(budget().measured, 24000);
});

test('side reply and a second main finish while streaming; late usage preserves their fold and latest chain', { timeout: 5000 }, async t => {
  const { send, request, resume, seen, replies, folder, restart } = await setup(t);
  replies.push('stream');
  const first = await request({ messages: history, stream: true });
  const reader: ReadableStreamDefaultReader<Uint8Array> = first.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /message_start/);
  const meta = () => JSON.parse(readFileSync(join(folder(), 'meta.json'), 'utf8')) as { chain: { depth: number }; model: string };
  const budget = () => (JSON.parse(contents(folder())) as { budget: { measured: number; usageUpper: number; outbound: number } }).budget;
  const side = await send('main', history.slice(0, 1), 'side_reply');
  assert.equal(budget().measured, 24000);
  assert.equal(side.status, 200);
  assert.match(side.body, /"text":"ok"/);
  assert.equal(meta().chain.depth, history.length);
  replies.push(fold);
  const second = await request({ messages: extended, model: 'newer' });
  assert.match(await second.text(), /Compressed/);
  assert.deepEqual(blocks(folder()), ['b1']);
  const latest = budget();
  assert.equal(latest.measured, 24000);
  assert.equal(latest.usageUpper, latest.outbound);
  resume.resolve();
  let tail = '';
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    tail += new TextDecoder().decode(part.value);
  }
  assert.match(tail, /message_stop/);
  assert.deepEqual(budget(), latest);
  assert.equal(meta().chain.depth, extended.length);
  assert.equal(meta().model, 'newer');
  assert.deepEqual(blocks(folder()), ['b1']);
  await restart();
  await send('main', extended);
  assert.doesNotMatch(seen.at(-1)!, /needle/);
});

for (const damage of ['overwrite', 'remove', 'overlap']) {
  test(`external state change during a suspended stream: ${damage}`, async t => {
    const { request, send, replies, resume, folder, seen } = await setup(t);
    replies.push('stream');
    const first = await request({ messages: history, stream: true });
    const original = contents(folder()), file = stateOf(folder());
    const changed = original.replace('"version":1', '"version":9');
    assert.notEqual(changed, original);
    if (damage === 'remove') rmSync(file);
    else writeFileSync(file, changed);
    if (damage === 'overlap') {
      const joined = await send();
      assert.equal(joined.status, 409);
      assert.match(joined.body, /state.json.*Retry/);
      assert.equal(seen.length, 1);
      assert.equal(contents(folder()), changed);
      // Repair before the old stream ends. The rejected group must stay retired.
      writeFileSync(file, original);
      assert.equal((await send()).status, 200);
    }
    const expected = damage === 'remove' ? undefined : contents(folder());
    resume.resolve();
    assert.match(await first.text(), /invalid_request_error/);
    if (expected === undefined) assert.ok(!readdirSync(folder()).includes('state.json'));
    else assert.equal(contents(folder()), expected);
  });
}

test('a late stream cannot publish an overlapping request’s failed fold', { timeout: 5000 }, async t => {
  const { request, send, replies, resume, folder, seen } = await setup(t);
  const file = stateOf(folder());
  replies.push('stream', () => { chmodSync(file, 0o444); return fold; });
  const first = await request({ messages: history, stream: true });
  try {
    assert.equal((await send()).status, 409);
  } finally { chmodSync(file, 0o600); }
  const committed = contents(folder());
  assert.deepEqual(blocks(folder()), []);
  resume.resolve();
  assert.match(await first.text(), /invalid_request_error/);
  assert.equal(contents(folder()), committed);
  assert.equal((await send()).status, 200);
  assert.match(seen.at(-1)!, /needle/);
});

test('deleting an active folder prevents a late stream from writing into its replacement', { timeout: 5000 }, async t => {
  const { request, send, replies, resume, folder, seen } = await setup(t);
  replies.push(fold);
  await send();
  replies.push('stream');
  const first = await request({ messages: history, stream: true });
  rmSync(folder(), { recursive: true });
  assert.equal((await send()).status, 200);
  assert.match(seen.at(-1)!, /needle/);
  const replacement = contents(folder());
  resume.resolve();
  assert.match(await first.text(), /invalid_request_error/);
  assert.equal(contents(folder()), replacement);
});

test('unsafe IDs never reach disk or upstream; project paths are distinct and stable', async t => {
  const { root, send, seen } = await setup(t);
  for (const id of ['..', '../escape', 'a/b', 'a\\b', 'C:drive', 'a%2fb', 'CON', 'nul', 'id.', 'a'.repeat(129)]) {
    assert.equal((await send(id)).status, 409);
    assert.equal((await send('main', history, 'subagent', id)).status, 409);
  }
  assert.deepEqual(readdirSync(root), []);
  assert.equal(seen.length, 0);
  const msg = { role: 'user', content: 'hello' };
  await send('a', [msg], 'main', undefined, 'Primary working directory: C:\\one\\project');
  await send('b', [{ role: 'system', content: 'Working directory: C:\\two\\project' }, msg]);
  await send('a', [msg]);
  const projects = readdirSync(join(root, 'sessions'));
  assert.equal(projects.length, 2);
  assert.ok(projects.every(p => /^project-[a-f0-9]+$/.test(p)));
});

test('kill after writing the state temp file leaves the committed state usable', { timeout: 15000 }, async t => {
  const { send, folder, root, base, seen, replies } = await setup(t);
  replies.push(fold);
  await send();
  const before = contents(folder());
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { createProxy } from '${import.meta.resolve('../src/proxy.ts')}';
    import { createUpstream } from '${import.meta.resolve('../src/upstream.ts')}';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to.endsWith('state.json')) {
        process.send(from);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      rename(from, to);
    };
    syncBuiltinESMExports();
    const server = createProxy(createUpstream(new URL(process.argv[1])), () => {}, undefined, process.argv[2]);
    server.listen(0, '127.0.0.1', () => process.send('http://127.0.0.1:' + server.address().port));
  `, base.href, root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  const [url] = await once(child, 'message') as [string];
  const ready = once(child, 'message');
  const interrupted = send('main', extended, 'main', undefined, undefined, new URL(url)).catch(() => undefined);
  const [pending] = await ready as [string];
  assert.ok(pending.startsWith(folder()) && pending.endsWith('.tmp'));
  assert.notEqual(readFileSync(pending, 'utf8'), before);
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  await closed;
  await interrupted;
  assert.equal(contents(folder()), before);
  // Committed parent depth 11 matches, but the uncommitted depth 13 would not.
  assert.equal((await send('resumed', extended)).status, 200);
  assert.doesNotMatch(seen.at(-1)!, /needle/);
  assert.equal((await send()).status, 200);
  assert.ok(!readdirSync(folder()).some(name => name.endsWith('.tmp')));
  assert.doesNotMatch(seen.at(-1)!, /needle/);
});
