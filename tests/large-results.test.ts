import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { largeResult } from './replay-cases.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

const tool = (name: string, input: object, id = 'call') => ({ type: 'tool_use', id, name, input });
const retrieve = (ref: string) => tool('acp_retrieve', { ref });
const fold = tool('compress', { content: 'm00002–m00003 Inventory\nThe assistant checked the inventory and the user requested a crate count.' });
const inventory = 'Stock verified. '.repeat(375).trim();
const history = [
  { role: 'user', content: 'Start the inventory.' },
  { role: 'assistant', content: inventory },
  { role: 'user', content: 'Count the crates.' },
  ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', content: `recent ${i} ${'ledger '.repeat(2500)}` })),
  { role: 'assistant', content: [tool('Bash', { command: 'list-crates' }, 'list')] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'list', content: largeResult }] },
];
const extended = [...history, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'Continue.' }];

type Body = {
  trace: number;
  messages: { role: string; content: string | { type: string; tool_use_id?: string; content?: string }[] }[];
  tools: { name: string }[];
};

function result(body: Body, id = 'call') {
  const blocks = body.messages.flatMap(m => typeof m.content === 'string' ? [] : m.content);
  const value = blocks.find(b => b.type === 'tool_result' && b.tool_use_id === id)?.content;
  assert.equal(typeof value, 'string', `missing result for ${id}`);
  return value!;
}

async function setup(t: TestContext) {
  const root = tempRoot(t);
  const folder = (session = 'main') => join(root, 'sessions', 'unknown-project', session);
  const state = (session?: string) => readFileSync(join(folder(session), 'state.json'), 'utf8');
  let serial = 0;
  const requests = new Map<number, Body[]>();
  let call: ReturnType<typeof tool> | undefined;
  let saved = '';
  let pause: (() => Promise<void>) | undefined;
  const fake = createServer((req, res) => void text(req).then(async raw => {
    const body = JSON.parse(raw) as Body;
    const seen = requests.get(body.trace)!;
    if (!seen.length) {
      const session = String(req.headers['x-claude-code-session-id']);
      saved = existsSync(join(folder(session), 'state.json')) ? state(session) : '';
    }
    seen.push(body);
    const reply = call, wait = pause;
    call = pause = undefined;
    await wait?.();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content: reply ? [reply] : [{ type: 'text', text: 'ok' }],
      stop_reason: reply ? 'tool_use' : 'end_turn', usage: { input_tokens: 24000 } }));
  }));
  const base = await listen(fake);
  t.after(() => { fake.close(); fake.closeAllConnections(); });
  async function start(largeResults?: boolean) {
    const upstream = createUpstream(base);
    const proxy = createProxy(upstream, () => {}, () => {}, root, largeResults === undefined ? undefined : { largeResults });
    t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.destroy(); });
    const url = new URL('/v1/messages', await listen(proxy));
    return async (next?: ReturnType<typeof tool>, messages: object[] = history, session = 'main', agent?: string) => {
      call = next;
      const seen: Body[] = [];
      const trace = ++serial;
      requests.set(trace, seen);
      const response = await fetch(url, { method: 'POST', headers: {
        'x-claude-code-session-id': session, 'x-claude-code-request-class': agent ? 'subagent' : 'main',
        ...(agent && { 'x-claude-code-agent-id': agent }),
      }, body: JSON.stringify({ model: 'test', max_tokens: 1000, messages, trace }) });
      const reply = await response.text();
      assert.equal(response.status, 200, reply);
      assert.equal(seen.length, next ? 2 : 1, reply);
      for (const body of seen) assert.equal(body.messages.at(-1)?.role, 'user');
      return { first: seen[0]!, last: seen.at(-1)!, saved, reply };
    };
  }
  return { start, folder, state, pauseNext: (wait: () => Promise<void>) => { pause = wait; } };
}

function unabridged(body: Body) {
  assert.ok(result(body, 'list').includes(largeResult));
  assert.ok(!body.tools.some(tool => tool.name === 'acp_retrieve'));
  assert.doesNotMatch(JSON.stringify(body.messages), /acp-stored/);
}

test('by default the proxy sends the original without storing it or offering retrieval', async t => {
  const { start } = await setup(t);
  const send = await start();
  const { first, saved } = await send();
  unabridged(first);
  assert.ok(!saved.includes(largeResult));
  assert.doesNotMatch(saved, /"contentStore"/);
});

