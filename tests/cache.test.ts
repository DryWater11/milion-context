import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cacheReport, readUsage, type Reply } from '../src/engine/cache.ts';

const usage = (input: number, cached: number, five = 0, hour = 0) => ({
  input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: five + hour,
  cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour }, output_tokens: 7,
});
const reply = (at: number, sampleId: string, ...counts: Parameters<typeof usage>): Reply => ({ at, sampleId, ...readUsage(usage(...counts))! });
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.05, `${actual} is not ${expected}`);

const replies = [
  reply(1, 'a', 0, 0, 100_000), reply(2, 'b', 0, 100_000, 10_000),
  reply(3, 'b', 0, 20_000, 42_000), reply(4, 'c', 0, 62_000, 2000),
];
// The same millisecond as the reply that asked for it: the cost belongs to the next one.
const fold = { at: 2, blocks: ['b1'], removed: 50_000, summary: 2000 };

test('a reply is priced by cache lifetime, and one without cache counts is not measured', () => {
  assert.deepEqual(readUsage(usage(10, 500, 100, 200)), { input: 810, cached: 500, paid: 10 + 125 + 400 });
  assert.deepEqual(readUsage({ ...usage(10, 500, 100), cache_creation: undefined }), { input: 610, cached: 500, paid: 135 });
  assert.equal(readUsage({ input_tokens: 10 }), undefined);
  assert.equal(readUsage({ input_tokens: 0, cache_read_input_tokens: 0 }), undefined);
});

test('misses are split into new content, folds and the rest', () => {
  const { totals, hits } = cacheReport(replies, [fold], 'claude-opus-5')!;
  near(totals.hit, 182 / 336 * 100);
  near(totals.fresh, 112 / 336 * 100);
  near(totals.folds, 42 / 336 * 100);
  near(totals.other, 0);
  near(hits.get('b')!, 120 / 172 * 100);
  const expired = cacheReport([...replies, reply(5, 'd', 0, 0, 64_000)], [fold], 'claude-opus-5')!;
  near(expired.totals.other, 64 / 400 * 100);
  assert.equal(cacheReport([], [fold], 'claude-opus-5'), undefined);
});

test('payback uses the read price of the model and the write price that was paid', () => {
  const payback = (model: string, all = replies) => cacheReport(all, [fold], model)!.paybacks[0];
  assert.deepEqual(payback('claude-opus-5'), { cost: 53_300, saving: 4800, needed: 12, after: 2 });
  assert.deepEqual(payback('claude-opus-5-6[1m]'), { cost: 57_900, saving: 2400, needed: 25, after: 2 });
  assert.equal(payback('claude-fable-5-2')!.saving, 1200);
  assert.equal(payback('claude-fable-5-20260601')!.saving, 4800);
  const hour = [reply(1, 'a', 0, 0, 0, 100_000), reply(3, 'b', 0, 20_000, 0, 42_000)];
  assert.equal(payback('claude-opus-5', hour)!.cost, 84_800);
});

test('a fold has no payback before its first reply, without sizes, or when its blocks are gone', () => {
  const later = { ...fold, at: 9 };
  const { paybacks } = cacheReport(replies, [{ at: 2, blocks: ['b1'] }, { ...fold, blocks: [] }, later], 'claude-opus-5')!;
  assert.deepEqual(paybacks, [undefined, undefined, undefined]);
});
