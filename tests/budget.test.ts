import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBudget } from '../src/engine/budget.ts';

function request(chars: number) {
  return { messages: [{ role: 'user' as const, content: 'x'.repeat(chars) }] };
}

test('a session starts unknown; an impossible primary anchor still permits the fresh usage grade', () => {
  const budget = createBudget();
  const large = request(600_000);
  budget.sent(request(10));
  budget.usage(30);
  assert.deepEqual(budget.count(large), { tokenCount: 30, tokenCountSource: 'usage' });
  assert.deepEqual(createBudget().count(large), { tokenCount: 0, tokenCountSource: 'estimate' });
});

test('a send without usage falls back to the smaller of outbound and incoming upper bounds', () => {
  const budget = createBudget();
  budget.sent({ ...request(10), system: [{ type: 'text', text: 'abc' }, { type: 'text', text: '語' }], tools: [{}] });
  budget.usage(0);
  // Wire overhead joins system blocks with one newline: two system tokens plus one tool token.
  assert.deepEqual(budget.count(request(100)), { tokenCount: 13, tokenCountSource: 'estimate' });
  assert.deepEqual(budget.count(request(4)), { tokenCount: 4, tokenCountSource: 'estimate' });
  budget.usage(123);
  assert.deepEqual(budget.count(request(100)), { tokenCount: 123, tokenCountSource: 'usage' });
});

test('a send without a report invalidates both usage paths until the next settlement', () => {
  const budget = createBudget();
  budget.usage(90_000);
  budget.sent(request(10));
  budget.usage(0);
  assert.deepEqual(budget.count(request(4)), { tokenCount: 4, tokenCountSource: 'estimate' });
  assert.equal(budget.status(), 11);
  budget.sent(request(100));
  assert.deepEqual(budget.count(request(600_000)), { tokenCount: 101, tokenCountSource: 'estimate' });
  budget.usage(1);
  budget.sent(request(1596));
  assert.deepEqual(budget.count(request(2000)), { tokenCount: 1597, tokenCountSource: 'estimate' });
  budget.usage(123);
  assert.deepEqual(budget.count(request(100)), { tokenCount: 123, tokenCountSource: 'usage' });
});

test('pending fold credit overrides cycle staleness, including a drained reading', () => {
  const budget = createBudget();
  budget.usage(150);
  budget.sent(request(600_000));
  budget.usage(0);
  budget.credit(70);
  assert.deepEqual(budget.count(request(600_000)), { tokenCount: 80, tokenCountSource: 'usage' });
  budget.credit(80);
  assert.deepEqual(budget.count(request(600_000)), { tokenCount: 0, tokenCountSource: 'usage' });
  budget.materialized();
  assert.deepEqual(budget.count(request(600_000)), { tokenCount: 600_000, tokenCountSource: 'estimate' });
});

test('only reports at least 16 times smaller than a 500k+ outbound bound are clipped', () => {
  const budget = createBudget();
  const body = request(499_999); // Empty tool list contributes one more token.
  budget.sent(request(499_998));
  budget.usage(1);
  assert.equal(budget.count(body).tokenCountSource, 'usage');
  budget.sent(body);
  budget.usage(31_251);
  assert.equal(budget.count(body).tokenCountSource, 'usage');
  budget.usage(31_250);
  assert.deepEqual(budget.count(body), { tokenCount: 499_999, tokenCountSource: 'estimate' });
  budget.sent(body);
  assert.deepEqual(budget.count(body), { tokenCount: 499_999, tokenCountSource: 'estimate' });
});

test('late usage cannot consume the newer calibration sample or undo credit', () => {
  const budget = createBudget();
  const first = budget.sent(request(30_000));
  const second = budget.sent(request(12_000));
  const latest = structuredClone(budget.save());
  budget.usage(4000, first);
  assert.deepEqual(budget.save(), latest);
  budget.usage(3000, second);
  assert.equal(budget.save().usageUpper, latest.outbound);
  assert.deepEqual(budget.save().ratios, [3000 / latest.sample!.text]);
  const pending = budget.sent(request(20_000));
  budget.credit(500);
  budget.usage(9000, pending);
  assert.equal(budget.baseline(), 2500);
  assert.equal(budget.save().credited, true);
});

test('loop sends pair their own upper and sample without demoting the anchor on missing usage', () => {
  const budget = createBudget();
  budget.usage(3000, budget.sent(request(12_000)));
  const missing = budget.sent(request(20_000), true);
  budget.usage(0, missing);
  assert.equal(budget.status(), 3000);
  const next = budget.sent(request(16_000), true);
  budget.usage(4000, next);
  assert.equal(budget.save().usageUpper, next.outbound);
  assert.equal(budget.save().ratios.at(-1), 4000 / next.sample.text);
});

test('fold savings reduce measured usage down to zero, but not the next report', () => {
  const budget = createBudget();
  const body = request(100);
  budget.usage(150);
  budget.credit(70);
  assert.deepEqual(budget.count(body), { tokenCount: 80, tokenCountSource: 'usage' });
  budget.credit(90);
  assert.deepEqual(budget.count(body), { tokenCount: 0, tokenCountSource: 'usage' });
  budget.usage(40);
  assert.deepEqual(budget.count(body), { tokenCount: 40, tokenCountSource: 'usage' });
});

test('estimates include media outside message text and learn from subsequent billing', () => {
  const budget = createBudget();
  const body = { messages: [{ role: 'user' as const, content: [
    { type: 'image' as const, source: { type: 'url', url: 'https://example.org/image' } },
    { type: 'tool_result' as const, tool_use_id: 't', content: [
      { type: 'image' as const, source: { type: 'base64', data: 'R0lGODlhAQABAA==' } },
    ] },
  ] }] };
  budget.sent(body);
  // The top-level [image] placeholder adds seven characters, or two estimated text tokens.
  assert.deepEqual(budget.count(body), { tokenCount: 7 + 4096 + 765, tokenCountSource: 'estimate' });
  budget.usage(503);
  // Each pair now costs 500 image tokens and two text tokens, plus one for tools per send.
  const repeated = (n: number) => ({ messages: Array.from({ length: n }, () => body.messages).flat() });
  budget.sent(repeated(4));
  assert.deepEqual(budget.count(body), { tokenCount: 507, tokenCountSource: 'estimate' });
  budget.sent(repeated(5));
  assert.deepEqual(budget.count(body), { tokenCount: 507, tokenCountSource: 'estimate' });
  budget.usage(503);
  assert.deepEqual(budget.count(body), { tokenCount: 503, tokenCountSource: 'usage' });
});
