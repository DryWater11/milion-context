import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Jimp } from 'jimp';
import { hash } from 'node:crypto';
import { countMessageTokens, createCore, defaultConfig } from '#acp-kernel';
import { createEngine } from '../src/engine/host.ts';
import { responses } from '../src/engine/responses.ts';
import { hydrate, newSession, snapshot } from '../src/engine/session.ts';
import { responsesToCore, type BiliMessage, type ResponsesRequestBody } from '#acp-kernel/wire';
import { createBudget, responseWire } from '../src/engine/budget.ts';
import { cacheReport, readUsage } from '../src/engine/cache.ts';
import { sentContexts } from '../src/engine/sent.ts';
import { ownTools, prompt } from '../src/engine/inject.ts';
import { createProxy, type Completion } from '../src/proxy.ts';
import { defaults, type Settings } from '../src/settings.ts';
import { projectName } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { call, codex, event, message, model, reasoning, refused, sse, stream, usage, type Body, type Item, type Reply } from './pi-codex.ts';
import { image, largeResult } from './replay-cases.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

const developer = { role: 'developer', content: 'System\nWorking directory: /wrong/project' };
const user = (text: string) => ({ role: 'user', content: [{ type: 'input_text', text }] });
const read = { type: 'function', name: 'read', parameters: { type: 'object' }, strict: false };
const tool = (id: string) => call(id, 'read', { path: `${id}.txt` });
const result = (id: string, output: unknown) => ({ type: 'function_call_output', call_id: `call_${id}`, output });
const history = [developer, user('Start.'), reasoning('old'), tool('old'), result('old', 'inventory '.repeat(5000)),
  ...Array.from({ length: 4 }, (_, i) => [message(String(i), `recent ${i} ${'new words '.repeat(1500)}`), user(`continue ${i}`)]).flat(),
  reasoning('keep'), tool('keep'), result('keep', 'done')];
const request = { model, prompt_cache_key: 'cache', tools: [read], stream: true, store: false, input: history };
const fold = call('hidden', 'compress', { content: 'm00002–m00004 Inventory\nSUMMARY: the assistant opened old.txt and read the full list of stock for the user.' });
const done = stream([message('end', 'Finished.')]);
const flat = (body: Body) => JSON.stringify(body.input.slice(1));
const unsafe = /500|502|timeout|prompt is too long/i;

type Frame = { sequence_number?: number; type: string; output_index?: number; item?: Item; item_id?: string; delta?: string; text?: string; part?: { text: string };
  response?: { id: string; output: Item[]; usage: unknown; error?: { message: string } } };
function joined(frames: Frame[]) {
  const starts = frames.filter(f => f.type === 'response.output_item.added');
  const ends = frames.filter(f => f.type === 'response.output_item.done');
  assert.equal(frames[0]?.type, 'response.created');
  assert.equal(frames.filter(f => f.type === 'response.created').length, 1);
  assert.equal(frames.filter(f => /^response\.(completed|incomplete|done|failed)$/.test(f.type)).length, 1);
  assert.equal(frames.at(-1)?.type, 'response.completed');
  const response = frames.at(-1)!.response!;
  assert.equal(response.id, frames[0].response!.id);
  assert.deepEqual(response.output, ends.map(f => f.item));
  assert.equal(new Set(starts.map(f => f.item!.id)).size, response.output.length);
  for (const list of [starts, ends]) assert.deepEqual(list.map(f => f.output_index), response.output.map((_, i) => i));
  for (const f of frames) if (f.output_index !== undefined) {
    const id = response.output[f.output_index]?.id;
    assert.ok(id);
    assert.equal(f.item?.id ?? f.item_id, id);
  }
  return response;
}

async function setup(t: TestContext, replies: Reply[], settings: Partial<Settings> = {}) {
  const root = tempRoot(t), cwd = join(root, 'project é');
  mkdirSync(cwd);
  const folder = join(root, 'sessions', projectName(cwd), 'main');
  const state = () => JSON.parse(readFileSync(join(folder, 'state.json'), 'utf8')) as {
    state: { blocks: { compressedTokens: number }[] }; budget: { measured: number }; analysis: { usage: { value: number }[]; replies: { input: number; cached: number; paid: number }[] };
  };
  const fake = codex((res, body, n) => {
    const reply = replies[n - 1];
    if (!reply) return res.writeHead(400).end('Unexpected round');
    reply(res, body, n);
  });
  const server = createServer(fake.handler);
  const upstream = createUpstream(await listen(server));
  const logs: Completion[] = [], configured: string[][] = [];
  const proxy = createProxy(upstream, info => logs.push(info), undefined, root, (path, name) => {
    configured.push([path, name]);
    return { ...defaults, ...settings };
  }, undefined, upstream);
  t.after(() => {
    for (const s of [proxy, server]) { s.close(); s.closeAllConnections(); }
    upstream.destroy();
  });
  const url = new URL('/codex/responses', await listen(proxy));
  function start(body: object | string = request, session = 'main', signal?: AbortSignal) {
    return fetch(url, { method: 'POST', signal, headers: { 'x-mc-session': session, 'x-mc-cwd': encodeURIComponent(cwd), 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body) });
  }
  async function send(body: object | string = request, session = 'main', signal?: AbortSignal) {
    const res = await start(body, session, signal);
    const raw = await res.text();
    const frames = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)) as Frame);
    return { status: res.status, raw, frames };
  }
  return { ...fake, send, start, logs, configured, cwd, folder, state };
}

test('Codex read and output prices follow the model family', () => {
  const replies = [{ at: 1, sampleId: 'a', input: 100000, cached: 0, paid: 100000 },
    { at: 3, sampleId: 'b', input: 62000, cached: 20000, paid: 42000 }];
  const folds = [{ at: 2, blocks: ['b1'], removed: 50000, summary: 2000 }];
  const payback = (name: string) => cacheReport(replies, folds, name)!.paybacks[0]!;
  assert.deepEqual(payback('gpt-5.6-sol'), { cost: 42800, saving: 4800, needed: 9, after: 1 });
  for (const name of ['gpt-5.6-luna', 'gpt-5.6-terra']) {
    assert.deepEqual(payback(name), { cost: 44800, saving: 4800, needed: 10, after: 1 });
  }
  for (const name of ['gpt-5.6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-astra']) {
    const { saving } = payback(name);
    assert.equal(saving, name.startsWith('gpt-6.') ? 2400 : 4800, name);
  }
});

test('Codex charges the write premium only on explicitly reported writes', () => {
  const input_tokens = 1000;
  const cost = (cache_write_tokens?: number) => readUsage({ input_tokens, input_tokens_details: { cached_tokens: 600, cache_write_tokens } });
  assert.deepEqual(cost(), { input: 1000, cached: 600, paid: 400 });
  assert.deepEqual(cost(200), { input: 1000, cached: 600, paid: 450 });
  assert.equal(readUsage({ input_tokens, input_tokens_details: { cache_write_tokens: 200 } }), undefined);
});

test('dropped reasoning stays absent in history and hidden rounds without losing updates or call pairs', async t => {
  const prior = process.env.ACP_REASONING_KEEP;
  t.after(() => {
    if (prior === undefined) delete process.env.ACP_REASONING_KEEP;
    else process.env.ACP_REASONING_KEEP = prior;
  });
  process.env.ACP_REASONING_KEEP = 'none';
  const updates = [{ type: 'additional_tools', tools: [read] }, { type: 'configuration_update', effort: 'high' },
    { type: 'mcp_list_tools', tools: [] }, { type: 'future_update', value: 42 }];
  const { send, seen } = await setup(t, [stream([reasoning('hidden'), call('status', 'acp_status', {})]), done]);
  const input = [developer, reasoning('first'), user('start'), ...updates, reasoning('old'), tool('old'), result('old', 'ok')];
  joined((await send({ ...request, input })).frames);
  assert.equal(seen.length, 2);
  for (const [i, body] of seen.entries()) {
    assert.equal(body.input.some(item => item.type === 'reasoning'), false);
    assert.deepEqual(body.input.slice(2, 6), updates);
    assert.deepEqual(body.input.slice(6).map(item => item.call_id), i ? ['call_old', 'call_old', 'call_status', 'call_status'] : ['call_old', 'call_old']);
  }
});

for (const additional of [false, true]) {
  test(`prompt, function schemas and stable prefix (${additional ? 'additional_tools' : 'tools'})`, async t => {
    const { send, seen, cwd, configured, folder } = await setup(t, [done, done]);
    const tools = { type: 'additional_tools', role: 'developer', tools: [read] };
    const input = [...additional ? [tools] : [], ...history];
    const body = { ...request, tools: additional ? [] : [read], input };
    await send(body);
    await send({ ...body, input: [...input, message('end', 'Finished.'), user('Again.')] });
    const first = seen[0]!, second = seen[1]!;
    assert.ok(configured.some(([path, name]) => path === cwd && name === model));
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(join(folder, 'meta.json'), 'utf8')), { sessionId: 'main', cwd, model });
    const head = first.input[Number(additional)]!;
    assert.equal(head.role, 'developer');
    assert.ok(typeof head.content === 'string' && head.content.startsWith(developer.content) && head.content.includes(prompt));
    if (additional) {
      assert.deepEqual(first.tools, []);
      assert.deepEqual({ ...first.input[0], tools: [read] }, tools);
    }
    const injected = additional ? first.input[0]!.tools! : first.tools;
    assert.equal(JSON.stringify(injected[0]), JSON.stringify(read));
    assert.deepEqual(injected.slice(1), ownTools(['read'], false, false)
      .map(({ name, description, schema }) => ({ type: 'function', name, description, parameters: schema, strict: false })));
    assert.equal(JSON.stringify(second.tools), JSON.stringify(first.tools));
    assert.equal(JSON.stringify(second.input.slice(0, first.input.length)), JSON.stringify(first.input));
    assert.deepEqual(first.input.filter(x => x.type === 'reasoning'), [reasoning('old'), reasoning('keep')]);
    assert.deepEqual(first.input.filter(x => x.type === 'function_call'), [tool('old'), tool('keep')]);
    assert.match(flat(first), /m00001/);
  });
}

