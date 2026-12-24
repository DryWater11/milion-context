import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { cases } from './replay-cases.ts';
import { driver, fixtures, listen, normalize, type Body } from './replay-driver.ts';

// P2 accepted-differences rows. Check the assumptions outside the TODOs:
// neither a disappearing reference tool nor a new local one is a free pass.
const allowedDifferences = [
  { tool: 'acp_cache', row: 'Offers acp_cache, a report on prompt-cache hits | Not built' },
  { tool: 'acp_read_original_image', row: 'Offers acp_read_original_image even when jimp is missing and nothing can be shrunk | Offered only with image shrinking on' },
];
function applyAllowances(actual: Body[], expected: Body[]) {
  for (const { tool, row } of allowedDifferences) {
    for (const body of actual) {
      assert(!(body.tools as Body[]).some(t => t.name === tool), `unexpected local tool: ${row}`);
    }
    for (const body of expected) {
      const tools = body.tools as Body[];
      assert.equal(tools.filter(t => t.name === tool).length, 1, `expected one reference tool: ${row}`);
      body.tools = tools.filter(t => t.name !== tool);
    }
  }
}

const pending: Record<string, number> = {
  plain: 3, workflow: 3, nudges: 3, 'compress before marker feedback': 3, 'large-off': 3, 'image-off': 3,
  compress: 4, mixed: 4, failure: 4, decompress: 4, search: 4, status: 4, compaction: 4, 'side-reply': 4,
  subagent: 5, resume: 5, fork: 5,
  large: 6,
};

const read = (name: string) => readFileSync(new URL(`${name}.json`, fixtures), 'utf8');
const strings = JSON.parse(read('strings')) as Record<string, string>;
function fixture(name: string) {
  return JSON.parse(read(name), (_, value: unknown) => {
    if (value && typeof value === 'object' && '$text' in value) {
      const key = value.$text;
      assert(typeof key === 'string' && Object.hasOwn(strings, key), `bad string reference in ${name}`);
      return strings[key];
    }
    return value;
  }) as Body[];
}

// Parsed JSON has no undefined values, so undefined means a missing key,
// array element or entire request. Ignore object key order, not array order.
function firstDifference(a: unknown, b: unknown, path: string): string | undefined {
  if (a === b) return;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const child = Array.isArray(a) ? `${path}[${key}]` : `${path}.${key}`;
      const diff = firstDifference((a as Body)[key], (b as Body)[key], child);
      if (diff) return diff;
    }
    return;
  }
  // Show where long prompts diverge, not two identical opening sentences.
  const left = JSON.stringify(a) ?? '<missing>', right = JSON.stringify(b) ?? '<missing>';
  let i = 0;
  while (i < left.length && left[i] === right[i]) i++;
  const start = Math.max(0, i - 25);
  const excerpt = (s: string) => (start ? '…' : '') + s.slice(start, start + 80) + (s.length > start + 80 ? '…' : '');
  return `${path}: actual ${excerpt(left)}; reference ${excerpt(right)}`;
}

function compare(actual: Body[], expected: Body[]) {
  const differences: string[] = [];
  for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
    const diff = firstDifference(actual[i], expected[i], `$[${i}]`);
    if (diff) differences.push(diff);
  }
  return differences;
}

test('replay billion-context 0.1.219', async t => {
  const replay = await driver(async base => {
    const upstream = createUpstream(base);
    const proxy = createProxy(upstream, () => {});
    const url = await listen(proxy);
    return { url, async close() {
      upstream.destroy();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
    } };
  }, {
    // Only our proxy lacks these continuations. The recorder gets no exceptions.
    decompress: { turn: 2, step: 4 },
    search: { turn: 2, step: 4 },
    status: { turn: 2, step: 4 },
    large: { turn: 2, step: 6 },
  });
  t.after(() => replay.close());
  async function check(name: string, actual: Body[], expected: Body[]) {
    const differences = compare(actual, expected);
    const step = pending[name];
    if (step && !differences.length) assert.fail(`remove the todo for ${name}`);
    await t.test(name, step ? { todo: `step ${step}` } : {}, () => {
      if (differences.length) assert.fail(differences.join('\n'));
    });
  }
  for (const [i, script] of cases.entries()) {
    const expected = fixture(script.name);
    const seen = await replay.play(script, i);
    const actual = JSON.parse(JSON.stringify(seen, (_, v: unknown) => typeof v === 'string' ? normalize(v) : v)) as Body[];
    applyAllowances(actual, expected);
    if (script.name === 'compress') {
      await check('compress before marker feedback', actual.slice(0, 2), expected.slice(0, 2));
    }
    await check(script.name, actual, expected);
  }
});
