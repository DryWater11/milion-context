import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { image, text } from './replay-cases.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

const reader = 'acp_read_original_image';
const original = Buffer.from(image, 'base64');
const hash = createHash('sha256').update(original).digest('hex');
const receipt = `Billion original image receipt v1 sha256=${hash}`;
const picture = (data = image, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data } });
const tool = (name: string, input: object, id = 'call') => ({ type: 'tool_use', id, name, input });
const read = (ref: string) => tool(reader, { ref });
const user = (...content: object[]) => ({ role: 'user', content });
const assistant = (...content: object[]) => ({ role: 'assistant', content });
const scan = (name: string, ...content: object[]) => [assistant(tool(name, {}, 'scan')),
  user({ type: 'tool_result', tool_use_id: 'scan', content: [...content, picture()] })];
const history = [assistant(text('Show the label.')), user(text('Compare these.'), picture()), ...scan('Read')];
const later = [...history, assistant(text('They match.')), user(text('Check again.'))];

type Block = { type: string; text?: string; source?: ReturnType<typeof picture>['source']; tool_use_id?: string; content?: string | Block[] };
type Body = { trace: number; messages: { role: string; content: string | Block[] }[]; tools: { name: string }[] };
const blocks = (body: Body) => body.messages.flatMap(m => typeof m.content === 'string' ? [] : m.content);
function nested(body: Body) {
  const parts = blocks(body).find(b => b.tool_use_id === 'scan')?.content;
  assert.ok(Array.isArray(parts));
  return parts;
}
function result(body: Body) {
  const value = blocks(body).find(b => b.tool_use_id === 'call')?.content;
  assert.ok(typeof value === 'string');
  return value;
}
function resized(parts: Block[]) {
  const index = parts.findIndex(b => b.type === 'image');
  const source = parts[index]?.source;
  assert.ok(source && source.data.length < image.length);
  assert.equal(source.media_type, 'image/png');
  const bytes = Buffer.from(source.data, 'base64');
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1600, 2]);
  const note = parts[index + 1]?.text ?? '';
  assert.match(note, /\[bili\]\[resized\].*1600×2.*3200×4/);
  const ref = /acp_read_original_image\("(m\d+)"\)/.exec(note)?.[1];
  assert.ok(ref);
  return { data: source.data, ref };
}

async function setup(t: TestContext) {
  const root = tempRoot(t);
  const folder = join(root, 'sessions', 'unknown-project', 'main');
  const dir = join(folder, 'exports');
  const state = () => readFileSync(join(folder, 'state.json'), 'utf8');
  type Script = { seen: Body[]; call?: ReturnType<typeof tool>; pause?: () => Promise<void> };
  const scripts: Script[] = [];
  const fake = createServer((req, res) => void readText(req).then(async raw => {
    const body = JSON.parse(raw) as Body;
    const script = scripts[body.trace]!;
    const first = !script.seen.length;
    script.seen.push(body);
    if (first) await script.pause?.();
    const call = first && script.call;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content: [call || text('ok')], stop_reason: call ? 'tool_use' : 'end_turn', usage: { input_tokens: 24000 } }));
  }));
  const base = await listen(fake);
  t.after(() => { fake.close(); fake.closeAllConnections(); });
  async function start(images?: boolean, largeResults = false) {
    const upstream = createUpstream(base);
    const proxy = createProxy(upstream, () => {}, () => {}, root, images === undefined ? undefined : { images, largeResults });
    t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.destroy(); });
    const url = new URL('/v1/messages', await listen(proxy));
    const send = async (messages: object[] = history, call?: ReturnType<typeof tool>, pause?: () => Promise<void>, signal?: AbortSignal) => {
      const seen: Body[] = [];
      const trace = scripts.push({ seen, call, pause }) - 1;
      const response = await fetch(url, { method: 'POST', signal, headers: {
        'x-claude-code-session-id': 'main', 'x-claude-code-request-class': 'main',
      }, body: JSON.stringify({ model: 'test', messages, trace, max_tokens: 1000 }) });
      const reply = await response.text();
      assert.equal(response.status, 200, reply);
      assert.equal(seen.length, call ? 2 : 1, reply);
      for (const body of seen) {
        assert.equal(body.messages.at(-1)?.role, 'user');
        for (const part of blocks(body)) if (part.type === 'text') assert.ok(part.text);
      }
      return { first: seen[0]!, last: seen.at(-1)!, reply };
    };
    return Object.assign(send, { proxy });
  }
  return { start, dir, state };
}

