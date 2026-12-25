import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, type Turn } from '../src/engine/host.ts';

function session() {
  const engine = createEngine();
  const messages = Array.from({ length: 21 }, (_, i) => ({
    role: i % 2 ? 'assistant' as const : 'user' as const, content: 'x'.repeat(6000) + i,
  }));
  return { messages, begin: () => engine.begin('one', { messages }) };
}

function nudge(turn: Turn) {
  const content = turn.body.messages.at(-1)?.content;
  return typeof content === 'string' ? content : '';
}

function call(turn: Turn, json = '{}') {
  return turn.run([{ name: 'compress', id: 'c', json }])[0]!;
}
function fold(turn: Turn, refs: string, summary = 'Completed the work and recorded all the important details in the report.') {
  return call(turn, JSON.stringify({ content: `${refs}\n${summary}` }));
}

test('non-shrinking folds leave state and breaker untouched, including rewrites', () => {
  const { begin } = session();
  const turn = begin();
  for (let i = 0; i < 3; i++) {
    const result = fold(turn, 'm00002–m00002', 'z'.repeat(7000));
    assert.equal(result.ok, false);
    assert.match(result.text, /no net shrink.*grow the context by 249 token/);
    assert.equal(turn.blocks(), 0);
  }
  assert.match(fold(turn, 'm00002–m00002', 'z'.repeat(6001)).text, /leaves the context size unchanged/);
  assert.doesNotMatch(call(turn).text, /circuit breaker/i);
  assert.ok(fold(turn, 'm00002–m00002').ok);
  assert.match(fold(turn, 'b1–b1', 'z'.repeat(400)).text, /no net shrink/);
  assert.match(JSON.stringify(begin().body.messages), /Completed the work/);
});

test('a covered or protected range is a successful no-op that neither resets nor advances failures', () => {
  const turn = session().begin();
  assert.ok(fold(turn, 'm00002–m00003').ok);
  call(turn);
  for (const refs of ['m00002–m00003', 'm00020–m00021']) {
    const result = fold(turn, refs);
    assert.ok(result.ok);
    assert.match(result.text, /^\[Compression no-op: nothing was folded and nothing failed/);
    assert.match(result.text, /Continue your current task/);
  }
  assert.match(call(turn).text, /failed 2 time\(s\)/);
  assert.match(call(turn).text, /CIRCUIT BREAKER: 3/);
});

test('a kernel rejection tombstones a rewritten ref until its original message returns', () => {
  const { begin, messages } = session();
  begin();
  const removed = messages.splice(7, 1);
  const turn = begin();
  turn.usage(249_000);
  assert.match(fold(turn, 'm00008–m00008').text, /cannot be anchored/);
  assert.doesNotMatch(nudge(begin()), /m00001–m00017/);
  messages.splice(7, 0, ...removed);
  assert.ok(fold(begin(), 'm00008–m00008').ok);
});

test('parse failures escalate once and share the breaker with rescue nudges and gate failures', () => {
  const { begin } = session();
  const turn = begin();
  turn.usage(249_000);
  assert.match(call(turn).text, /empty compress\(\).*Return to the original task/);
  assert.match(call(turn).text, /FAILED again.*failed 2 time\(s\)/);
  assert.match(call(turn).text, /FAILED again.*CIRCUIT BREAKER: 3/);
  assert.match(call(turn).text, /Compression refused: this call carried no usable ranges.*4 consecutive failures/);
  const rescue = begin();
  assert.match(nudge(rescue), /BREAKER RESCUE/);
  rescue.usage(249_000);
  assert.match(fold(rescue, 'm00090–m00091').text, /Compression refused: the compress circuit breaker.*5 consecutive failures/);
  const next = begin();
  assert.doesNotMatch(nudge(next), /BREAKER RESCUE|Context limit reached/);
  assert.ok(fold(next, 'm00002–m00003').ok);
  assert.match(call(next).text, /empty compress\(\)/);
});

test('malformed JSON and invalid ranges receive distinct first-call guidance', () => {
  const turn = session().begin();
  assert.match(call(turn, '{"content": broken').text, /not parseable JSON.*Never send/);
  assert.match(call(turn, '{"content":"bad"}').text, /no valid ranges parsed.*Current compressible ranges.*Re-issue/);
});

test('the breaker survives a small net saving, then expires after ten quiet minutes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const turn = session().begin();
  for (let i = 0; i < 3; i++) call(turn);
  assert.ok(fold(turn, 'm00002–m00002', 'y'.repeat(5000)).ok);
  assert.match(call(turn).text, /still armed \(4 consecutive failures/);
  t.mock.timers.tick(600_001);
  assert.doesNotMatch(call(turn).text, /circuit breaker/i);
});

test('gate diagnostics use live eligible ranges, scrub stale refs and stop advising retries at threshold', () => {
  const turn = session().begin();
  const first = fold(turn, 'm00090–m00091').text;
  assert.match(first, /stale-ref:00090/);
  assert.doesNotMatch(first, /m00090/);
  assert.match(first, /highest ref \(m00021\).*Context snapshot.*Current compressible ranges/);
  assert.match(fold(turn, 'm00090–m00091').text, /Repeat-failure guard/);
  const stop = fold(turn, 'm00090–m00091').text;
  assert.match(stop, /CIRCUIT BREAKER: 3/);
  assert.doesNotMatch(stop, /Context snapshot|Current compressible ranges/);
});

test('a message that cannot be folded stays, and the receipt says why without naming media or upstream issues', () => {
  const { messages } = session();
  const tools = { role: 'system', content: [{ type: 'text', text: 'More tools.' }, { type: 'tool_addition', tool: { name: 'docs' } }] };
  const attachment = { role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }] };
  for (const [kept, visible] of [[tools, /More tools\./], [attachment, /"type":"document"/]] as const) {
    const history = [...messages.slice(0, 3), kept, ...messages.slice(3)] as typeof messages;
    const engine = createEngine();
    const turn = engine.begin('one', { messages: history });
    const result = fold(turn, 'm00002–m00006');
    assert.ok(result.ok);
    assert.match(result.text, /^\[Compressed .* tokens saved\. Kept 1 message\(s\) visible: folding would lose content that cannot be restored \(tool definitions or an attachment\)\.\]/);
    assert.doesNotMatch(result.text, /billion-context|#\d|unrecoverable media/);
    assert.match(JSON.stringify(engine.begin('one', { messages: history }).body.messages), visible);
  }
});