test('the first late declaration leaves the top-level tools and earlier input intact', async t => {
  const { send, seen } = await setup(t, [done, done]);
  const late = { type: 'additional_tools', role: 'developer', tools: [{ ...read, name: 'write' }] };
  await send();
  await send({ ...request, input: [...history, late, user('go')] });
  assert.ok(JSON.stringify(seen[0]!.tools) === JSON.stringify(seen[1]!.tools));
  assert.deepEqual(seen[1]!.input.at(-2), late);
  assert.deepEqual(seen[1]!.input.slice(0, history.length), seen[0]!.input);
});

test('late grammar declarations cannot change earlier tool descriptions', async t => {
  const { send, seen } = await setup(t, [done, done]);
  const declaration = { type: 'additional_tools', role: 'developer', tools: [read] };
  const input = [declaration, ...history];
  await send({ ...request, input });
  await send({ ...request, input: [...input, { ...declaration, tools: [{ ...read, name: 'run_code' }] }, user('more')] });
  assert.ok(JSON.stringify(seen[1]!.input.slice(0, input.length)) === JSON.stringify(seen[0]!.input));
});

test('developer parts, raw items and structured results retain their wire fields', async t => {
  const { send, seen } = await setup(t, [done, done]);
  const empty = { role: 'developer', content: [] };
  const system = { role: 'developer', content: [{ type: 'input_text', text: 'rules', extra: true }] };
  const opaque = { type: 'mcp_list_tools', tools: [], id: 'mcp_1' };
  const pair = [tool('parts'), result('parts', [{ type: 'input_text', text: 'body', annotation: 1 }])];
  const input = [empty, system, opaque, user('Start'), ...pair];
  await send({ ...request, input });
  await send({ ...request, input: [...input, message('more', 'more'), user('again')] });
  const first = seen[0]!.input;
  assert.deepEqual(first.slice(0, 3), [empty, { ...system, content: [...system.content, { type: 'input_text', text: prompt }] }, opaque]);
  assert.equal(JSON.stringify(first.slice(-2)), JSON.stringify(pair));
  assert.equal(JSON.stringify(seen[1]!.input.slice(0, first.length)), JSON.stringify(first));
});

test('a fold joins streams, hides its pair, filters all text copies and bills the last input once', async t => {
  const tag = '<acp tokens="2">m00001</acp>';
  const dirty = `Hi${tag}\n📦 [ACP] fake\n2 < 3 <`, clean = 'Hi\n2 < 3 <';
  const last = usage(37000, 31000);
  const { send, seen, state, logs } = await setup(t, [
    stream([reasoning('first'), message('same', dirty), fold], usage(60000, 21000)),
    stream([reasoning('second'), message('same', 'Done.')], last), stream([message('later', 'ok')], usage(41000)),
  ]);
  const { frames, raw } = await send();
  const response = joined(frames);
  assert.deepEqual(response.usage, last);
  assert.deepEqual(response.output.map(x => x.type), ['reasoning', 'message', 'message', 'reasoning', 'message']);
  assert.doesNotMatch(raw, /call_hidden|fc_hidden|SUMMARY|<acp|\[ACP\] fake/);
  assert.match(raw, /📦 \[ACP\] Compressed/);
  const parts = frames.filter(f => f.output_index === 1);
  assert.equal(parts.map(f => f.delta).join(''), clean);
  assert.equal(parts.find(f => f.type === 'response.output_text.done')?.text, clean);
  assert.equal(parts.find(f => f.type === 'response.content_part.done')?.part?.text, clean);
  assert.deepEqual(response.output[1]!.content, message('same', clean).content);
  assert.equal(seen.length, 2);
  const next = flat(seen[1]!);
  assert.doesNotMatch(next, /encrypted_old|call_old|inventory |\[ACP\] fake/);
  assert.match(next, /SUMMARY.*encrypted_keep.*call_keep.*encrypted_first.*call_hidden.*call_hidden.*Compressed/s);
  assert.ok(next.includes(JSON.stringify(clean)));
  assert.equal(state().budget.measured, 37000);
  assert.deepEqual(state().analysis.replies.map(({ input, cached, paid }) => [input, cached, paid]), [[60000, 21000, 39000], [37000, 31000, 6000]]);
  await send();
  assert.equal(state().budget.measured, 41000);
  assert.equal(state().analysis.replies.length, 2);
  assert.deepEqual(logs.map(l => [l.rounds, l.blocks]), [[2, 1], [1, 1]]);
});

test('a harness call holds later items behind it, including filtered deltas and filter tails', async t => {
  const before = message('live', 'Before.'), after = message('after', 'After<acp tokens="2">m00003</acp> <');
  const { send } = await setup(t, [stream([before, tool('pi'), after, reasoning('later'), fold])]);
  const { frames, raw } = await send();
  const { output } = joined(frames);
  assert.deepEqual(frames.map(f => f.sequence_number), frames.map((_, i) => i));
  assert.deepEqual(output[0], before);
  assert.match(JSON.stringify(output[1]), /📦 \[ACP\] Compressed/);
  assert.deepEqual(output.slice(2), [tool('pi'), message('after', 'After <'), reasoning('later')]);
  assert.equal(frames.filter(f => f.output_index === 3).map(f => f.delta).join(''), 'After <');
  assert.doesNotMatch(raw, /<acp|call_hidden/);
});

function outputEvents(items: Item[], start = 0) {
  return items.map((item, index) => ['added', 'done'].map(stage => {
    const frame = { type: `response.output_item.${stage}`, output_index: start + index, item };
    return event(frame);
  }).join('')).join('');
}

test('before a harness call the live stream flows; a truncated round discards its buffered suffix', { timeout: 5000 }, async t => {
  const before = message('live', 'Before.'), after = message('after', 'After.');
  const release = Promise.withResolvers<void>();
  const { start } = await setup(t, [res => {
    const added = { type: 'response.output_item.added', output_index: 0, item: { ...before, content: [] } };
    const delta = { type: 'response.output_text.delta', output_index: 0, item_id: before.id, content_index: 0, delta: 'Before.' };
    const end = { type: 'response.output_item.done', output_index: 0, item: before };
    sse(res).write(event(created) + event(added) + event(delta));
    void release.promise.then(() => res.write(event(end) + outputEvents([tool('pi'), after, fold], 1)));
    void release.promise.then(() => res.end());
  }]);
  const reader = (await start()).body!.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  while (!raw.includes('Before.')) {
    const chunk = await reader.read();
    assert.ok(!chunk.done);
    raw += chunk.value;
  }
  release.resolve();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    raw += chunk.value;
  }
  const frames = raw.split('\n').filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)) as Frame);
  assert.doesNotMatch(raw, /After\.|call_pi|call_hidden/);
  assert.deepEqual(frames.map(f => f.sequence_number), [0, 1, 2, 3, 4]);
  assert.equal(frames.at(-1)?.type, 'response.failed');
  assert.deepEqual(frames.at(-1)?.response?.output, [before]);
});

test('upstream refusal after a buffered call does not leak the suffix', async t => {
  const { send } = await setup(t, [res => sse(res).end(event(created) + outputEvents([tool('pi'), message('late', 'late')]) + event(refused))]);
  const { frames } = await send();
  assert.deepEqual(frames.map(f => f.type), ['response.created', 'error']);
  assert.deepEqual(frames.at(-1), refused);
});

test('a failure with upstream output reports only the live prefix, not hidden or deferred items', async t => {
  const first = message('first', 'Before.'), output = [first, tool('pi'), fold, message('late', 'After.')];
  const failure = { type: 'response.failed', response: { id: 'resp_1', status: 'failed', output, error: { message: 'failed upstream' } } };
  const { send } = await setup(t, [res => sse(res).end(event(created) + outputEvents(output) + event(failure))]);
  const { frames, raw } = await send();
  assert.doesNotMatch(raw, /After\.|call_pi|call_hidden/);
  assert.deepEqual(frames.at(-1)?.response, { ...failure.response, output: [first] });
  assert.deepEqual(frames.map(f => f.sequence_number), [0, 1, 2, 3]);
});

test('buffered reasoning receives terminal-only encrypted content at its shifted index', async t => {
  const thought = reasoning('late');
  const output = [tool('pi'), thought, fold];
  const complete = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output } };
  const { send } = await setup(t, [res => sse(res).end(event(created) + outputEvents([tool('pi'), { type: 'reasoning', id: thought.id }, fold]) + event(complete))]);
  const { frames } = await send();
  assert.partialDeepStrictEqual(joined(frames).output[2], { encrypted_content: thought.encrypted_content });
});

test('a harness call before compress is delivered after the marker without an unpaired hidden round', async t => {
  const { send, seen } = await setup(t, [stream([tool('pi'), fold]), done, done]);
  const { frames, raw } = await send();
  assert.equal(seen.length, 1);
  const { output } = joined(frames);
  assert.equal(output.length, 2);
  assert.match(JSON.stringify(output[0]), /📦 \[ACP\] Compressed/);
  assert.deepEqual(output[1], tool('pi'));
  assert.doesNotMatch(raw, /call_hidden/);
  const body = { ...request, input: [...history, ...output, result('pi', 'ok')] };
  joined((await send(body)).frames);
  assert.match(flat(seen[1]!), /SUMMARY.*call_pi.*call_pi/s);
  assert.doesNotMatch(flat(seen[1]!), /📦 \[ACP\]|call_old|encrypted_old/);
  await send(request, 'other');
  assert.match(flat(seen[2]!), /encrypted_old.*call_old.*call_old/s);
});