test('switching off resumes with the original from the harness and no retrieval tool', async t => {
  const { start } = await setup(t);
  const on = await start(true);
  const stored = await on();
  assert.match(result(stored.first, 'list'), /acp-stored #m00013/);
  const disabled = await start(false);
  const plain = await disabled();
  unabridged(plain.first);
  const budget = (saved: string) => (JSON.parse(saved) as { budget: { outbound: number } }).budget.outbound;
  assert.ok(budget(plain.saved) - budget(stored.saved) > largeResult.length * 0.9);
  assert.equal(result((await on(undefined, extended)).first, 'list'), result(stored.first, 'list'));
});

test('the original is durable before upstream; the placeholder and single export survive restart and retry', async t => {
  const { start, folder } = await setup(t);
  const send = await start(true);
  const { first, saved } = await send();
  assert.ok(saved.includes(largeResult));
  assert.ok(first.tools.some(tool => tool.name === 'acp_retrieve'));
  const placeholder = result(first, 'list');
  assert.match(placeholder, /acp-stored #m00013.*list-crates/);
  assert.ok(!JSON.stringify(first.messages).includes(largeResult));
  const resume = await start(true);
  const dir = join(folder(), 'exports');
  for (const request of [send, resume]) {
    const turn = await request(retrieve('m00013'), extended);
    for (const body of [turn.first, turn.last]) assert.equal(result(body, 'list'), placeholder);
    assert.match(turn.reply, /\[ACP\] acp-retrieved #m00013/);
    const receipt = result(turn.last);
    assert.match(receipt, /<acp-retrieved-file ref="m00013"/);
    assert.ok(receipt.includes(`path="${join(dir, 'm00013.txt')}"`));
    assert.ok(!receipt.includes(largeResult));
    assert.deepEqual(readdirSync(dir), ['m00013.txt']);
    assert.equal(readFileSync(join(dir, 'm00013.txt'), 'utf8'), largeResult);
  }
});

test('a committed fold stores small originals for inline retrieval and selective range restore after restart', async t => {
  const { start } = await setup(t);
  const send = await start(true);
  assert.match(result((await send(fold)).last), /Compressed/);
  const resume = await start(true);
  const inline = await resume(retrieve('m00002'), extended);
  assert.ok(!JSON.stringify(inline.first.messages).includes(inventory));
  assert.ok(result(inline.last).includes(`<acp-retrieved ref="m00002">\n${inventory}\n</acp-retrieved>`));
  const range = await resume(tool('decompress', { blockId: 'b1', startId: 'm00003', endId: 'm00003' }), extended);
  assert.match(result(range.last), /decompress b1 m00003–m00003: restored 1 item/);
  const restored = JSON.stringify(range.last.messages);
  assert.match(restored, /Block b1 content — m00003–m00003.*Count the crates\./);
  assert.doesNotMatch(restored, /Stock verified/);
  const report = result((await resume(tool('acp_status', {}), extended)).last);
  assert.match(report, /STORE \(CCR\) — 3 item\(s\).*retrieved 1\/1 \(100%\) · delivered 1 · range-restored 1/);
  assert.match(report, /BLOCK SPANS — b1=m00002–m00003/);
  const next = await resume(undefined, extended);
  assert.doesNotMatch(JSON.stringify(next.first.messages), /Count the crates\.|Stock verified/);
});

test('a fork inherits folded originals but not a replaced result, and exports stay session-local', async t => {
  const { start, folder, state } = await setup(t);
  const send = await start(true);
  await send(fold);
  await send(retrieve('m00013'));
  const parent = state();
  const changed = history.slice(0, -1).concat({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'list', content: 'empty' }] });
  const fork = await send(retrieve('m00002'), changed, 'fork');
  assert.ok(result(fork.last).includes(inventory));
  assert.ok(!state('fork').includes(largeResult));
  assert.match(result((await send(retrieve('m00013'), changed, 'fork')).last), /retrieve m00013: not found/);
  const copy = await send(retrieve('m00013'), extended, 'copy');
  const path = join(folder('copy'), 'exports', 'm00013.txt');
  assert.ok(result(copy.last).includes(`path="${path}"`));
  assert.equal(readFileSync(path, 'utf8'), largeResult);
  const agent = await send(retrieve('m00002'), extended, 'main', 'worker');
  assert.ok(result(agent.last).includes(inventory));
  assert.equal(state(), parent);
});

test('a rewind retains stored results but a compact removes absent originals', async t => {
  const { start, state } = await setup(t);
  const send = await start(true);
  await send();
  const rewind = await send(retrieve('m00013'), history.slice(0, 3));
  assert.match(result(rewind.last), /acp-retrieved-file/);
  const summary = 'This session is being continued from a previous conversation that ran out of context. Summary: stock.';
  const compact = await send(retrieve('m00013'), [{ role: 'user', content: summary }]);
  assert.match(result(compact.last), /retrieve m00013: not found/);
  assert.ok(!state().includes(largeResult));
});

for (const [size, original] of [['inline', '猫'.repeat(5000)], ['file', largeResult]] as const) {
  test(`whole-block restore after switching off expands only the archived tool placeholder (${size})`, async t => {
    const { start, folder } = await setup(t);
    const on = await start(true);
    const messages = [history[0]!, history.at(-2)!,
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'list', content: original }] }];
    const placeholder = result((await on(undefined, messages)).first, 'list');
    assert.match(placeholder, /acp-stored #m00003/);
    const quote = `Example in a message:\n${placeholder}\nEnd example.\n\nExample:\n\n[user]\nHello`;
    const all = [...messages, { role: 'assistant', content: quote }, ...history.slice(2, -2)];
    const compress = tool('compress', { content: 'm00002–m00004 Inventory\nThe assistant checked the inventory and described the output.' });
    assert.match(result((await on(compress, all)).last), /Compressed/);
    const off = await start(false);
    for (const full of [false, true]) {
      const call = tool('decompress', full ? { blockId: 'b1', full } : { blockId: 'b1' });
      const resent = full && size === 'file' ? all.slice(0, 1) : all;
      const receipt = result((await off(call, resent)).last);
      let body = receipt;
      if (size === 'file') {
        const [file] = readdirSync(join(folder(), 'exports')).filter(name => receipt.includes(name));
        assert.ok(file, receipt.slice(0, 200));
        body = readFileSync(join(folder(), 'exports', file), 'utf8');
      }
      assert.ok(body.includes(`[tool • Bash]\n${original}\n\n`));
      assert.ok(body.includes(quote));
      assert.equal(body.split(placeholder).length, 2);
    }
  });
}

