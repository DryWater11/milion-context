import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempRoot } from './temp.ts';
import { test } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { cases, image, largeResult, type Conversation } from './replay-cases.ts';
import { driver, fixtures, listen, normalize, type Body } from './replay-driver.ts';

// Rows of memory/spec_differences.md. Check the assumptions:
// neither a disappearing reference tool nor a new local one is a free pass.
const allowedDifferences = [
  { tool: 'acp_cache', row: 'Offers acp_cache, a report on prompt-cache hits | Not built' },
  { tool: 'acp_read_original_image', row: 'Offers acp_read_original_image even when jimp is missing and nothing can be shrunk | Offered only with image shrinking on' },
  { report: 'acp_status', row: 'Reference host, SQLite storage and prompt-cache routing | Local host only' },
  { failure: 'compress', row: 'Failed-only assistant prefill | Replay the call and full user-role receipt' },
  { receipt: 'acp_retrieve', row: "Exports a large result or an original image to a shared retrieve/ folder | To the session's own exports/ folder; a different file of that name is never overwritten" },
];

function localStatus(expected: Body[]) {
  const messages = expected.at(-1)!.messages as Body[];
  const [call] = messages.at(-2)!.content as Body[];
  const [result] = messages.at(-1)!.content as Body[];
  assert.equal(call!.name, 'acp_status');
  assert.equal(result!.type, 'tool_result');
  assert.equal(result!.tool_use_id, call!.id);
  const report = result!.content as string;
  const header = 'ACTIVE SURFACE: pack=default | host=billion-context 0.1.219 (9c4e7d4b)';
  const footer = '\n\nSTORAGE — storage: sqlite (unified-only, json envelope off)\n\n' +
    'PCK SELF-STAMPING OFF BY DEFAULT (instance-level, #5079): bili no longer adds OpenAI\'s prompt_cache_key to requests on its own. If your upstream routes prefix cache by this key (relays such as workbuddy panel/hub, account pools), turn it back on: set "promptCache": {"routing": "auto"} in billion-context.json or use the web UI switch (or ACP_PROMPT_CACHE_ROUTING=auto) — otherwise traffic may route randomly and miss the prefix cache. Direct official-API users can ignore this.';
  assert.ok(report.startsWith(header + '\n\n') && report.endsWith(footer));
  result!.content = 'ACTIVE SURFACE: pack=default | host=milion-context' + report.slice(header.length, -footer.length);
}

function failedContinuation(actual: Body[], expected: Body[]) {
  const failure = "Compression FAILED: no valid ranges parsed (kind=content-not-array, dropped=1). Rejected entries: entry 0: line entry: no mNNNNN/bN refs in header. Your 'content' was not plain line-form text: do not JSON-encode anything — each range starts with a header line 'mNNNNN–mNNNNN optional topic' and its summary markdown on the following lines. compress takes ONE 'content' STRING holding every range: each block starts with its header line 'mNNNNN–mNNNNN optional topic' followed by that block's summary markdown. startId/endId are mNNNNN message refs from the conversation (call acp_status to see current refs). Current compressible ranges (use these refs exactly as listed): Compressible ranges (1, oldest first): m00001–m00006  6 msgs  2.1K [tool 0% | text 100%] · 3 user msgs Do not repeat the rejected call unchanged; use only the eligible ranges listed here. Re-issue the compress call using those eligible refs. This failure only concerns the compress call. Return to the original task now and continue it (visible output or a tool call).";
  const recorded = expected[1]!.messages as Body[];
  assert.deepEqual(recorded.at(-1), { role: 'assistant', content: [{ type: 'text', text: `\n❌ [ACP] ${failure}\n` }] });
  const pair = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_compress', name: 'compress', input: { content: 'not a range' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_compress', content: `[${failure}]` }] },
  ];
  assert.deepEqual((actual[1]!.messages as Body[]).slice(-2), pair);
  recorded.splice(-1, 1, ...pair);
}

function localExport(actual: Body[], expected: Body[], root: string, index: number) {
  const result = (bodies: Body[]) => ((bodies[2]!.messages as Body[])[5]!.content as Body[])[0]!;
  const recorded = result(expected);
  const shared = '<TEMP>/billion-context\\retrieve\\m00006.txt';
  const session = `00000000-1234-4123-8123-${String(index * 2).padStart(12, '0')}`;
  const local = join(root, 'sessions', 'unknown-project', session, 'exports', 'm00006.txt');
  assert.equal((recorded.content as string).split(shared).length, 2);
  assert.equal((result(actual).content as string).split(local).length, 2);
  assert.equal(readFileSync(local, 'utf8'), largeResult);
  recorded.content = (recorded.content as string).replace(shared, () => local);
}

function localImage(actual: Body[], expected: Body[], root: string, index: number) {
  const result = (bodies: Body[]) => ((bodies[3]!.messages as Body[]).at(-1)!.content as Body[])[0]!;
  const recorded = result(expected), text = recorded.content as string;
  const session = `00000000-1234-4123-8123-${String(index * 2).padStart(12, '0')}`;
  const name = /m00006-[a-f0-9]{8}\.png/.exec(text)![0];
  const local = join(root, 'sessions', 'unknown-project', session, 'exports', name);
  const shared = /<TEMP>\/billion-context\\retrieve\\img\\[^\\]+\\m00006-[a-f0-9]{8}\.png/;
  assert.match(text, shared);
  assert.equal((result(actual).content as string).split(local).length, 2);
  assert.equal(readFileSync(local, 'base64'), image);
  recorded.content = text.replace(shared, () => local);
}

function applyAllowances({ name, features }: Conversation, actual: Body[], expected: Body[], root: string, index: number) {
  for (const { tool, report, failure, receipt, row } of allowedDifferences) {
    if (receipt) {
      if (name === 'large') localExport(actual, expected, root, index);
      if (name === 'image') localImage(actual, expected, root, index);
      continue;
    }
    if (failure) {
      if (name === 'failure') failedContinuation(actual, expected);
      continue;
    }
    if (report) {
      if (name === 'status') localStatus(expected);
      continue;
    }
    if (tool === 'acp_read_original_image' && features?.images) continue;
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
  const root = tempRoot(t);
  const replay = await driver(async (base, features) => {
    const upstream = createUpstream(base);
    const proxy = createProxy(upstream, () => {}, undefined, root, features);
    const url = await listen(proxy);
    return { url, async close() {
      upstream.destroy();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
    } };
  });
  t.after(() => replay.close());
  async function check(name: string, actual: Body[], expected: Body[]) {
    const differences = compare(actual, expected);
    await t.test(name, () => {
      if (differences.length) assert.fail(differences.join('\n'));
    });
  }
  for (const [i, script] of cases.entries()) {
    const expected = fixture(script.name);
    const seen = await replay.play(script, i);
    const actual = JSON.parse(JSON.stringify(seen, (_, v: unknown) => typeof v === 'string' ? normalize(v) : v)) as Body[];
    applyAllowances(script, actual, expected, root, i);
    if (script.name === 'compress') {
      await check('compress before marker feedback', actual.slice(0, 2), expected.slice(0, 2));
    }
    await check(script.name, actual, expected);
  }
});