test('a pre-created SSE refusal holds a Responses nudge until success; hidden rounds never repeat it', async t => {
  const ok = stream([message('ok', 'ok')], usage(249000));
  const { send, seen } = await setup(t, [ok, res => sse(res).end(event(refused)), ok,
    stream([call('status', 'acp_status', {})]), ok]);
  const body = { ...request, input: [developer, ...Array.from({ length: 21 }, (_, i) => {
    const value = 'new words '.repeat(1500) + i;
    return i % 2 ? message(String(i), value) : user(value);
  })] };
  await send(body);
  const rejected = await send(body);
  assert.equal(rejected.status, 200);
  assert.deepEqual(rejected.frames, [refused]);
  await send(body);
  joined((await send(body)).frames);
  assert.deepEqual(seen.map(b => flat(b).includes('ACP marker integrity')), [false, true, false, true, false]);
  const nudge = seen[1]!.input.at(-1)!;
  assert.equal(nudge.role, 'user');
  assert.match(JSON.stringify(nudge.content), /ACP marker integrity/);
  assert.doesNotMatch(JSON.stringify(nudge.content), /Write the summary ONLY/);
});

for (const round of [1, 2]) for (const ending of ['empty failure', 'unstreamed failure', 'response.completed',
  'response.incomplete', 'response.done', 'no output', 'error', 'error with response', 'flat error', 'HTTP', 'HTTP failure', 'reset', 'local']) {
  if (round === 1 && ending === 'HTTP failure') continue; // No joined stream before the first HTTP response.
  test(`joined terminal: ${ending} in round ${round}`, async t => {
    const before = message('before', 'Visible first round.'), current = message('current', 'Visible this round.');
    const id = `resp_${round}`;
    const failure = { type: 'response.failed', response: { id, status: 'failed', error: { message: 'refused' },
      output: ending === 'empty failure' ? [] : [call('secret', 'search_context', {})] } };
    const last: Reply = res => {
      if (ending === 'HTTP' || ending === 'HTTP failure') {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify(ending === 'HTTP' ? refused : failure));
        return;
      }
      sse(res);
      if (ending.endsWith('failure')) return res.end(event(failure));
      const start = { type: 'response.created', response: { id, output: [] } };
      const prefix = event(start) + outputEvents([current]);
      if (ending === 'reset') return res.write(prefix, () => setTimeout(() => res.destroy(), 30));
      if (ending === 'local') return res.end(prefix + 'data: invalid\n\n');
      const terminal = ending === 'error' ? refused : ending === 'error with response' ? { ...refused, response: failure.response }
        : ending === 'flat error' ? { ...refused, response_id: id, output: failure.response.output }
        : { type: ending === 'no output' ? 'response.done' : ending, response: { id, status: ending === 'response.incomplete' ? 'incomplete' : 'completed',
          ...ending === 'no output' ? {} : { output: [current] } } };
      res.end(prefix + event(terminal));
    };
    const { send } = await setup(t, round === 1 ? [last] : [stream([before, fold]), last]);
    const { frames, raw, status } = await send();
    assert.doesNotMatch(raw, /call_hidden|call_secret|"compress"|search_context/);
    if (round === 1 && ending === 'HTTP') {
      assert.equal(status, 400);
      assert.deepEqual(JSON.parse(raw), refused);
      return;
    }
    const end = frames.at(-1)!;
    const visible = frames.filter(f => f.type === 'response.output_item.done').map(f => f.item);
    if (round === 2) assert.deepEqual(visible[0], before);
    if (ending === 'error' || ending === 'HTTP') return assert.deepEqual(end, refused);
    if (ending === 'flat error') return assert.partialDeepStrictEqual(end, { ...refused, response_id: 'resp_1', output: visible });
    assert.equal(end.type, ending === 'error with response' ? 'error' : ending === 'no output' ? 'response.done'
      : ending.startsWith('response.') ? ending : 'response.failed');
    assert.equal(end.response?.id, 'resp_1');
    if (ending === 'no output') assert.ok(!('output' in end.response));
    else assert.deepEqual(end.response.output, visible);
  });
}

test('later upstream errors retain their details without inventing an output field', async t => {
  const failure = { type: 'response.failed', response: { id: 'resp_2', status: 'failed', error: { message: 'upstream timeout', code: 'other' } } };
  const { send } = await setup(t, [stream([call('status', 'acp_status', {})]), res => sse(res).end(event(failure))]);
  const { frames, raw } = await send();
  assert.equal(frames[0]?.type, 'response.created');
  assert.deepEqual(frames.at(-1)?.response, { ...failure.response, id: 'resp_1' });
  assert.doesNotMatch(raw, /response.completed/);
});

test('a broken store stops a conversation before forwarding, but a summary retains its bytes', async t => {
  const { send, seen, raw, folder } = await setup(t, [done, done]);
  await send();
  writeFileSync(join(folder, 'state.json'), 'timeout 500 502 prompt is too long');
  const stopped = await send();
  assert.equal(stopped.status, 409);
  assert.doesNotMatch(stopped.raw, unsafe);
  assert.equal(seen.length, 1);
  const summary = '  { "input": [{"role":"user", "content":"summarize"}], "stream":true }\n';
  assert.equal((await send(summary)).status, 200);
  assert.equal(raw[1], summary);
});

const created = { type: 'response.created', response: { id: 'resp_1', output: [] } };
test('before the first event a local failure is a 409; after creation it is response.failed', async t => {
  const invalid = 'data: timeout 500 502 prompt is too long\n\n';
  const { send } = await setup(t, [res => sse(res).end(invalid), res => sse(res).end(event(created) + invalid)]);
  const early = await send();
  assert.equal(early.status, 409);
  assert.doesNotMatch(early.raw, unsafe);
  const late = await send();
  assert.equal(late.status, 200);
  assert.deepEqual(late.frames.map(f => f.type), ['response.created', 'response.failed']);
  assert.doesNotMatch(late.raw, unsafe);
});

test('each terminal event releases an open HTTP response, including hidden rounds', async t => {
  const terminals = ['response.completed', 'response.incomplete', 'response.done', 'response.failed', 'error'];
  const closed = new Set<number>();
  const released = Promise.withResolvers<void>();
  const replies: Reply[] = ['hidden', ...terminals].map(kind => (res, _, n) => {
    const output = kind === 'hidden' ? [call('status', 'acp_status', {})] : [];
    const type = kind === 'hidden' ? 'response.completed' : kind;
    const terminal = { type, response: { id: 'resp_1', status: type.split('.')[1], output, usage: usage(31000 + n) } };
    res.on('close', () => {
      closed.add(n);
      if (closed.size === replies.length) released.resolve();
    });
    sse(res).write(event(created) + outputEvents(output) + event(terminal));
  });
  const { send, state } = await setup(t, replies);
  for (const [i, kind] of terminals.entries()) {
    const { frames } = await send(request, 'main', AbortSignal.timeout(2000));
    assert.equal(frames.at(-1)?.type, kind);
    if (!i) assert.equal(state().budget.measured, 31002);
  }
  await Promise.race([released.promise, new Promise(resolve => setTimeout(resolve, 2000).unref())]);
  assert.equal(closed.size, replies.length);
});

test('Codex requests reuse the connection when the reply ends after its terminal event', async t => {
  const ports: (number | undefined)[] = [], ended: Promise<unknown>[] = [];
  const end = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } };
  const reply: Reply = res => {
    ports.push(res.socket!.remotePort);
    ended.push(new Promise(resolve => res.once('close', resolve)));
    sse(res).write(event(created) + event(end));
    setTimeout(() => res.end('data: [DONE]\n\n'), 300);
  };
  const { send, logs } = await setup(t, [reply, reply, reply]);
  for (let i = 0; i < 3; i++) {
    const before = performance.now();
    joined((await send()).frames);
    // The client never waits for the end of the upstream reply.
    if (i) assert.ok(performance.now() - before < 250);
    await ended[i];
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(new Set(ports).size, 1);
  assert.deepEqual(logs.map(l => l.connection?.reused), [false, true, true]);
  assert.equal(typeof logs[0]?.connection?.connectMs, 'number');
});

test('a reset on a reused Codex connection is reported and the next request works', async t => {
  const ok = stream([message('end', 'Fine.')], usage(100, 0));
  const { send, logs } = await setup(t, [ok, res => res.destroy(), ok]);
  joined((await send()).frames);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await send()).status, 409);
  assert.partialDeepStrictEqual(logs[1]?.network, { code: 'ECONNRESET', reused: true });
  joined((await send()).frames);
});

test('Codex accepts CR events and final JSON at EOF, but rejects incomplete JSON', async t => {
  const end = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } };
  const raw = event(created) + event(end);
  const { send } = await setup(t, [raw.trimEnd(), raw.replaceAll('\n', '\r'), raw.replaceAll('\n', '\r\n').trimEnd(), raw.trimEnd().slice(0, -1)]
    .map(text => res => sse(res).end(text)));
  for (let i = 0; i < 3; i++) joined((await send()).frames);
  assert.equal((await send()).frames.at(-1)?.type, 'response.failed');
});

test('Codex [DONE] on an open socket without a terminal event fails immediately', async t => {
  const { send } = await setup(t, [res => sse(res).write(event(created) + 'data: [DONE]\n\n')]);
  const { frames, raw } = await send(request, 'main', AbortSignal.timeout(2000));
  assert.equal(frames.at(-1)?.type, 'response.failed');
  assert.match(raw, /ended the Codex stream early/);
});

test('a reset after upload is logged separately from a response stream failure', async t => {
  const { send, logs } = await setup(t, [res => res.destroy()]);
  assert.equal((await send()).status, 409);
  assert.partialDeepStrictEqual(logs[0]?.network, { phase: 'waiting', code: 'ECONNRESET', reused: false, closed: 'end' });
  assert.equal(typeof logs[0]?.network?.connectMs, 'number');
});

test('a TCP reset is logged differently from a closed connection', async t => {
  const { send, logs } = await setup(t, [res => { res.socket!.resetAndDestroy(); }]);
  assert.equal((await send()).status, 409);
  assert.partialDeepStrictEqual(logs[0]?.network, { code: 'ECONNRESET', closed: 'error' });
});

test('a connection reset before [DONE] is still a Codex connection failure', async t => {
  const { send, logs } = await setup(t, [res => {
    sse(res).write(event(created), () => setTimeout(() => res.destroy(), 30));
  }]);
  const { raw } = await send();
  assert.match(raw, /Codex connection failed/);
  assert.equal(logs[0]?.network?.phase, 'response');
});

