import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { beforeCompact, parentReader } from '../src/pi-extension.ts';
import { createProxy } from '../src/proxy.ts';
import { defaults } from '../src/settings.ts';
import { openStore, projectName } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { responses } from '../src/engine/responses.ts';
import { newSession, snapshot, type Snapshot } from '../src/engine/session.ts';
import { call, codex, message, model, reasoning, stream, type Item, type Reply } from './pi-codex.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';
import { installedTests } from './pi-installed.ts';

const user = (text: string) => ({ role: 'user', content: [{ type: 'input_text', text }] });
const pair = (id: string) => [call(id, 'read', { path: id }),
  { type: 'function_call_output', call_id: `call_${id}`, output: `${id} inventory `.repeat(3000) }];
const recent = Array.from({ length: 11 }, (_, i) => [message(`new${i}`, `new ${i} ${'more '.repeat(2500)}`), user(`question ${i}`)]).flat();
const history = [user('Start'), ...pair('old'), ...pair('middle'), ...recent];
const summary = (name: string) => user(`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${name}\n</summary>`);
const fold = call('hidden', 'compress', { content: 'm00002–m00003 Old\nFirst record: stock read from the old file.\nm00004–m00005 Middle\nSecond record: stock read from the middle file.' });

async function setup(t: TestContext, largeResults = false) {
  const root = tempRoot(t), cwd = join(root, 'pi project é');
  const folder = (id: string, dir = cwd) => join(root, 'sessions', projectName(dir), id);
  const file = (id: string, name = 'state') => readFileSync(join(folder(id), `${name}.json`), 'utf8');
  const state = (id = 'main') => JSON.parse(file(id)) as Snapshot;
  const configured: string[] = [], bytes: Buffer[] = [];
  const replies: (ReturnType<typeof call | typeof message>[] | Reply)[] = [[fold]];
  const fake = codex((res, body, n) => {
    const reply = replies.shift() ?? [message('done', 'Done.')];
    (typeof reply === 'function' ? reply : stream(reply))(res, body, n);
  });
  const server = createServer((req, res) => {
    assert.equal(req.headers['x-mc-parent'], undefined);
    req.on('data', (data: Buffer) => bytes.push(data));
    fake.handler(req, res);
  });
  const upstream = createUpstream(await listen(server));
  t.after(() => { server.close(); server.closeAllConnections(); upstream.destroy(); });
  async function start() {
    const proxy = createProxy(upstream, () => {}, undefined, root, dir => { if (dir) configured.push(dir); return { ...defaults, largeResults }; }, undefined, upstream);
    t.after(() => { proxy.close(); proxy.closeAllConnections(); });
    return listen(proxy);
  }
  let address = await start();
  function post(id: string, body: string | Buffer, parent?: string, dir = cwd, signal?: AbortSignal) {
    return fetch(new URL('/codex/responses', address), { method: 'POST', signal, headers: {
      'x-mc-session': id, 'x-mc-cwd': encodeURIComponent(dir), ...parent && { 'x-mc-parent': parent },
      ...Buffer.isBuffer(body) && { 'content-encoding': 'zstd' },
    }, body: typeof body === 'string' ? body : new Uint8Array(body) });
  }
  async function send(input: Item[] = history, id = 'main', parent?: string, dir = cwd, name = model) {
    const res = await post(id, JSON.stringify({ model: name, prompt_cache_key: id, input, stream: true }), parent, dir);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.doesNotMatch(text, /FAILED|response.failed/);
    return JSON.stringify(fake.seen.at(-1)!.input);
  }
  function claude(id: string) {
    return fetch(new URL('/v1/messages', address), { method: 'POST', headers: {
      'x-claude-code-session-id': id, 'x-claude-code-request-class': 'main',
    }, body: JSON.stringify({ model: 'test', max_tokens: 1000, messages: [{ role: 'user', content: 'Hello' }] }) });
  }
  return { root, cwd, folder, file, state, configured, post, send, bytes, claude, replies, restart: async () => { address = await start(); } };
}

