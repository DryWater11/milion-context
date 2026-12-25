import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, type Body } from '../src/engine/host.ts';
import { createNudge } from '../src/engine/inject.ts';
import { createReceipts } from '../src/engine/receipt.ts';

test('a committed refold with unchanged nextBlockId resets backoff and the ignored streak', () => {
  const receipts = createReceipts();
  const { append } = createNudge(receipts);
  type Args = Parameters<typeof append>;
  const turn = { messages: [], state: { nextBlockId: 2 }, tokenCount: 205_000,
    nudge: { shouldInject: false, contextUsage: 0.81, tier: null, breakdown: {},
      compressibleRanges: [{ startRef: 'm00002', endRef: 'm00003', tokens: 15000, count: 2 }] } } as unknown as Args[1];
  const config = { nudge: { maxContextLimitPct: 0.85, growthFloor: 60000 }, compress: { minCompressRange: 5000 } } as Args[2];
  const send = () => append([], turn, config).length;
  assert.equal(send(), 1);
  for (let i = 0; i < 3; i++) assert.equal(send(), 0);
  receipts.success(1000);
  assert.equal(send(), 1);
  turn.nudge!.shouldInject = true;
  assert.equal(send(), 1);
});

test('unknown fields survive tagging and round rebuilds without moving signed thinking', () => {
  const signed = { type: 'thinking' as const, thinking: 'a', signature: 'sig', future: 42 };
  const first = { role: 'user' as const, future: 'message', content: [{ type: 'text' as const, text: 'go', citations: [1] }] };
  const turn = createEngine().begin('one', { messages: [first, { role: 'assistant', content: [signed] }] });
  const call = { id: 'c', name: 'acp_status', json: '{}' };
  const next = turn.next([{ type: 'tool_use', name: call.name, id: call.id, input: {}, future: true }], turn.run([call]));
  for (const { messages } of [turn.body, next]) {
    assert.partialDeepStrictEqual(messages[0], { future: 'message', content: [{ citations: [1] }] });
    assert.match(JSON.stringify(messages[0]), /m00001/);
    assert.partialDeepStrictEqual(messages[1], { content: [signed] });
  }
  assert.partialDeepStrictEqual(next.messages[1], { content: [{ id: 'c', future: true }] });
});

test('raw marks displace automatic and retained pins across serialized requests', () => {
  const engine = createEngine();
  const cache_control = { type: 'ephemeral' };
  const text = (text: string) => ({ type: 'text', text, cache_control });
  const source = { type: 'url', url: 'https://example.org/file' };
  const raw = ['document', 'image'].map(type => ({ type, source, cache_control }));
  const send = (messages: unknown[], count: number) => {
    const body = engine.begin('raw', { messages } as Body).body;
    assert.equal(JSON.stringify(body).match(/"cache_control":/g)?.length, count);
  };
  const start = { role: 'user', content: 'start' };
  send([start], 2);
  send([start, { role: 'user', content: raw }], 2);
  send([{ role: 'user', content: [text('start'), text('next'), text('end')] }], 3);
  const history = [{ role: 'user', content: [{ type: 'text', text: 'start' }, { type: 'text', text: 'next' },
    { type: 'text', text: 'end' }, ...raw] }];
  send(history, 4);
  send([...history, { role: 'system', output_config: { effort: 'high' }, content: [text('a'), text('b')] },
    { role: 'assistant', content: 'answer' }], 4);
});

test('tools declared in the middle of a conversation survive every fold around them', () => {
  const declare = (name: string) => ({ role: 'system', content: [{ type: 'text', text: 'More tools.' },
    { type: 'tool_addition', tool: { type: 'tool_definition', definition: { name, input_schema: { type: 'object' } } } }] });
  const user = (i: number) => ({ role: 'user', content: 'x'.repeat(6000) + i });
  const reply = (i: number) => ({ role: 'assistant', content: 'y'.repeat(6000) + i });
  const rest = Array.from({ length: 18 }, (_, i) => i % 2 ? reply(i + 10) : user(i + 10));
  const early = declare('early'), late = declare('late');
  const note = { role: 'system', content: 'A plain note.' };
  const layouts = [
    [user(0), early, reply(1), ...rest],
    [user(0), reply(1), user(2), early, reply(3), ...rest],
    [user(0), early, reply(1), user(2), late, reply(3), ...rest],
    [user(0), early, note, reply(1), ...rest],
  ];
  for (const [i, messages] of layouts.entries()) {
    const declared = messages.filter(m => m === early || m === late);
    for (let start = 1; start <= 6; start++) for (let end = start; end <= 9; end++) {
      const engine = createEngine();
      const turn = engine.begin('one', { messages } as Body);
      assert.deepEqual(turn.body.messages.filter(m => m.role === 'system').length, messages.filter(m => m.role === 'system').length);
      const content = `m0000${start}–m0000${end}\nCompleted the work and recorded all the important details in the report.`;
      const call = { id: 'c', name: 'compress', json: JSON.stringify({ content }) };
      const results = turn.run([call]);
      const next = turn.next([{ type: 'tool_use', name: call.name, id: call.id, input: {} }], results);
      for (const { messages: sent } of [next, engine.begin('one', { messages } as Body).body]) {
        const where = `layout ${i}, m${start} to m${end}`;
        assert.deepEqual(sent.filter(m => JSON.stringify(m).includes('tool_addition')), declared, where);
        // The API takes a system message only after a user message and before a reply or the end.
        for (const [at, m] of sent.entries()) {
          if (m.role !== 'system') continue;
          assert.equal(sent.slice(0, at).findLast(other => other.role !== 'system')?.role, 'user', where);
          assert.notEqual(sent.slice(at).find(other => other.role !== 'system')?.role, 'user', where);
        }
      }
    }
  }
});