test('a truncated stream after creation fails visibly without a retry trigger', async t => {
  const { send } = await setup(t, [res => sse(res).end(event(created))]);
  const { frames, raw } = await send();
  assert.deepEqual(frames.map(f => f.type), ['response.created', 'response.failed']);
  assert.ok(frames[1]!.response?.error?.message);
  assert.doesNotMatch(raw, unsafe);
});

test('disconnect cancels the active hidden round', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  const { send } = await setup(t, [stream([call('status', 'acp_status', {})]), res => {
    res.once('close', () => closed.resolve());
    sse(res).write(event(created));
    started.resolve();
  }]);
  const controller = new AbortController();
  const sent = send(request, 'main', controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(sent, { name: 'AbortError' });
  await closed.promise;
});

const picture = (data: string) => ({ type: 'input_image', image_url: `data:image/png;base64,${data}` });
const custom = { type: 'custom_tool_call', name: 'grammar', call_id: 'scan', input: 'SHOW IMAGE' };
const customOutput = { type: 'custom_tool_call_output', call_id: 'scan', output: [picture(image)] };

for (const grammar of [false, true]) test(`distinct original images by ref (custom: ${grammar})`, async t => {
  const inverted = (await (await Jimp.read(Buffer.from(image, 'base64'))).invert().getBuffer('image/png')).toString('base64');
  assert.notEqual(inverted, image);
  const reader = 'acp_read_original_image';
  const { send, seen } = await setup(t, [(res, body, n) => {
    const refs = [...flat(body).matchAll(/acp_read_original_image\(\\"(m\d+)/g)];
    stream(refs.map((match, i) => call(`original${i}`, reader, { ref: match[1] })))(res, body, n);
  }, done], { images: true });
  const pair = grammar ? [custom, customOutput] : [tool('scan'), result('scan', [picture(image)])];
  await send({ ...request, input: [developer, { role: 'user', content: [...user('Compare').content, picture(inverted)] }, ...pair] });
  assert.ok(seen[0]!.tools.some(x => x.name === reader));
  for (const data of [image, inverted]) assert.ok(!flat(seen[0]!).includes(data));
  assert.equal(flat(seen[0]!).match(/\[bili\]\[resized\]/g)?.length, 2);
  const restored = seen[1]!.input.filter(item => item.type === 'function_call_output' && item.call_id?.startsWith('call_original'));
  assert.deepEqual(restored.map(item => (item.output as unknown[])[1]), [picture(inverted), picture(image)]);
});

test('a single image without adjacent text keeps its projected bytes and note', async t => {
  const { send, seen } = await setup(t, [done], { images: true });
  await send({ ...request, input: [developer, { role: 'user', content: [picture(image)] }] });
  assert.ok(!flat(seen[0]!).includes(image));
  assert.match(flat(seen[0]!), /downsampled/);
});

test('a restored occurrence of the same picture stays full size', async t => {
  const { send, seen } = await setup(t, [done], { images: true });
  const receipt = `Billion original image receipt v1 sha256=${hash('sha256', Buffer.from(image, 'base64'))}`;
  const restored = [picture(image), ...user(receipt).content];
  const input = [developer, { role: 'user', content: [...user('scan').content, picture(image)] }, tool('pic'), result('pic', restored)];
  await send({ ...request, input });
  assert.deepEqual(seen[0]!.input.at(-1)?.output, restored);
  assert.match(JSON.stringify(seen[0]!.input[1]), /downsampled/);
});

test('a stored result keeps the shrunken image and note instead of replaying the full text', async t => {
  const { send, seen } = await setup(t, [done], { images: true, largeResults: true });
  const output = [{ type: 'input_text', text: largeResult }, picture(image)];
  await send({ ...request, input: [developer, user('Scan'), tool('scan'), result('scan', output)] });
  const value = JSON.stringify(seen[0]!.input.at(-1)?.output);
  assert.ok(value.includes('acp-stored #m00003'));
  assert.ok(!value.includes(largeResult) && !value.includes(image));
  assert.match(value, /input_image.*\[bili\]\[resized\].*m00003/);
});

test('custom calls meter image costs and appear with their input and result in the sent context', async () => {
  const body = { input: [custom, customOutput] };
  assert.equal(createBudget().sent(body).sample.images, 1);
  const sent = sentContexts();
  sent.save('pi', () => true, body, new WeakMap(), true);
  const view = await sent.read('pi');
  assert.ok(view && 'entries' in view);
  assert.partialDeepStrictEqual(view.entries, [{ kind: 'call', tool: 'grammar', preview: custom.input }, { kind: 'result', tool: 'grammar' }]);
});

test('custom calls and outputs cannot be orphaned', async t => {
  const { send, seen } = await setup(t, [done]);
  await send({ ...request, input: [developer, user('go'), custom, { ...customOutput, call_id: 'other' }] });
  assert.ok(!seen[0]!.input.some(item => item.type?.startsWith('custom_tool_call')));
});

test('standalone function output with no call id survives', async t => {
  const { send, seen } = await setup(t, [done]);
  const standalone = { type: 'function_call_output', name: 'notification', output: 'external context' };
  joined((await send({ ...request, input: [developer, user('go'), standalone] })).frames);
  assert.deepEqual(seen[0]!.input.at(-1), standalone);
});

test('mid-history developer rules cannot absorb the leading prompt', async t => {
  const { send, seen } = await setup(t, [done, done]);
  const tools = { type: 'additional_tools', role: 'developer', tools: [read] };
  for (const prefix of [[], [tools]]) {
    const input = [...prefix, user('start'), { role: 'developer', content: 'rules' }, message('a', 'yes'), user('more')];
    await send({ ...request, input });
    const sent = seen.at(-1)!.input;
    assert.equal(sent[prefix.length]?.content, prompt);
    assert.match(String(sent[prefix.length + 2]?.content), /rules$/);
  }
});

test('tags preserve empty and non-text parts and never split an answer across requests', () => {
  const thought = '<think>\nlook\n</think>';
  const refusal = { type: 'refusal', refusal: 'No.' };
  const other = { type: 'metadata', value: 'keep' };
  const text = (value: string) => ({ type: 'output_text', text: value, annotations: [] });
  const hello = text('Hello'), world = text('World');
  const cases = [
    ...[['Hello', ''], ['', 'Hello'], ['Hello', '', 'World']].map(values => ({ role: 'user',
      content: values.map(value => ({ type: 'input_text', text: value })), count: values.filter(Boolean).length })),
    { role: 'user', content: 'Hello', count: 1 },
    { role: 'user', content: [picture(image), ...user('Hello').content, ...user('').content], count: 1 },
    ...[text(''), refusal, other].flatMap(gap => [
      [gap, hello], [hello, gap, world], [hello, gap], [gap, text(`${thought}\nHello`)],
      [text(`${thought}\nHello`), gap, world], [text(`${thought}\nHello`), gap], [text(thought), gap, hello],
    ].map(content => ({ role: 'assistant', content, count: 1 }))),
  ];
  for (const [i, { role, content, count }] of cases.entries()) {
    const engine = createEngine();
    const item = { type: 'message', role, content };
    const input = [developer, user('start'), item, user('go')];
    const render = (more: typeof input) => JSON.stringify(engine.beginWith(responses, 'tags', { input: [...input, ...more] } as ResponsesRequestBody).body.input[2]);
    const sent = render([]);
    assert.equal(render([user('next')]), sent);
    const tag = /<acp [^>]*>m\d+<\/acp>\\n/g;
    assert.equal(sent.match(tag)?.length, count, `case ${i}`);
    assert.equal(sent.replace(tag, ''), JSON.stringify(item), `case ${i}`);
    for (const match of sent.matchAll(tag)) {
      assert.match(sent.slice(0, match.index), /(?:"(?:text|content)":"|<\/think>\\n)$/, `case ${i}`);
      assert.match(sent.slice(match.index + match[0].length), /^(?:Hello|World|<think>)/, `case ${i}`);
    }
  }
});

test('tagged inline thinking retains delimiters and annotated parts across requests', async t => {
  const { send, seen } = await setup(t, [done, done]);
  const inline = message('inline', '<think>\nlook\n</think>\nFound it.');
  inline.content.push(...message('extra', 'More').content);
  const input = [developer, user('start'), inline, user('go')];
  await send({ ...request, input });
  await send({ ...request, input: [...input, message('reply', 'ok'), user('more')] });
  const item = seen[0]!.input[2] as typeof inline;
  assert.deepEqual(seen[1]!.input[2], item);
  assert.ok(Array.isArray(item.content));
  assert.match(item.content[0]!.text, /<acp [^>]*>m00003<\/acp>/);
  item.content[0]!.text = item.content[0]!.text.replace(/<acp [^>]*>m00003<\/acp>\n/, '');
  assert.deepEqual(item, inline);
});

const chunk = (key: string) => `KEY_${key} ${'words '.repeat(900)}`;
const multipart = (...keys: string[]) => ({ type: 'message', role: 'user', content: keys.flatMap(k => user(chunk(k)).content) });
const keys = (value: unknown): string[] => JSON.stringify(value).match(/KEY_\w+/g) ?? [];

function checkView(sent: ResponsesRequestBody, again: ResponsesRequestBody, view: BiliMessage[], label: string) {
  const expected = view.flatMap(m => keys(m.rawResponseImagePart ? 'KEY_PIC' : m.thinkingSignature === 'KEY_OPAQUE' ? 'KEY_OPAQUE' : m.text ?? ''));
  const all = keys(sent.input);
  assert.equal(new Set(expected).size, expected.length, label);
  assert.deepEqual(all.filter(k => k !== 'KEY_LATE' && k !== 'KEY_UPDATE'), expected, label);
  assert.ok(JSON.stringify(sent) === JSON.stringify(again), label);
  assert.ok(Array.isArray(sent.input));
  const calls = sent.input.filter(i => i.type.endsWith('_call')).map(i => i.call_id);
  assert.deepEqual(calls, sent.input.filter(i => i.type.endsWith('_call_output')).map(i => i.call_id));
  assert.equal(responses.sent(createBudget(), sent).sample.images, Number(expected.includes('KEY_PIC')));
  return all;
}

test('a middle fold of the opening item splits it around the summary in hidden and subsequent requests', () => {
  const engine = createEngine();
  const body = { input: [multipart('A', 'B', 'C'), ...Array.from({ length: 10 }, (_, i) => message(`${i}`, 'later '.repeat(2000) + i)), multipart('END')] };
  const begin = () => engine.beginWith(responses, 'split', body);
  const turn = begin();
  const compress = call('split', 'compress', { content: 'm00002–m00002 topic\nKEY_SUMMARY The middle part held only repeated words.' });
  const results = turn.run([{ id: compress.call_id, name: compress.name, json: compress.arguments }]);
  assert.ok(results[0]?.ok, results[0]?.text);
  turn.feedback(results);
  const next = turn.next([compress], results);
  for (const wire of [next, begin().body]) {
    assert.deepEqual(keys(wire.input.slice(1, 4)), ['KEY_A', 'KEY_SUMMARY', 'KEY_C']);
    assert.ok(!JSON.stringify(wire).includes('KEY_B'));
    assert.ok(!responseWire(wire).msgs.some(m => m.text?.includes('KEY_B')));
  }
});

test('coreless messages keep their positions across the history and hidden round boundary', () => {
  const refusal = (id: string) => ({ type: 'message', role: 'assistant', id, content: [{ type: 'refusal', refusal: 'No.' }] });
  const wire = responses.decode({ input: [multipart('HEAD'), refusal('history')] }, new Set());
  const renderer = wire.first(newSession(), wire.msgs, defaults, undefined, () => undefined);
  const added = wire.round([refusal('before'), message('answer', 'hello'), refusal('after')], []);
  const sent = renderer.next([...wire.msgs, ...added]);
  assert.ok(Array.isArray(sent.input));
  assert.deepEqual(sent.input.slice(-4), [refusal('history'), refusal('before'), message('answer', 'hello'), refusal('after')]);
});

test('Responses item and part matrix stays byte-exact around an unrelated fold', () => {
  const core = createCore({ timestamps: true }), config = defaultConfig(256000);
  config.compress.minCompressRange = 0;
  const left = { type: 'input_text', text: 'left' }, right = { type: 'output_text', text: 'right' };
  function positions<T>(batch: T[], a: T, b: T) {
    return [batch, [...batch, a], [a, ...batch, b], [b, ...batch]];
  }
  const rows = new Map<string, object[]>();
  const items = [
    [user('easy')], [{ role: 'assistant', content: 'answer' }], [{ role: 'developer', content: 'rules' }], [{ role: 'system', content: 'system' }],
    [{ type: 'message', role: 'user', content: '' }], [{ type: 'message', role: 'assistant', content: [] }],
    [message('think', '<think>\nlook\n</think>\nanswer')], [message('only', '<think>\nlook\n</think>')],
    [reasoning('opaque')], [tool('pair'), result('pair', 'result')], [custom, customOutput],
    [{ type: 'function_call_output', output: 'notification' }], [{ type: 'additional_tools', tools: [read] }],
    ...['computer_call', 'computer_call_output', 'file_search_call', 'web_search_call', 'image_generation_call',
      'code_interpreter_call', 'mcp_call', 'mcp_list_tools', 'configuration_update', 'future_item'].map(type => [{ type, id: type }]),
  ];
  for (const [i, batch] of items.entries()) for (const [j, row] of positions<object>(batch, message('before', 'before'), message('after', 'after')).entries()) {
    rows.set(`item ${i}/${j}`, row);
  }
  const parts = [left, right, { type: 'input_text', text: '' }, { type: 'output_text', text: '' }, { type: 'input_text' },
    picture('AA=='), { type: 'input_image', file_id: 'file' }, { type: 'refusal', refusal: 'No.' }, { type: 'input_file', file_id: 'file' },
    { type: 'reasoning_text', text: 'thought' }, { type: 'summary_text', text: 'summary' }, { type: 'future_part', text: 'unknown' }];
  for (const [i, part] of parts.entries()) for (const [j, content] of positions<object>([part], left, right).entries()) {
    for (const role of ['user', 'assistant', 'developer', 'system']) rows.set(`${role} ${i}/${j}`, [{ type: 'message', role, content }]);
    rows.set(`reasoning ${i}/${j}`, [{ type: 'reasoning', content, summary: content }]);
    rows.set(`result ${i}/${j}`, [tool('parts'), result('parts', content)]);
    rows.set(`custom ${i}/${j}`, [custom, { ...customOutput, output: content }]);
  }
  rows.set('mixed images', [{ type: 'message', role: 'user', content: [parts[6], parts[5], parts[6], left, parts[5]] }]);
  rows.set('no split cores', [{ type: 'message', role: 'user', content: [parts[6], parts[2]] }]);
  const failures: string[] = [];
  for (const [label, row] of rows) {
    try {
      const target = message('remove', chunk('REMOVE'));
      // Give opaque reasoning a companion: the kernel prunes dangling reasoning on any fold.
      const input = [...row, message('companion', 'answer'), user('anchor'), target, ...Array.from({ length: 10 }, (_, i) => user(chunk(`TAIL${i}`)))];
      const session = newSession();
      function render() {
        const wire = responses.decode({ input } as ResponsesRequestBody, new Set());
        const turn = core.processTurn({ messages: wire.msgs, state: session.state, config, tokenCount: 0, renderTags: 'text-only' });
        session.state = turn.state;
        const sent = wire.first(session, turn.messages, defaults, undefined, () => undefined).body.input;
        assert.ok(Array.isArray(sent));
        return { sent, messages: wire.msgs };
      }
      const { sent, messages } = render();
      assert.ok(JSON.stringify(render().sent) === JSON.stringify(sent), 'unstable bytes');
      function clean(items: typeof sent) {
        return items.filter(item => item.content !== prompt).map(item => {
          if (item.type === 'additional_tools') return { ...item, tools: (item.tools as object[]).slice(0, 1) };
          if (typeof item.content === 'string') return { ...item, content: item.content.replace(`\n\n---\n\n${prompt}`, '') };
          if (Array.isArray(item.content)) return { ...item, content: (item.content as { text?: string }[]).filter(p => p.text !== prompt) };
          return item;
        });
      }
      const bytes = (value: unknown) => JSON.stringify(value).replace(/<acp [^>]*>m\d+<\/acp>\\n/g, '');
      assert.ok(bytes(clean(sent)) === JSON.stringify(input), 'round trip');
      const ref = session.state.messageRefs.byRaw[messages.find(m => m.text?.includes('KEY_REMOVE'))!.id]!;
      const applied = core.applyCompression({ messages, state: session.state, config,
        ranges: [{ startRef: ref, endRef: ref, summary: 'KEY_SUMMARY This unrelated filler was reviewed and discarded.' }] });
      assert.equal(applied.result.blocksCreated, 1);
      session.state = applied.state;
      const folded = clean(render().sent);
      assert.match(JSON.stringify(folded[row.length + 2]), /KEY_SUMMARY/);
      folded.splice(row.length + 2, 1);
      assert.ok(bytes(folded) === JSON.stringify(input.filter(item => item !== target)), 'after fold');
    } catch (error) {
      failures.push(`${label}: ${String(error).slice(0, 80)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('unpaired cores keep kernel ids across hidden rounds, including repeats within a round', () => {
  const batch = [{ type: 'message', ...user('Again') }, message('check', 'Checking.'),
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thinking.' }] },
    { role: 'user', type: 'message', content: [...user('left').content, ...user('right').content] }];
  const body = { input: [...batch, ...batch, ...batch, ...batch] };
  const expected = responsesToCore(body).msgs.map(m => m.id);
  assert.equal(expected.length, 20);
  assert.deepEqual(responseWire(body).msgs.map(m => m.id), expected);
  const wire = responses.decode({ input: batch }, new Set());
  const cores = [...wire.msgs, ...wire.round([...batch, ...batch], []), ...wire.round(batch, [])];
  assert.deepEqual(cores.map(m => m.id), expected);
});

for (const fold of [false, true]) test(`hidden assistant repeats keep ${fold ? 'a later round fold' : 'ids and refs'} on resend and restart`, () => {
  const core = createCore(), config = defaultConfig(256000), session = newSession();
  config.compress.minCompressRange = 0;
  const check = (n: number) => message(String(n), 'Checking. '.repeat(500));
  const input = [{ type: 'message', ...user('Start') }, check(0)], wire = responses.decode({ input }, new Set());
  const repeats = [check(1), check(2), check(3)];
  const tail = Array.from({ length: 12 }, (_, i) => ({ type: 'message', ...user(chunk(`tail${i}`)) }));
  // The host replays round records outside its foldable history. Exercise the
  // kernel directly with the decoded rounds to check ref and fold continuity.
  const messages = [...wire.msgs, ...repeats.flatMap(item => wire.round([item], [])), ...wire.round(tail, [])];
  const initial = core.processTurn({ messages, state: session.state, config, tokenCount: 0 });
  session.state = initial.state;
  const ref = initial.state.messageRefs.byRaw[messages[2]!.id]!;
  if (fold) {
    const applied = core.applyCompression({ messages, state: session.state, config, ranges: [{ startRef: ref, endRef: ref,
      summary: 'CHECK_SUMMARY The assistant was checking the same inventory again.' }] });
    assert.equal(applied.result.blocksCreated, 1);
    session.state = applied.state;
  }
  for (const state of [session.state, hydrate(structuredClone(snapshot(session))).state]) {
    const full = responses.decode({ input: [...input, ...repeats, ...tail] }, new Set()).msgs;
    const next = core.processTurn({ messages: full, state, config, tokenCount: 0 });
    if (fold) {
      assert.ok(next.messages.some(m => m.text?.includes('CHECK_SUMMARY')));
      assert.ok(!next.messages.some(m => m.id === full[2]!.id));
    }
    assert.deepEqual(full.map(m => m.id), messages.map(m => m.id));
    assert.deepEqual(next.state.messageRefs, initial.state.messageRefs);
  }
});

test('split part matrix keeps file references before, between and after folded cores', () => {
  const core = createCore({ timestamps: true }), config = defaultConfig(256000);
  config.compress.minCompressRange = 0;
  const file = (file_id: string) => ({ type: 'input_image', file_id });
  const content = [file('LEFT'), ...user(chunk('A')).content, file('MIDDLE'), ...user(chunk('B')).content, file('RIGHT')];
  const middle = [...user(chunk('C')).content, file('BEFORE'), ...user(chunk('D')).content, file('AFTER'), ...user(chunk('E')).content];
  const input = [multipart('HEAD'), { type: 'message', role: 'user', content }, { type: 'message', role: 'user', content: middle },
    ...Array.from({ length: 10 }, (_, i) => multipart(`TAIL${i}`))];
  const wire = responses.decode({ input }, new Set()), messages = wire.msgs;
  const session = newSession();
  const initial = core.processTurn({ messages, state: session.state, config, tokenCount: 0, renderTags: 'text-only' });
  session.state = initial.state;
  const renderer = wire.first(session, initial.messages, defaults, undefined, () => undefined);
  const ref = (i: number) => initial.state.messageRefs.byRaw[messages[i]!.id]!;
  const actual = ([[1, 1], [2, 2], [1, 2], [4, 4]] as const).map(([from, to]) => {
    const applied = core.applyCompression({ messages, state: initial.state, config, ranges: [{ startRef: ref(from), endRef: ref(to),
      summary: 'KEY_SUMMARY This text was reviewed and condensed for the next turn.' }] });
    assert.equal(applied.result.blocksCreated, 1);
    const view = core.processTurn({ messages, state: applied.state, config, tokenCount: 0, renderTags: 'text-only' });
    session.state = view.state;
    const sent = renderer.next(view.messages);
    assert.ok(JSON.stringify(sent) === JSON.stringify(renderer.next(view.messages)));
    const rendered = JSON.stringify(sent.input.slice(2, -10));
    return from === 4 ? rendered.match(/KEY_[CDE]\b|KEY_SUMMARY|BEFORE|AFTER/g)
      : rendered.match(/KEY_[AB]\b|KEY_SUMMARY|LEFT|MIDDLE|RIGHT/g);
  });
  assert.deepEqual(actual, [
    ['KEY_SUMMARY', 'LEFT', 'MIDDLE', 'KEY_B', 'RIGHT'],
    ['LEFT', 'KEY_A', 'MIDDLE', 'RIGHT', 'KEY_SUMMARY'],
    ['KEY_SUMMARY', 'LEFT', 'MIDDLE', 'RIGHT'],
    ['KEY_C', 'BEFORE', 'KEY_SUMMARY', 'AFTER', 'KEY_E'],
  ]);
});

test('every single fold and cross-item ranges render the kernel view once in order', () => {
  const core = createCore({ timestamps: true });
  const config = defaultConfig(256000);
  config.compress.minCompressRange = 0;
  const declaration = { type: 'additional_tools', role: 'developer', tools: [read] };
  const rules = { type: 'message', role: 'developer', content: 'rules' };
  const late = { ...declaration, tools: [{ ...read, name: 'KEY_LATE' }] };
  const update = { type: 'configuration_update', role: 'developer', value: 'KEY_UPDATE' };
  const input = [declaration, rules, multipart('HEAD'), late, message('start', chunk('START')), update, multipart('A', 'B', 'C'),
    { type: 'message', role: 'user', content: [...user(chunk('L')).content, picture('KEY_PIC'), ...user(chunk('R')).content] },
    message('inline', `<think>\n${chunk('THINK')}\n</think>\n${chunk('ANSWER')}`),
    { ...reasoning('plain'), encrypted_content: 'KEY_OPAQUE' }, { ...tool('f'), arguments: chunk('CALL') },
    result('f', [...user(chunk('ONE')).content, ...user(chunk('TWO')).content]),
    { ...reasoning('summary'), summary: [{ type: 'summary_text', text: chunk('VISIBLE') }], encrypted_content: 'encrypted' },
    { ...custom, input: chunk('CUSTOM') }, { ...customOutput, output: chunk('RESULT') },
    ...Array.from({ length: 12 }, (_, i) => message(`tail${i}`, chunk(`TAIL${i}`))), multipart('END')];
  const wire = responses.decode({ input }, new Set());
  const messages = wire.msgs;
  const session = newSession();
  const initial = core.processTurn({ messages, state: session.state, config, tokenCount: 0, renderTags: 'text-only' });
  session.state = initial.state;
  const renderer = wire.first(session, initial.messages, defaults, undefined, () => undefined);
  const limit = messages.findIndex(m => m.text?.includes('KEY_TAIL0'));
  const ranges = Array.from({ length: messages.length - 1 }, (_, i) => [i + 1, i + 1] as const);
  ranges.push([2, 3], [3, 6], [6, 9], [8, 13], [2, limit - 1]);
  const ref = (i: number) => initial.state.messageRefs.byRaw[messages[i]!.id]!;
  const tested = new Set<string>();
  for (const [start, end] of ranges) {
    const range = { startRef: ref(start), endRef: ref(end), summary: 'KEY_SUMMARY All prior details in this span were reviewed.' };
    const applied = core.applyCompression({ messages, state: initial.state, config, ranges: [range] });
    if (!applied.result.blocksCreated) continue;
    tested.add(`${start}-${end}`);
    const view = core.processTurn({ messages, state: applied.state, config, tokenCount: 0, renderTags: 'text-only' });
    session.state = view.state;
    const sent = renderer.next(view.messages);
    const covered = new Set(applied.state.blocks[0]!.effectiveMessageIds);
    assert.ok(view.messages.every(m => !covered.has(m.id)), `covered core survived ${start}-${end}`);
    const all = checkView(sent, renderer.next(view.messages), view.messages, `fold ${start}-${end}`);
    assert.equal(all[1], 'KEY_LATE');
    assert.equal(all[3], 'KEY_UPDATE');
    assert.deepEqual(keys(responseWire(sent).msgs.map(m => m.text)), keys(view.messages.map(m => m.text)));
  }
  const multi = core.applyCompression({ messages, state: initial.state, config,
    ranges: [1, 3].map(i => ({ startRef: ref(i), endRef: ref(i), summary: `KEY_S${i} The previous text was reviewed.` })) });
  assert.equal(multi.result.blocksCreated, 2);
  const merged = core.applyCompression({ messages, state: multi.state, config,
    ranges: [{ startRef: 'b1', endRef: 'b2', summary: 'KEY_MERGE The previous reviews were combined into one record.' }] });
  assert.equal(merged.result.blocksCreated, 1, JSON.stringify(merged.result));
  for (const applied of [multi, merged]) {
    const view = core.processTurn({ messages, state: applied.state, config, tokenCount: 0, renderTags: 'text-only' });
    session.state = view.state;
    const sent = renderer.next(view.messages);
    assert.deepEqual(keys(sent.input).slice(0, applied === multi ? 7 : 5), applied === multi
      ? ['KEY_HEAD', 'KEY_LATE', 'KEY_S1', 'KEY_UPDATE', 'KEY_A', 'KEY_S3', 'KEY_C']
      : ['KEY_HEAD', 'KEY_LATE', 'KEY_MERGE', 'KEY_UPDATE', 'KEY_C']);
    checkView(sent, renderer.next(view.messages), view.messages, 'multi-range or refold');
  }
  for (const key of ['2-2', '3-3', '4-4', '5-5', '7-7', '8-8', '9-9', '2-3', '3-6', '6-9']) assert.ok(tested.has(key), key);
  assert.ok(tested.size >= limit, `${tested.size} ranges tested`);
});

test('emergency truncation and storage never replay removed text from sidecars', () => {
  const long = (key: string) => `KEY_${key} ${'word '.repeat(10000)} KEY_MIDDLE ${'word '.repeat(10000)} KEY_END`;
  const cases = [
    [multipart('BEFORE'), { type: 'message', ...user(long('USER')) }],
    [message('plain', long('PLAIN'))], [message('think', `<think>\nKEY_THOUGHT\n</think>\n${long('INLINE')}`)],
    [tool('long'), result('long', user(long('TOOL')).content)],
    [custom, { ...customOutput, output: long('CUSTOM') }],
  ];
  for (const [index, items] of cases.entries()) for (const storage of index < 3 ? [false] : [false, true]) {
    const input = [multipart('FIRST'), ...items, ...Array.from({ length: 12 }, (_, i) => message(`tail${i}`, `KEY_TAIL${i}`)), multipart('LAST')];
    const wire = responses.decode({ input }, new Set());
    const core = createCore({ timestamps: true }), session = newSession();
    const config = defaultConfig(20000);
    config.ccr!.enabled = storage;
    const turn = core.processTurn({ messages: wire.msgs, state: session.state, config, tokenCount: storage ? 0 : 40000, renderTags: 'text-only' });
    session.state = turn.state;
    const rendered = wire.first(session, turn.messages, { ...defaults, largeResults: storage }, undefined, () => undefined);
    const expected = keys(turn.messages.map(m => m.text));
    assert.ok(!expected.includes('KEY_MIDDLE'), `not clipped ${index} ${storage}`);
    checkView(rendered.body, rendered.next(turn.messages), turn.messages, `case ${index}, storage ${storage}`);
    if (storage) assert.match(JSON.stringify(rendered.body.input), /acp-stored/);
  }
});

test('a prefix that is not the kernel tag cannot revive the annotated original', () => {
  const inline = message('inline', '<think>\nlook\n</think>\nFound it.');
  const wire = responses.decode({ input: [inline] }, new Set());
  const changed = [wire.msgs[0]!, { ...wire.msgs[1]!, text: '<acp tokens="4">m00099</acp>\nFound it.' }];
  const out = wire.first(newSession(), changed, defaults, undefined, () => undefined);
  const item = out.body.input.at(-1);
  assert.equal(typeof item, 'object');
  assert.ok(item && typeof item !== 'string' && !('id' in item));
  assert.equal(item.content, `<think>\nlook\n</think>\n${changed[1]!.text}`);
});

test('partial inline folds keep only the surviving answer or delimited thought', () => {
  const inline = message('inline', '<think>\nlook\n</think>\nFound it.');
  const wire = responses.decode({ input: [inline] }, new Set());
  const out = wire.first(newSession(), wire.msgs, defaults, undefined, () => undefined);
  const remaining = (i: number) => JSON.stringify(out.next([wire.msgs[i]!]).input.at(-1));
  assert.match(remaining(0), /<think>.*look.*<\/think>/);
  assert.doesNotMatch(remaining(0), /Found it/);
  assert.match(remaining(1), /Found it/);
  assert.doesNotMatch(remaining(1), /<think>|look/);
});

test('a hidden round replays inline thinking and the answer exactly once', async t => {
  const inline = message('inline', '<think>\nlook\n</think>\nFound it.');
  assert.equal(responsesToCore({ input: [inline] }).msgs.length, 2);
  const { send, seen } = await setup(t, [stream([inline, call('status', 'acp_status', {})]), done]);
  await send();
  assert.deepEqual(seen[1]!.input.filter(item => item.id === inline.id), [inline]);
});

test('estimated ciphertext cannot train either the image rate or the text ratio', () => {
  const item = { ...reasoning('auto'), encrypted_content: 'z'.repeat(40000) };
  const budget = createBudget();
  budget.usage(22000, budget.sent({ input: [item, custom, customOutput] }));
  assert.equal(budget.save().learned, undefined);
  for (let i = 0; i < 2; i++) budget.usage(20000, budget.sent({ input: [item] }));
  assert.deepEqual(budget.save().ratios, []);
  assert.equal(budget.factor(), 1);
  const { msgs } = responseWire({ input: [item] });
  budget.count({ input: [item] }, msgs);
  assert.equal(msgs[0]?.thinkingTokens, 19999);
});

test('sent context shows configuration and other contentless items as system entries', async () => {
  const sent = sentContexts();
  const input = [{ type: 'configuration_update', reasoning: { effort: 'high' } },
    { type: 'mcp_list_tools', tools: [read] }, { type: 'future_update', value: 42 }];
  sent.save('pi', () => true, { input }, new WeakMap(), true);
  const view = await sent.read('pi');
  assert.ok(view && 'entries' in view && view.entries);
  assert.deepEqual(view.entries.map(e => [e.kind, e.role, e.preview]), input.map(item => ['system', 'system', JSON.stringify(item)]));
});

test('sent context includes estimated reasoning tokens without keeping ciphertext or hiding a summary', async () => {
  const sent = sentContexts();
  const encrypted_content = 'secret'.repeat(1000);
  const input = [{ ...reasoning('a'), encrypted_content }, { ...reasoning('b'), encrypted_content, content: [], summary: [{ type: 'summary_text', text: 'short' }] }];
  sent.save('pi', () => true, { input }, new WeakMap(), true);
  const view = await sent.read('pi');
  assert.ok(view && 'entries' in view);
  assert.deepEqual(view.entries?.map(e => [e.preview, e.tokens]), [['', 1500], ['short', 1502]]);
  const details = await Promise.all(['0', '1'].map(i => sent.read('pi', i, view.version)));
  assert.doesNotMatch(JSON.stringify([view, details]), /secret/);
  assert.partialDeepStrictEqual(details, [{ text: '' }, { text: 'short' }]);
});

test('the sent view reserves pixel costs for user and result images without retaining binary data', async () => {
  const sent = sentContexts();
  const input = [{ type: 'message', role: 'user', content: [picture(image)] }, custom, customOutput];
  sent.save('pi', () => true, { input }, new WeakMap(), true);
  const view = await sent.read('pi');
  assert.ok(view && 'entries' in view && view.entries);
  for (const i of [0, 2]) assert.ok(view.entries[i]!.tokens >= 765);
  assert.ok(!JSON.stringify(view).includes(image));
});

const removal = (id: string, reason = 'prefix_mismatch') => ({ type: 'reasoning', action: 'removed', id, reason });

test('file-id images reserve remote-image cost in bounds and the sent view', async () => {
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'file' }] }];
  const sent = sentContexts();
  sent.save('pi', () => true, { input }, new WeakMap(), true);
  const view = await sent.read('pi');
  assert.ok(view && 'entries' in view && view.entries);
  const base = createBudget().sent({ input }).outbound - responseWire({ input }).msgs[0]!.text!.length - 1;
  assert.deepEqual([base, view.entries[0]!.tokens], [4096, 4098]);
});

const giant = { ...reasoning('old'), encrypted_content: 'z'.repeat(2400000) };

test('removed reasoning cannot clip a reading or inflate the next estimate, even across models', () => {
  const budget = createBudget();
  const body = { model, input: [giant, tool('old')] };
  const expected = createBudget().sent({ input: [tool('old')] }).outbound;
  const first = budget.sent(body);
  budget.member(['old']);
  budget.usage(20000, first, [removal(giant.id)]);
  assert.deepEqual(budget.count(body), { tokenCount: 20000, tokenCountSource: 'usage' });
  assert.partialDeepStrictEqual(budget.save(), { outbound: expected, usageUpper: expected, needleUpper: expected });
  const next = budget.sent({ ...body, model: 'another' });
  assert.equal(next.outbound, expected);
  assert.ok(budget.count(body).tokenCount <= expected);
  budget.usage(20000, next);
  assert.ok(budget.sent(body).outbound >= 600000);
});

test('usage-free removals preserve other measurements and ignore obsolete cycles', () => {
  const budget = createBudget(), body = { input: [reasoning('a'), reasoning('b')] };
  const first = budget.sent(body);
  budget.usage(101, first);
  const next = budget.sent(body);
  budget.usage(0, next, [removal('rs_a')]);
  budget.usage(0, first, [removal('rs_b')]);
  const { msgs } = responseWire(body);
  budget.count(body, msgs);
  assert.deepEqual(msgs.map(m => m.thinkingTokens), [0, 50]);
  assert.equal(budget.baseline(), 101);
  budget.usage(0, budget.sent(body));
  budget.count(body, msgs);
  assert.deepEqual(msgs.map(m => m.thinkingTokens), [0, 50]);
});

test('Codex retries use folded token estimates rather than character bounds across reloads', () => {
  const body = { input: [user('word '.repeat(100_000))] } as ResponsesRequestBody;
  const budget = createBudget();
  budget.usage(120_000, budget.sent(body));
  const failed = budget.sent(body);
  assert.ok(failed.outbound >= 500_000);
  const retry = createBudget();
  retry.restore(budget.save());
  const count = retry.count(body);
  assert.equal(count.tokenCountSource, 'estimate');
  assert.ok(count.tokenCount > 100_000 && count.tokenCount < 160_000);
  assert.equal(retry.status(), count.tokenCount);
  retry.sent(body);
  assert.deepEqual(retry.count(body), count);
  retry.usage(115_000);
  assert.deepEqual(retry.count(body), { tokenCount: 115_000, tokenCountSource: 'usage' });
});

test('without a usage report only the explicitly removed mass leaves the fallback estimate', () => {
  const budget = createBudget();
  const kept = reasoning('keep');
  const body = { input: [giant, kept] };
  const send = budget.sent(body);
  budget.usage(0, send);
  const full = budget.count(body).tokenCount;
  assert.ok(full > 600000);
  budget.usage(0, budget.sent(body, true), [removal(giant.id)]);
  assert.equal(budget.count(body).tokenCount, full - 600000);
  assert.equal(budget.save().outbound, full - 600000 + 1);
  assert.equal(budget.save().sample?.text, full - 600000 + 1);
});

test('sent detail revalues removed reasoning without changing its preview or replay', async () => {
  const sent = sentContexts(), engine = createEngine();
  const item = { ...reasoning('old'), summary: [{ type: 'summary_text', text: 'visible' }], encrypted_content: 'z'.repeat(40000) };
  const input = [developer, user('start'), item, message('answer', 'answer'), user('continue')];
  const begin = () => {
    const turn = engine.beginWith(responses, 'pi', { input } as ResponsesRequestBody);
    sent.save('pi', () => true, turn.body, turn.sentParts, true);
    assert.ok(JSON.stringify(turn.body.input).includes(JSON.stringify(item)));
    return turn;
  };
  async function tokens() {
    const view = await sent.read('pi');
    assert.ok(view && 'entries' in view);
    return view.entries?.find(e => e.preview === 'visible')?.tokens;
  }
  const first = begin();
  assert.equal(await tokens(), 10002);
  first.usage(0, {}, [removal(item.id)]);
  assert.equal(await tokens(), 0);
  const next = begin();
  assert.equal(await tokens(), 0);
  next.usage(20000);
  assert.equal(await tokens(), 10002);
});

test('kernel pressure ignores removed ciphertext on repeated requests', async t => {
  const report = transformed([], [removal(giant.id)], 20000);
  const { send, state } = await setup(t, [report, report, report]);
  const input = history.map(item => 'id' in item && item.id === giant.id ? giant : item);
  for (let i = 0; i < 3; i++) assert.equal((await send({ ...request, input })).status, 200);
  assert.deepEqual(state().analysis.usage.map(s => s.value), [0, 20000, 20000]);
});

for (const tokens of [null, 0]) test(`removed reasoning earns no fold credit with ${tokens} usage`, async t => {
  const replies = tokens === null ? [] : [transformed([call('status', 'acp_status', {})])];
  const { send, state } = await setup(t, [...replies, transformed([fold], [removal('rs_old')], tokens), done]);
  const input = history.map(item => 'id' in item && item.id === 'rs_old' ? { ...giant, encrypted_content: 'z'.repeat(40000) } : item);
  await send({ ...request, input });
  const expected = responseWire({ input: history as ResponsesRequestBody['input'] }).msgs.slice(2, 4)
    .reduce((total, m) => total + countMessageTokens(m), 0);
  assert.equal(state().state.blocks[0]!.compressedTokens, expected);
});

test('reasoning removal reports replace rather than accumulate shares by item id', () => {
  const budget = createBudget();
  const body = { input: [reasoning('a'), reasoning('b')] };
  const shares = (report?: unknown) => {
    budget.usage(101, budget.sent(body), report);
    const { msgs } = responseWire(body);
    budget.count(body, msgs);
    return msgs.map(m => m.thinkingTokens);
  };
  assert.deepEqual(shares([removal('rs_a')]), [0, 100]);
  assert.deepEqual(shares([removal('rs_b', 'turn_boundary')]), [100, 0]);
  assert.deepEqual(shares([removal('rs_a'), removal('rs_b')]), [0, 0]);
  assert.deepEqual(shares(), [50, 50]);
  assert.deepEqual(shares({ malformed: true }), [50, 50]);
  assert.deepEqual(shares([null, 1, {}, { ...removal('rs_a'), action: 'kept' }, { ...removal('rs_b'), type: 'other' }]), [50, 50]);
});

test('removed readable reasoning takes no share of the kept ciphertext or fold credit', () => {
  const budget = createBudget();
  const summary = [{ type: 'summary_text', text: 'readable' }];
  const body = { input: [{ type: 'reasoning', id: 'plain', summary }, { ...reasoning('a'), summary }, reasoning('b')] };
  budget.usage(101, budget.sent(body), [removal('plain'), removal('rs_a')]);
  const { msgs } = responseWire(body);
  budget.count(body, msgs);
  assert.deepEqual(budget.forCompression(msgs).map(m => countMessageTokens(m)), [0, 0, 100]);
  assert.equal(msgs[0]!.text, 'readable');
  budget.usage(101, budget.sent(body));
  budget.refreshThinking(msgs);
  assert.deepEqual(budget.forCompression(msgs).map(m => countMessageTokens(m)), [2, 50, 48]);
});

function transformed(output: Item[], input_transformations?: unknown, tokens: number | null = 120000): Reply {
  const terminal = { type: 'response.completed', response: {
    id: 'resp_1', status: 'completed', output, usage: tokens === null ? undefined : usage(tokens), input_transformations,
  } };
  return res => sse(res).end(event(created) + outputEvents(output) + event(terminal));
}

test('hidden rounds credit no savings for removed reasoning and relay only final transformations', async t => {
  const earlier = [removal('rs_keep')], removed = [removal('rs_old')];
  const { send, state } = await setup(t, [transformed([call('status', 'acp_status', {})], earlier),
    transformed([fold], removed), done, transformed([], earlier)]);
  const input = history.map(item => 'id' in item && item.id === 'rs_old'
    ? { ...item, summary: [{ type: 'summary_text', text: 'This readable summary was removed too.' }] } : item);
  const reply = joined((await send({ ...request, input })).frames);
  assert.ok(!('input_transformations' in reply));
  const expected = responseWire({ input: history as ResponsesRequestBody['input'] }).msgs.slice(2, 4)
    .reduce((total, m) => total + countMessageTokens(m), 0);
  assert.equal(state().state.blocks[0]!.compressedTokens, expected);
  assert.partialDeepStrictEqual(joined((await send({ ...request, input })).frames), { input_transformations: earlier });
});

test('repeated identical encrypted items split the measured remainder exactly once', () => {
  const item = reasoning('same');
  const body = { input: [item, item] };
  const budget = createBudget();
  budget.usage(100, budget.sent(body));
  const { msgs } = responseWire(body);
  budget.count(body, msgs);
  assert.equal(msgs.reduce((sum, m) => sum + countMessageTokens(m), 0), 99);
});

test('summary text and encrypted thinking are each counted once', () => {
  const item = { ...reasoning('auto'), summary: [{ type: 'summary_text', text: 'short' }], encrypted_content: 'z'.repeat(40000) };
  const body = { input: [item] };
  const { msgs } = responseWire(body);
  const m = msgs[0]!;
  assert.equal(m.text, 'short');
  assert.equal(m.thinkingSignature?.length, 40000);
  assert.equal(countMessageTokens(m), 10002);
  const budget = createBudget();
  const sent = budget.sent(body);
  budget.usage(15000, sent);
  budget.count(body, msgs);
  assert.equal(countMessageTokens(m), 15000 - (sent.sample.text - 10002));
  assert.equal(m.text, 'short');
});

test('measured thinking belongs only to the actual wire input, not folded or newly appended items', () => {
  const encrypted = (id: string) => ({ ...reasoning(id), encrypted_content: id.repeat(40000) });
  const old = encrypted('a'), fresh = encrypted('b'), folded = encrypted('c');
  const body = { input: [folded, old, fresh, { type: 'message', ...user('new'.repeat(5000)) }] };
  const budget = createBudget();
  const sent = budget.sent({ input: [old] });
  budget.usage(100, sent);
  const counts = (b: typeof budget) => {
    const { msgs } = responseWire(body);
    b.count(body, msgs);
    return msgs.slice(0, 3).map(m => m.thinkingTokens);
  };
  assert.deepEqual(counts(budget), [10000, 100 - (sent.sample.text - 10000), 10000]);
  const restored = createBudget();
  restored.restore(budget.save());
  assert.deepEqual(counts(restored), [10000, 10000, 10000]);
});

test('encrypted thinking is estimated, then shares measured input without changing ids or wire items', async t => {
  const a = { ...reasoning('a'), encrypted_content: 'a'.repeat(4000) };
  const b = { ...reasoning('b'), encrypted_content: 'b'.repeat(12000) };
  const body = { input: [a, message('a', 'one'), b, message('b', 'two')] };
  const budget = createBudget();
  const sample = budget.sent(body);
  assert.ok(sample.outbound >= 4000);
  const { msgs } = responseWire(body);
  const ids = responsesToCore(body).msgs.map(m => m.id);
  assert.deepEqual(msgs.map(m => m.id), ids);
  const readable = { ...a, summary: [{ type: 'summary_text', text: 'visible thought' }] };
  assert.equal(responseWire({ input: [readable] }).msgs[0]?.text, 'visible thought');
  budget.count(body, msgs);
  assert.equal(msgs[0]!.thinkingTokens, 1000);
  budget.usage(40000, sample);
  const fresh = responseWire(body).msgs;
  budget.count(body, fresh);
  assert.ok(fresh[0]!.thinkingTokens! > 9900);
  assert.ok(Math.abs(fresh[2]!.thinkingTokens! - 3 * fresh[0]!.thinkingTokens!) < 4);
  const { send, seen } = await setup(t, [done, done]);
  const turn = { ...request, input: [developer, user('start'), ...body.input, user('continue')] };
  await send(turn);
  await send(turn);
  for (const wire of seen) {
    assert.deepEqual(wire.input.filter(item => item.type === 'reasoning'), [a, b]);
    assert.match(JSON.stringify(wire.input.at(-1)), /m00006/);
  }
});

test('same-reply usage is credited by the fold before any further request', async t => {
  const { send, state } = await setup(t, [stream([fold], usage(120000)), done]);
  const input = history.map(item => 'id' in item && item.id === 'rs_old' ? { ...reasoning('old'), encrypted_content: 'z'.repeat(16000) } : item);
  await send({ ...request, input });
  assert.ok(state().state.blocks[0]!.compressedTokens > 60000);
});

test('a fold credits measured opaque reasoning and survives adoption by a longer history', async t => {
  const first = { ...reasoning('old'), encrypted_content: 'z'.repeat(16000) };
  const input = history.map(item => 'id' in item && item.id === first.id ? first : item);
  const { send, seen, state } = await setup(t, [stream([message('ok', 'ok')], usage(120000)), stream([fold], usage(0)), done, done]);
  await send({ ...request, input });
  await send({ ...request, input });
  assert.ok(state().state.blocks[0]!.compressedTokens > 60000);
  await send({ ...request, input: [...input, message('later', 'ok'), user('more')] }, 'child');
  assert.match(flat(seen[3]!), /SUMMARY/);
  assert.doesNotMatch(flat(seen[3]!), /zzzz|call_old/);
});

test('a conversation reads events without a content type and rejects a non-stream before sending headers', async t => {
  const complete = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } };
  const { send } = await setup(t, [res => res.end(event(created) + event(complete)), res => res.end('not a stream')]);
  joined((await send()).frames);
  assert.equal((await send()).status, 409);
});

test('large function output is replaced by a reference and retrieved intact', async t => {
  const { send, seen, folder } = await setup(t, [(res, body, n) => {
    const ref = /acp-stored #(m\d+)/.exec(flat(body))?.[1];
    stream([call('retrieve', 'acp_retrieve', { ref })])(res, body, n);
  }, done], { largeResults: true });
  await send({ ...request, input: [developer, user('List crates'), tool('list'), result('list', largeResult)] });
  assert.ok(seen[0]!.tools.some(x => x.name === 'acp_retrieve'));
  assert.match(flat(seen[0]!), /acp-stored #m\d+/);
  const receipt = String(seen[1]!.input.at(-1)?.output);
  assert.match(receipt, /m00003\.txt/);
  assert.equal(readFileSync(join(folder, 'exports', 'm00003.txt'), 'utf8'), largeResult);
});

test('a Codex retry never cuts tool results on an estimate, however large', async t => {
  const long = (n: number) => Array.from({ length: 6500 }, (_, i) => ['alpha', 'river', 'stone', 'cloud', 'paper'][(i * 7 + n + (i >> 3)) % 5]).join(' ');
  const input = [developer, user('Start.'), ...Array.from({ length: 45 }, (_, i) => [tool(`t${i}`), result(`t${i}`, long(i))]).flat(), user('go')];
  const ok = stream([message('end', 'Fine.')], usage(90_000, 80_000));
  const { send, seen } = await setup(t, [ok, res => res.destroy(), ok]);
  for (let i = 0; i < 3; i++) await send({ ...request, input });
  assert.deepEqual(seen.map(b => JSON.stringify(b).split('[truncated for context space]').length - 1), [0, 0, 0]);
});