describe('pi sessions', { concurrency: true }, () => {
  installedTests();

  test('parent id comes only from a bounded, valid header and is cached per file', t => {
    const root = tempRoot(t), parent = parentReader();
    const path = join(root, '2026-12-26T15-00-00-000Z_misleading.jsonl');
    assert.equal(parent(path), undefined);
    for (const [i, text] of ['', '\n{}', '{', '{"type":"message","id":"bad"}', '{"type":"session","id":"../bad"}',
      JSON.stringify({ type: 'session', id: 'huge', extra: 'x'.repeat(100000) })].entries()) {
      const file = join(root, `${i}.jsonl`);
      writeFileSync(file, text);
      assert.equal(parent(file), undefined);
    }
    for (const id of ['custom', 'another']) {
      const file = join(root, `${id}.jsonl`);
      writeFileSync(file, `${JSON.stringify({ type: 'session', id })}\r\nnot a header`);
      assert.equal(parent(file), id);
      writeFileSync(file, 'broken');
      assert.equal(parent(file), id);
    }
  });

  test('the extension leaves compaction to pi unless a confirmed proxy handles this model', () => {
    assert.equal(beforeCompact(0, 'threshold', 'openai-codex'), undefined);
    assert.equal(beforeCompact(1234, 'threshold', 'anthropic'), undefined);
    assert.equal(beforeCompact(1234, 'threshold'), undefined);
    for (const reason of ['manual', 'overflow']) assert.equal(beforeCompact(1234, reason, 'openai-codex'), undefined);
    assert.deepEqual(beforeCompact(1234, 'threshold', 'openai-codex'), { cancel: true });
  });

  test('restart in another directory keeps refs, archive and folder but uses current settings', async t => {
    const { send, restart, state, file, configured, root, cwd, folder } = await setup(t);
    assert.match(await send(), /First record.*Second record/);
    const before = state();
    await restart();
    assert.match(await send(history, 'main', undefined, root), /First record.*Second record/);
    assert.deepEqual(state().state.messageRefs, before.state.messageRefs);
    assert.deepEqual(state().archive, before.archive);
    assert.deepEqual(configured, [cwd, root]);
    assert.match(file('main', 'meta'), /"harness": "pi"/);
    assert.ok(!existsSync(folder('main', root)));
  });

  test('short fork, nested fork, no late adoption, no parent writes', async t => {
    const { send, file, state } = await setup(t);
    await send();
    const before = [file('main'), file('main', 'meta')];
    const short = history.slice(0, 3);
    assert.match(await send(short, 'child', 'main'), /First record/);
    assert.equal(state('child').state.blocks.length, 1);
    assert.match(await send(short, 'grandchild', 'child'), /First record/);
    assert.doesNotMatch(await send(history, 'child', 'main'), /Second record/);
    assert.deepEqual([file('main'), file('main', 'meta')], before);
    for (const parent of ['../main', 'unknown', undefined]) {
      const id = parent === undefined ? 'none' : parent === 'unknown' ? 'unknownParent' : 'invalid';
      assert.match(await send(short, id, parent), /old inventory/);
    }
  });

  test('no shared message falls back to ordinary prefix matching', async t => {
    const { send } = await setup(t);
    await send();
    await send([user('Unrelated')], 'other');
    assert.match(await send([...history, user('new')], 'fork', 'other'), /First record.*Second record/);
  });

  test('crossed results cannot complete a read from two unrelated exchanges', async t => {
    const { send } = await setup(t);
    await send();
    const crossed = [user('elsewhere'), call('b', 'read', { path: 'B' }),
      { ...pair('old')[1], call_id: 'call_b' }, call('a', 'read', { path: 'old' }),
      { type: 'function_call_output', call_id: 'call_a', output: 'new result Y' }, ...recent];
    const raw = await send(crossed);
    assert.ok(!raw.includes('First record') && raw.includes('old inventory') && raw.includes('new result Y'));
  });

  for (const fork of [true, false]) test(`a fresh read retains refs and stored original across ${fork ? 'fork' : 'reasoning removal'}`, async t => {
    const { send, state, restart } = await setup(t, true);
    await send();
    const start = [summary('one')];
    await send(start);
    const read = pair('old').map(item => ({ ...item, call_id: 'call_again' }));
    const again = [...start, reasoning('r'), ...read];
    const ref = /acp-stored #(m\d+)/.exec(await send(again))?.[1];
    assert.ok(ref && ref !== 'm00003');
    const parent = state();
    await restart();
    const raw = fork ? await send(again, 'child', 'main') : await send([...start, ...read], 'main', undefined, undefined, 'gpt-6.2-sol');
    assert.ok(raw.includes(`acp-stored #${ref}`) && !raw.includes('First record'));
    const next = state(fork ? 'child' : 'main');
    assert.deepEqual(next.contentStore!.byRef[ref], parent.contentStore!.byRef[ref]);
    for (const key of Object.keys(parent.state.messageRefs.byRef).slice(-2)) {
      assert.equal(next.state.messageRefs.byRef[key], parent.state.messageRefs.byRef[key]);
    }
  });

  test('only the selected run folds, even when earlier identical commands disappear', async t => {
    const { send, replies } = await setup(t);
    const run = (id: string) => pair('old').map(item => ({ ...item, call_id: id }));
    replies[0] = [call('fold', 'compress', { content: 'm00004–m00005 Middle\nOnly the second inventory listing is recorded here.' })];
    for (const first of [run('one'), []]) {
      const raw = await send([user('Start'), ...first, ...run('two'), ...run('three'), ...recent]);
      assert.ok(raw.includes('Only the second') && !raw.includes('"call_id":"two"') && raw.includes('"call_id":"three"'));
    }
  });

  test('custom and hidden calls use the same ids as full history, without changing wire items', () => {
    const custom = (call_id: string) => [{ type: 'custom_tool_call', call_id, name: 'read', input: 'same' },
      { type: 'custom_tool_call_output', call_id, output: 'same' }];
    const input = [...custom('a'), ...custom('b')];
    const bytes = JSON.stringify(input);
    const decode = (items: typeof input) => responses.decode({ input: items }, new Set());
    const wire = decode(input);
    const ids = wire.msgs.map(m => m.id);
    assert.equal(new Set(ids).size, 4);
    assert.deepEqual(decode(custom('b')).msgs.map(m => m.id), ids.slice(2));
    const first = wire.first(newSession(), wire.msgs, defaults, undefined, () => undefined);
    const added = wire.round(custom('c'), []);
    assert.deepEqual(added.map(m => m.id), decode(custom('c')).msgs.map(m => m.id));
    assert.equal(JSON.stringify(first.body.input.slice(1)), bytes);
    assert.deepEqual(first.next([...wire.msgs, ...added]).input.slice(1), [...input, ...custom('c')]);
  });

  test('identical call ids and content stay distinct; changed results get new refs', async t => {
    const { send, state, replies } = await setup(t);
    replies.length = 0;
    const twice = [user('Start'), ...pair('old'), ...pair('old')];
    const raw = await send(twice);
    assert.equal(raw.match(/"call_id":"call_old"/g)?.length, 4);
    const refs = state().state.messageRefs.byRef;
    assert.equal(new Set(Object.values(refs)).size, 5);
    await send(twice);
    assert.deepEqual(state().state.messageRefs.byRef, refs);
    await send([...twice.slice(0, 2), { type: 'function_call_output', call_id: 'call_old', output: 'new result Y' }]);
    assert.equal(Object.keys(state().state.messageRefs.byRef).length, 6);
  });

  for (const mode of ['compact', 'tree']) test(`repeated plain text appended after /${mode} stays visible and foldable`, async t => {
    const { send, state, replies, restart } = await setup(t);
    const text = [message('text', 'plain inventory '.repeat(3000)), user('repeat that')];
    replies[0] = [call('f', 'compress', { content: 'm00002–m00003 Old\nOriginal plain inventory report and request for another copy.' })];
    await send([user('Start'), ...text, ...recent]);
    const start = mode === 'compact' ? [summary('new')] : [user('Start'), user('another branch')];
    await send(start);
    const again = [...start, ...text, ...recent];
    const raw = await send(again);
    assert.ok(raw.includes('plain inventory plain') && !raw.includes('Original plain'));
    await restart();
    const refs = text.map((_, i) => state().state.messageRefs.byRaw[state().state.blocks[0]!.effectiveMessageIds[i]!]);
    replies.push([call('again', 'compress', { content: `${refs.join('–')} Repeat\nRepeated plain inventory report and request for another copy.` })]);
    assert.ok((await send(again)).includes('Repeated plain'));
  });

  test('tree switches keep only complete folds visible, even on a low-overlap rewrite', async t => {
    const { send, state } = await setup(t);
    await send();
    const branch = Array.from({ length: 20 }, (_, i) => user(`different ${i}`));
    const away = await send([...history.slice(0, 3), ...branch]);
    assert.match(away, /First record/);
    assert.doesNotMatch(away, /Second record/);
    assert.equal(state().state.blocks.length, 2);
    assert.match(await send(history), /First record.*Second record/);
    const partial = await send([user('Start'), call('old', 'read', { path: 'old' }),
      { type: 'function_call_output', call_id: 'call_old', output: 'different answer' }, summary('quoted later')]);
    assert.doesNotMatch(partial, /First record/);
    assert.match(partial, /different answer/);
    assert.match(await send(history), /First record.*Second record/);
  });

  test('switching Codex models drops reasoning and item ids but not folds, even after restart or fork', async t => {
    const { send, restart, replies, state } = await setup(t);
    // pi removes item ids and normalizes the paired call ids on another model.
    const before = (id: string) => pair(id).map(item => ({ ...item, call_id: item.call_id + '_' }));
    const original = [user('Start'), reasoning('old'), ...before('old'), reasoning('middle'), ...before('middle'), ...recent];
    replies[0] = [call('hidden', 'compress', { content: 'm00002–m00004 Old\nFirst record: old file.\nm00005–m00007 Middle\nSecond record: middle file.' })];
    const switched = history.map(item => {
      const copy: Item = { ...item };
      if (copy.type === 'function_call') delete copy.id;
      return copy;
    });
    const folded = (body: string) => {
      assert.ok(/First record.*Second record/.test(body));
      assert.ok(!body.includes('inventory '));
    };
    folded(await send(original));
    await restart();
    const other = 'gpt-6.2-sol';
    folded(await send(switched, 'main', undefined, undefined, other));
    folded(await send(original));
    folded(await send(switched, 'child', 'main', undefined, other));
    folded(await send(original, 'child'));
    assert.equal(state('child').state.messageRefs.byRef.m00002, state().state.messageRefs.byRef.m00002);
    assert.doesNotMatch(await send([user('Start'), reasoning('old')]), /First record/);
  });

  test('a shorter fork inherits a complete inner fold without its incomplete outer fold', async t => {
    const { send, replies, state } = await setup(t);
    replies[0] = [call('inner', 'compress', { content: `m00002–m00003 Left\n${'First record '.repeat(35)}\nm00004–m00005 Right\n${'Second record '.repeat(35)}` })];
    await send();
    replies.push([call('merge', 'compress', { content: 'b1–b2 Both\nBoth inventories were checked and recorded in the stock ledger.' })]);
    assert.match(await send(), /Both inventories/);
    assert.deepEqual(state().state.blocks.filter(b => b.active).map(b => b.blockId), ['b3']);
    assert.match(await send(history.slice(0, 3), 'short', 'main'), /First record/);
    assert.deepEqual(state('short').state.blocks.map(b => b.blockId), ['b1']);
    assert.deepEqual(Object.keys(state('short').archive.blocks), ['b1']);
  });

  test('repeated compaction and /tree preserve every branch but hide dormant summaries and originals', async t => {
    const { send, state, restart, replies } = await setup(t);
    await send();
    const s1 = [summary('one'), ...history.slice(3)];
    const s2 = [summary('two'), ...pair('later'), ...recent];
    assert.match(await send(s1), /Second record/);
    assert.match(await send(s1), /Second record/);
    await send(s2);
    const refs = Object.keys(state().state.messageRefs.byRef).slice(-2);
    replies.push([call('laterFold', 'compress', { content: `${refs.join('–')} Later\nThird record: the assistant opened the later stock inventory file and checked the entire list.` })]);
    assert.ok((await send(s2)).includes('Third record'));
    await restart();
    replies.push([call('search', 'search_context', { query: 'Third' }), call('status', 'acp_status', { scope: 'compressed' })]);
    const away = await send(s1);
    assert.ok(away.includes('Second record') && !away.includes('Third record') && !away.includes('later inventory'));
    assert.match(away, /No blocks matched/);
    assert.deepEqual(state().state.blocks.filter(b => b.active).map(b => b.blockId), ['b2']);
    assert.equal(Object.keys(state().archive.blocks).length, 3);
    // The chart counts the initial send, before status and search added a hidden round.
    const estimate = state().analysis.usage.at(-1)!.value;
    assert.ok(estimate > 0 && estimate < state().budget.outbound);
    assert.equal(state().budget.measured, 24000);
    replies.push([call('other', 'search_context', { query: 'later', conversation_id: 'main' })]);
    const other = await send([user('other')], 'other');
    assert.match(other, /No blocks matched/);
    assert.doesNotMatch(other, /later inventory later inventory/);
    assert.match(await send(s2), /Third record/);
    assert.match(await send(history), /First record.*Second record/);
  });

  for (const mode of ['compact', 'tree']) test(`a repeated read appended after /${mode} stays fresh across retries and can be folded`, async t => {
    const { send, restart, replies, state } = await setup(t);
    await send();
    const before = state();
    const start = mode === 'compact' ? [summary('one')] : [user('Start'), user('different branch')];
    await send(start);
    await restart();
    const again = [...start, ...pair('old').map(item => ({ ...item, call_id: 'call_again' }))];
    replies.push([call('inspect', 'acp_status', {})], [call('more', 'search_context', { query: 'stock' })]);
    const raw = await send(again);
    assert.ok(raw.includes('old inventory') && !raw.includes('First record'));
    const refs = Object.keys(state().state.messageRefs.byRef).slice(-2);
    assert.ok(refs.every(ref => !before.state.messageRefs.byRef[ref]));
    await restart();
    assert.ok((await send(again)).includes('old inventory'));
    assert.deepEqual(Object.keys(state().state.messageRefs.byRef).slice(-2), refs);
    const longer = [...again, ...recent];
    replies.push([call('fresh', 'compress', { content: `${refs.join('–')} Fresh\nFresh read of the old inventory after changing the history.` })]);
    assert.ok((await send(longer)).includes('Fresh read'));
    assert.deepEqual(state().archive.blocks.b1, before.archive.blocks.b1);
    assert.ok(state().archive.blocks.b3?.full.text.includes('old inventory'));
    assert.deepEqual(state().state.blocks.filter(b => b.active).map(b => b.blockId), ['b3']);
    await restart();
    const returned = await send(history);
    assert.ok(returned.includes('First record') && !returned.includes('Fresh read'));
    assert.ok((await send(longer)).includes('Fresh read'));
  });

  test('failed and aborted sends commit the same prefix for a repeated read and its retry', { timeout: 10000 }, async t => {
    const { send, replies, post, restart, state } = await setup(t);
    await send();
    const start = [summary('retry')];
    const request = (input: Item[], signal?: AbortSignal) => post('main', JSON.stringify({ model, prompt_cache_key: 'main', input, stream: true }), undefined, undefined, signal);
    replies.push(res => res.writeHead(400).end('failed'));
    const error = await request(start);
    assert.equal(error.status, 400);
    await error.text();
    const opened = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
    replies.push(res => {
      res.once('close', () => closed.resolve());
      opened.resolve();
    });
    const again = [...start, ...pair('old')];
    const controller = new AbortController();
    const pending = request(again, controller.signal);
    await opened.promise;
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await closed.promise;
    const saved = state();
    assert.equal(saved.state.blocks.filter(b => b.active).length, 0);
    await restart();
    assert.ok((await send(again)).includes('old inventory'));
    assert.deepEqual(state().state.messageRefs, saved.state.messageRefs);
    const next = await send([...again, ...pair('middle')]);
    assert.ok(next.includes('old inventory') && next.includes('middle inventory'));
  });

  test('overlap prefers the larger fold, even after restart or adoption, without losing the smaller one', async t => {
    const { send, replies, restart, state } = await setup(t);
    replies[0] = [call('big', 'compress', { content: 'm00002–m00005 Both\nCombined report of the old inventory and the middle inventory.' })];
    await send();
    const short = [...history.slice(0, 3), ...recent];
    replies.push([call('small', 'compress', { content: 'm00002–m00003 Old\nPartial report of only the old inventory on this other branch.' })]);
    assert.ok((await send(short)).includes('Partial report'));
    await restart();
    for (const id of ['main', 'fork']) {
      const both = await send(history, id, id === 'fork' ? 'main' : undefined);
      assert.ok(both.includes('Combined report') && !both.includes('Partial report'));
      assert.equal(state(id).state.blocks.length, 2);
      await restart();
      const first = await send(short, id);
      assert.ok(first.includes('Partial report') && !first.includes('Combined report'));
      assert.deepEqual(state(id).state.blocks.filter(b => b.active).map(b => b.blockId), ['b2']);
    }
  });

  test('stored refs are branch-local, including a new identical result, and return with the original fold', async t => {
    const { send, state, replies, restart } = await setup(t, true);
    await send();
    const original = state().contentStore!.byRef.m00003!;
    assert.ok(original);
    const other = [summary('other')];
    const retrieve = () => replies.push([call('fetch', 'acp_retrieve', { ref: 'm00003' })]);
    retrieve();
    assert.ok((await send(other)).includes('retrieve m00003: not found'));
    await restart();
    retrieve();
    const fresh = await send([...other, ...pair('old').map(item => ({ ...item, call_id: 'call_again' }))]);
    assert.ok(fresh.includes('retrieve m00003: not found'));
    const ref = /acp-stored #(m\d+)/.exec(fresh)?.[1];
    assert.ok(ref && ref !== 'm00003');
    assert.notEqual(state().contentStore!.byRef[ref]!.rawId, original.rawId);
    assert.deepEqual(state().contentStore!.byRef.m00003, original);
    retrieve();
    assert.ok((await send(history)).includes('m00003.txt'));
  });

  test('summary requests preserve zstd bytes and neither create nor touch sessions', async t => {
    const { send, post, bytes, folder, file, configured } = await setup(t);
    await send();
    const before = [file('main'), file('main', 'meta')];
    const data = zstdCompressSync(JSON.stringify({ input: [user('summarize')] }));
    for (const id of ['main', 'fresh']) {
      bytes.length = 0;
      const res = await post(id, data, 'main');
      await res.text();
      assert.equal(res.status, 200);
      assert.deepEqual(Buffer.concat(bytes), data);
    }
    assert.equal(configured.length, 1);
    assert.ok(!existsSync(folder('fresh')));
    assert.deepEqual([file('main'), file('main', 'meta')], before);
  });

  test('cross-harness requests fail in both directions', async t => {
    const { send, post, root, cwd, claude } = await setup(t);
    await send();
    openStore('legacy', undefined, { cwd }, assert.fail, root).save(snapshot(newSession()));
    assert.equal((await claude('main')).status, 409);
    assert.equal((await post('legacy', JSON.stringify({ model, prompt_cache_key: 'legacy', input: history }))).status, 409);
  });
});