test('a sent nudge counts toward the following estimate when no usage arrives', () => {
  const engine = createEngine();
  const messages: Body['messages'] = Array.from({ length: 45 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(4550) + i,
  }));
  const tail = () => engine.begin('wire', { messages }).body.messages.at(-1)?.content;
  tail();
  assert.match(tail() as string, /efficiency nudge/);
  // The prepared history alone is below 85%; the extra nudge takes the send above it.
  messages.push({ role: 'user', content: 'a'.repeat(40_000) });
  assert.match(tail() as string, /Context limit reached/);
});

function longHistory(): Body {
  return { messages: [
    { role: 'user', content: 'start' }, { role: 'assistant', content: 'abc '.repeat(50_000) },
    ...Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 ? 'assistant' as const : 'user' as const, content: 'more words '.repeat(1200) + i,
    })),
    { role: 'user', content: 'continue' },
  ] };
}

test('a failed compress round does not consume the next first-sight nudge', () => {
  const engine = createEngine();
  const begin = () => engine.begin('failed', longHistory());
  const turn = begin();
  turn.usage(150_000);
  const call = { name: 'compress', id: 'bad', json: '{}' };
  const results = turn.run([call]);
  assert.equal(results[0]?.ok, false);
  const next = turn.next([{ type: 'tool_use', name: call.name, id: call.id, input: {} }], results);
  assert.doesNotMatch(JSON.stringify(next.messages), /First-sight digestion/);
  turn.usage(150_000);
  assert.match(JSON.stringify(begin().body.messages), /First-sight digestion/);
});

test('a 429 rolls back growth stamps through the held retry; a 500 does not', () => {
  for (const status of [429, 500]) {
    const engine = createEngine();
    const begin = () => engine.begin('reject', longHistory());
    begin().usage(100_000);
    begin().usage(190_000);
    const rejected = begin();
    assert.match(JSON.stringify(rejected.body.messages), /efficiency nudge/);
    rejected.response(status);
    const retry = begin();
    assert.doesNotMatch(JSON.stringify(retry.body.messages), /efficiency nudge/);
    retry.usage(190_000);
    assert.equal(JSON.stringify(begin().body.messages).includes('efficiency nudge'), status === 429);
  }
});

function meter() {
  const engine = createEngine();
  const history = longHistory();
  return (tokens: number) => {
    const turn = engine.begin('one', history);
    turn.usage(tokens);
    const tail = turn.body.messages.at(-1)!;
    return tail.role === 'user' && typeof tail.content === 'string' ? tail.content : '';
  };
}

test('pressure between kernel nudges requires a fresh sample and backs off for ten minutes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const read = meter();
  assert.equal(read(204_799), '');
  assert.match(read(204_799), /First-sight digestion/);
  assert.equal(read(204_800), '');
  assert.match(read(204_800), /Per-summary length budget/);
  assert.equal(read(204_800), '');
  t.mock.timers.tick(600_000);
  assert.match(read(204_800), /ACP marker integrity/);
});

test('five ignored emergency nudges suppress delivery until the cooldown expires', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const read = meter();
  assert.equal(read(249_000), '');
  for (let i = 0; i < 5; i++) assert.match(read(249_000), /Context limit reached/);
  assert.equal(read(249_000), '');
  t.mock.timers.tick(600_000);
  read(249_000); // The reference checks for expiry after deciding this request.
  assert.match(read(249_000), /Context limit reached/);
});

test('only long unsigned reasoning before a closed compress pair is dropped', () => {
  const thinking = 'private'.repeat(300);
  const assistant = { role: 'assistant' as const, content: [
    { type: 'thinking' as const, thinking },
    { type: 'text' as const, text: 'about to fold' },
    { type: 'tool_use' as const, name: 'compress', id: 'c', input: {} },
  ] };
  const pair = [assistant, { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'c', content: 'ok' }] }];
  const render = (tail: Body['messages']) => JSON.stringify(createEngine().begin('one', { messages: [...pair, ...tail] }).body.messages);
  assert.ok(render([]).includes(thinking));
  assert.ok(!render([{ role: 'assistant', content: 'done' }]).includes(thinking));
  for (const block of [{ type: 'thinking' as const, thinking: '', signature: 'signed' },
    { type: 'redacted_thinking' as const, data: 'opaque' }]) {
    const rendered = render([{ role: 'assistant', content: [block] }]);
    assert.ok(rendered.includes(thinking));
    assert.ok(rendered.includes(JSON.stringify(block)));
  }
});

test('a signed reply retains its signature and redacted blocks but not unsigned reasoning on rebuild', () => {
  const turn = createEngine().begin('one', { messages: [{ role: 'user', content: 'go' }] });
  const call = { id: 'c', name: 'acp_status', json: '{}' };
  const signed = { type: 'thinking', thinking: 'a', signature: 'seal' };
  const redacted = { type: 'redacted_thinking', data: 'opaque' };
  const tool = { type: 'tool_use', id: call.id, name: call.name, input: {} };
  const next = turn.next([signed, { type: 'thinking', thinking: 'unsigned' }, redacted, tool], turn.run([call]));
  assert.deepEqual(next.messages.at(-2)?.content, [signed, redacted, tool]);
});