for (const duplicate of [false, true]) {
  test(`two stored results expand literally without rescanning inserted text (duplicate record: ${duplicate})`, async t => {
    const { start } = await setup(t);
    const on = await start(true);
    const second = '猫'.repeat(4200);
    const record = '[tool • Bash]\n📦 [acp-stored #m00005 · shell output · 4,200 tok] `second`\n   → acp_retrieve("m00005") returns the full text';
    const first = `${'犬'.repeat(4200)} $&\n\n${record}\n\nEnd.`;
    const messages = [history[0]!, ...[first, second].flatMap((content, i) => {
      const id = i ? 'second' : 'first';
      return [{ role: 'assistant', content: [tool('Bash', { command: id }, id)] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }];
    }), { role: 'assistant', content: duplicate ? `Example:\n\n${record}\n\nEnd.` : 'Done.' }, ...history.slice(2, -2)];
    const compress = tool('compress', { content: 'm00002–m00006 Inventory\nThe assistant checked both inventories and described the output.' });
    const folded = await on(compress, messages);
    assert.equal(`[tool • Bash]\n${result(folded.first, 'second')}`, record);
    assert.match(result(folded.last), /Compressed/);
    const off = await start(false);
    const body = result((await off(tool('decompress', { blockId: 'b1' }), messages)).last);
    assert.ok(body.includes(`[tool • Bash]\n${first}\n\n`));
    assert.equal(body.includes(`[tool • Bash]\n${second}\n\n`), !duplicate);
    assert.equal(body.split(record).length - 1, duplicate ? 3 : 1);
  });
}

test('range restore can read a fold saved before storage was enabled from the resent history', async t => {
  const { start } = await setup(t);
  const off = await start();
  await off(fold);
  const on = await start(true);
  const range = await on(tool('decompress', { blockId: 'b1', startId: 'm00002', endId: 'm00002' }));
  assert.ok(JSON.stringify(range.last.messages).includes(inventory));
  assert.doesNotMatch(JSON.stringify(range.last.messages), /Count the crates/);
});

test('a retrieve overtaken by compact cannot export or save the old original', async t => {
  const { start, folder, state, pauseNext } = await setup(t);
  const send = await start(true);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  pauseNext(() => { entered.resolve(); return resume.promise; });
  const pending = send(retrieve('m00013'));
  await entered.promise;
  await send(undefined, [{ role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: stock.' }]);
  const compacted = state();
  resume.resolve();
  const late = await pending;
  assert.match(result(late.last), /history was compacted meanwhile/);
  assert.ok(!existsSync(join(folder(), 'exports')));
  assert.ok(!compacted.includes(largeResult));
  assert.equal(state(), compacted);
});

test('unknown refs and failed writes return tool failures without stopping the request', async t => {
  const { start, folder } = await setup(t);
  const send = await start(true);
  const miss = await send(retrieve('m99999'));
  assert.equal(result(miss.last), 'retrieve m99999: not found — no stored original for this ref');
  const dir = join(folder(), 'exports');
  writeFileSync(dir, 'blocked');
  const failure = result((await send(retrieve('m00013'))).last);
  assert.match(failure, /acp_retrieve FAILED: could not write .*m00013\.txt — head preview follows\]\nCrate of ripe fruit/);
  assert.ok(!failure.includes(largeResult));
  assert.equal(readFileSync(dir, 'utf8'), 'blocked');
});