test('off by default and after resume: both originals, no notes, tool or exports', async t => {
  const { start, dir, state } = await setup(t);
  for (const images of [undefined, true, false]) {
    const send = await start(images);
    const { first } = await send();
    assert.equal(first.tools.some(b => b.name === reader), !!images);
    if (images) resized(blocks(first));
    else {
      for (const parts of [blocks(first), nested(first)]) assert.deepEqual(parts.find(b => b.type === 'image')?.source, picture().source);
      assert.doesNotMatch(JSON.stringify(first.messages), /\[bili\]|acp_read_original_image/);
    }
    assert.ok(!state().includes(image));
    assert.ok(!existsSync(dir));
  }
});

test('user and tool images keep their bytes and refs across concurrent requests, turns, restart and read rounds', async t => {
  const { start, dir, state } = await setup(t);
  const send = await start(true);
  const [a, b] = await Promise.all([send(), send()]);
  const label = resized(blocks(a.first)), scanLabel = resized(nested(a.first));
  assert.equal(label.data, scanLabel.data);
  assert.notEqual(label.ref, scanLabel.ref);
  function check(body: Body) {
    assert.deepEqual(resized(blocks(body)), label);
    assert.deepEqual(resized(nested(body)), scanLabel);
  }
  check(b.first);
  check((await send(later)).first);
  const resume = await start(true);
  const files = new Set<string>();
  for (const { ref } of [label, scanLabel, label]) {
    const { first, last, reply } = await resume(later, read(ref));
    assert.ok(reply.includes(`📦 [ACP] Original image for ${ref} restored`));
    check(first);
    check(last);
    const name = `${ref}-${hash.slice(0, 8)}.png`;
    files.add(name);
    const path = join(dir, name);
    assert.ok(result(last).includes(`Original image for ${ref} restored`));
    assert.ok(result(last).includes(`Local copy: ${path}.`));
    assert.ok(result(last).endsWith(receipt));
    const parts = blocks(last);
    const index = parts.findIndex(b => b.tool_use_id === 'call');
    assert.deepEqual(parts[index + 1]?.source, picture().source);
    assert.doesNotMatch(parts[index + 2]?.text ?? '', /\[resized\]/);
    assert.deepEqual(readFileSync(path), original);
    assert.deepEqual(readdirSync(dir).sort(), [...files].sort());
    assert.ok(!state().includes(image));
  }
});

test('a protected tool result keeps its image and document without a BLOCKED note', async t => {
  const { start } = await setup(t);
  const send = await start(true);
  const document = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Manifest' } };
  const { first } = await send([user(text('Inspect.')), ...scan('Read', document)]);
  assert.deepEqual(nested(first), [document, picture()]);
});

test('a disconnected waiter skips decoding and releases the session queue', { timeout: 5000 }, async t => {
  const { start } = await setup(t);
  const send = await start(true);
  const { Jimp } = await import('jimp');
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const decode = Jimp.read.bind(Jimp);
  const reads = t.mock.method(Jimp, 'read', async (data: Buffer) => {
    entered.resolve();
    await resume.promise;
    return decode(data);
  });
  // Distinct payloads avoid the shared encode cache.
  const request = (id: number) => [user(picture(Buffer.concat([original, Buffer.from([id])]).toString('base64')))];
  const first = send(request(1));
  await entered.promise;
  const abort = new AbortController(), closed = Promise.withResolvers<void>();
  send.proxy.once('request', (req, res) => {
    req.once('end', () => setImmediate(() => abort.abort()));
    res.once('close', closed.resolve);
  });
  try {
    await assert.rejects(send(request(2), undefined, undefined, abort.signal), { name: 'AbortError' });
    await closed.promise;
  } finally { resume.resolve(); }
  await first;
  await send([user(text('Continue.'))]);
  assert.equal(reads.mock.callCount(), 1);
});

test('small, low-benefit, unsupported and damaged images pass through without notes', async t => {
  const { start } = await setup(t);
  const send = await start(true);
  const { Jimp } = await import('jimp');
  const solid = async (width: number, mime: 'image/png' | 'image/gif') =>
    picture((await new Jimp({ width, height: 4, color: 0xffffffff }).getBuffer(mime)).toString('base64'), mime);
  // Removing one column of a solid PNG cannot save 20%. Keep the damaged PNG's oversized header intact.
  const pictures = [await solid(4, 'image/png'), await solid(1601, 'image/png'), await solid(3200, 'image/gif'),
    picture('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'image/webp'), picture(image.slice(0, 80))];
  const { first } = await send([user(text('Inspect.'), ...pictures)]);
  assert.deepEqual(blocks(first).filter(b => b.type === 'image').map(b => b.source), pictures.map(p => p.source));
  assert.doesNotMatch(JSON.stringify(first.messages), /\[resized\]/);
});

test('both features: byte-gated JPEG keeps its size at quality 80 and BMP shrinks to the edge limit', async t => {
  const { start } = await setup(t);
  const send = await start(true, true);
  const { Jimp } = await import('jimp');
  const pixels = new Jimp({ width: 256, height: 256 });
  for (let i = 0; i < pixels.bitmap.data.length; i++) pixels.bitmap.data[i] = (i * 113 ^ i >> 7) & 255;
  const jpeg = await pixels.getBuffer('image/jpeg', { quality: 100 });
  assert.ok(jpeg.length > 100 * 1024);
  const expected = await (await Jimp.read(jpeg)).getBuffer('image/jpeg', { quality: 80 });
  const bmp = await new Jimp({ width: 3200, height: 8, color: 0xffffffff }).getBuffer('image/bmp');
  const { first } = await send([user(text('Inspect.'), picture(jpeg.toString('base64'), 'image/jpeg'), picture(bmp.toString('base64'), 'image/bmp'))]);
  assert.deepEqual(first.tools.slice(-2).map(b => b.name), ['acp_retrieve', reader]);
  const sources = blocks(first).filter(b => b.type === 'image').map(b => b.source!);
  assert.ok(sources[0]!.data === expected.toString('base64'));
  const result = await Jimp.read(Buffer.from(sources[1]!.data, 'base64'));
  assert.deepEqual([result.width, result.height], [1600, 4]);
});

test('a reader tool result or a matching receipt protects the original, not an unrelated digest', async t => {
  const { start } = await setup(t);
  const send = await start(true);
  for (const pair of [scan(reader), scan('Read', text(`Local copy.\n${receipt}`))]) {
    const { first } = await send([user(text('Inspect.')), ...pair]);
    assert.deepEqual(nested(first).find(b => b.type === 'image')?.source, picture().source);
    assert.doesNotMatch(JSON.stringify(first.messages), /\[resized\]/);
  }
  const wrong = receipt.replace(hash, '0'.repeat(64));
  resized(nested((await send([user(text('Inspect.')), ...scan('Read', text(`Local copy.\n${wrong}`))])).first));
});

test('unknown ref and failed export return failures without attaching the original', async t => {
  const { start, dir } = await setup(t);
  const send = await start(true);
  const missing = await send(history, read('m99999'));
  assert.match(result(missing.last), /no original image stored for m99999/);
  assert.ok(!existsSync(dir));
  const { ref } = resized(blocks(missing.first));
  writeFileSync(dir, 'blocked');
  const failed = await send(history, read(ref));
  assert.match(result(failed.last), /FAILED/);
  assert.ok(result(failed.last).length < 500);
  assert.equal(readFileSync(dir, 'utf8'), 'blocked');
  for (const { last } of [missing, failed]) assert.ok(!JSON.stringify(last.messages).includes(image));
});

test('a committed compress rebuilds the outgoing copy with the same resized image and note', async t => {
  const { start } = await setup(t);
  const send = await start(true);
  const old = 'Stock verified. '.repeat(375).trim();
  const messages = [user(text('Start.')), assistant(text(old)), user(text('Count the crates.')),
    ...Array.from({ length: 8 }, (_, i) => (i % 2 ? user : assistant)(text(`recent ${i} ${'ledger '.repeat(2500)}`))),
    assistant(text('Show the label.')), user(text('Check.'), picture())];
  const { first, last } = await send(messages, tool('compress', {
    content: 'm00002–m00003 Inventory\nThe assistant checked the inventory and the user requested a crate count.',
  }));
  assert.match(result(last), /Compressed/);
  assert.ok(JSON.stringify(first.messages).includes(old));
  assert.ok(!JSON.stringify(last.messages).includes(old));
  assert.deepEqual(resized(blocks(last)), resized(blocks(first)));
});

test('a read overtaken by compact cannot export or save the old original', async t => {
  const { start, dir, state } = await setup(t);
  const send = await start(true);
  const { ref } = resized(blocks((await send()).first));
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const pending = send(later, read(ref), () => { entered.resolve(); return resume.promise; });
  await entered.promise;
  await send([user(text('This session is being continued from a previous conversation that ran out of context. Summary: labels.'))]);
  const compacted = state();
  resume.resolve();
  const { last } = await pending;
  assert.match(result(last), /FAILED.*compact/i);
  assert.ok(!JSON.stringify(last.messages).includes(image));
  assert.ok(!existsSync(dir));
  assert.equal(state(), compacted);
});
