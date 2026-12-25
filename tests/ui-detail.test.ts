import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, get, type IncomingMessage } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import threads, { type WorkerOptions } from 'node:worker_threads';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createProxy } from '../src/proxy.ts';
import { createConfig } from '../src/config.ts';
import { createEngine } from '../src/engine/host.ts';
import { openStore, projectName } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';
import { mergedSession } from './ui-fixture.ts';

async function setup(t: TestContext, fake = createServer()) {
  const root = tempRoot(t);
  writeFileSync(join(root, '.milion-context.json'), JSON.stringify({ models: { test: { modelContextLimit: 100_000, maxContextPercent: 70 } } }));
  const { resolve } = createConfig(root);
  const server = createProxy(createUpstream(await listen(fake)), () => {}, undefined, root, resolve);
  t.after(() => {
    server.shutdown();
    fake.close();
    fake.closeAllConnections();
  });
  const url = await listen(server);
  const headers = { 'Sec-Fetch-Site': 'same-origin', 'X-MC-Control': '1' };
  async function read(path: string, status = 200) {
    const req = get(new URL(`/_mc/api/sessions/${path}`, url), { headers });
    const [res] = await once(req, 'response') as [IncomingMessage];
    const body = await text(res);
    assert.equal(res.statusCode, status, path);
    return { body, type: res.headers['content-type'] };
  }
  return { root, url, read, server, resolve, headers, ...mergedSession(root) };
}

test('detail shows both folds, merged and inactive blocks, and a separate agent', async t => {
  const { read, data, store } = await setup(t);
  const { body } = await read('review');
  assert.doesNotMatch(body, /Original first|Original second/);
  const detail = JSON.parse(body) as { version: string; created: string; size: number; lastUse: number; blocks: { after: number }[] };
  assert.equal(new Date(detail.created).toISOString(), detail.created);
  assert.ok(detail.size > 0 && detail.lastUse >= Date.parse(detail.created));
  assert.partialDeepStrictEqual(detail, { id: 'review', label: 'Review changes', model: 'test',
    modelContextLimit: 100_000, maxContextPercent: 70, agents: [{ id: 'worker', label: 'Inspect files' }],
    samples: data.analysis.usage, folds: data.analysis.folds.map((fold, i) => ({ ...fold, blocks: i ? ['b3'] : ['b1', 'b2'] })),
    blocks: data.state.blocks.map(b => ({ id: b.blockId, topic: b.topic, summary: b.summary, active: b.active,
      before: b.compressedTokens, at: b.createdAt, tier: b.tier, startRef: b.startRef, endRef: b.endRef, merged: b.directBlockIds })) });
  assert.ok(detail.blocks.every(b => b.after > 0 && b.after < 2000));
  const agent = JSON.parse((await read('review/worker')).body) as { label: string; blocks: unknown[] };
  assert.equal(agent.label, 'Inspect files');
  assert.deepEqual(agent.blocks, []);
  const original = await read('review/blocks/b3/originals');
  assert.match(original.type!, /^text\/plain\b/);
  assert.equal(original.body, 'Original first\n\nOriginal second');
  for (const path of ['missing', 'review/missing', 'review/blocks/b4/originals', 'review/worker/blocks/b1/originals']) {
    await read(path, 404);
  }
  assert.ok(typeof detail.version === 'string' && detail.version);
  const poll = `review?version=${encodeURIComponent(detail.version)}`;
  await read(poll, 204);
  data.state.blocks[2]!.summary = 'Updated summary';
  store.save(data);
  assert.match((await read(poll)).body, /Updated summary/);
});

test('detail uses global limits for a parent without a directory, but agents inherit from parents', async t => {
  const { root, read, data } = await setup(t);
  const body = { model: 'test', messages: [{ role: 'user' as const, content: 'Task' }] };
  openStore('global', undefined, body, () => {}, root).save(data);
  openStore('global', 'local', { ...body, system: `cwd: ${root}` }, () => {}, root).save(data);
  openStore('review', 'inherited', body, () => {}, root).save(data);
  for (const [path, modelContextLimit] of [['global', 256000], ['global/local', 100000], ['review/inherited', 100000]] as const) {
    assert.partialDeepStrictEqual(JSON.parse((await read(path)).body), { modelContextLimit });
  }
});

for (const [name, ranges, expected] of [
  ['merge', ['m00002–m00003', 'm00004–m00005', 'b1–b2'], [2, 3, 4, 5]],
  ['mixed merge', ['m00003–m00004', 'm00007–m00008', 'm00002–m00009'], [2, 3, 4, 5, 6, 7, 8, 9]],
  ['nested merge', ['m00002–m00003', 'm00004–m00005', 'b1–b2', 'b3–m00007'], [2, 3, 4, 5, 6, 7]],
] as const) test(`${name} returns original messages once in conversation order`, async t => {
  const { root, read } = await setup(t);
  const messages = Array.from({ length: 31 }, (_, i) => ({
    role: i % 2 ? 'assistant' as const : 'user' as const,
    content: `Entry ${i + 1}: ` + 'x'.repeat(6000) + (i === 1 ? '\n\n[user]\nQuoted label' : ''),
  }));
  const body = { model: 'test', system: `cwd: ${root}`, messages };
  const store = openStore('merge', undefined, body, () => {}, root);
  const engine = createEngine();
  const summary = 'Both inventories were checked and recorded in the stock ledger.';
  const [left, right, both, nested] = ranges;
  for (const content of [`${left} Left\n${'left summary '.repeat(35)}\n${right} Right\n${'right summary '.repeat(35)}`,
    `${both} Both\n${summary.repeat(4)}`, ...(nested ? [`${nested} Final\n${summary}`] : [])]) {
    const turn = engine.begin('merge', body, store);
    const results = turn.run([{ name: 'compress', id: 'c', json: JSON.stringify({ content }) }]);
    assert.ok(results[0]!.ok, results[0]!.text);
    turn.feedback(results);
  }
  const original = await read(`merge/blocks/b${ranges.length}/originals`);
  assert.deepEqual(original.body.match(/Entry \d+:/g), expected.map(i => `Entry ${i}:`));
  assert.ok(original.body.indexOf('Quoted label') > 0 && original.body.indexOf('Quoted label') < original.body.indexOf('Entry 3:'));
  assert.doesNotMatch(original.body, /missing|summary|inventories/);
});

test('a partial archive returns surviving originals and warns, an empty one returns 404', async t => {
  const { read, store, data } = await setup(t);
  delete data.archive.blocks.b1;
  store.save(data);
  const { body } = await read('review/blocks/b3/originals');
  assert.match(body, /missing/);
  assert.match(body, /Original second/);
  delete data.archive.blocks.b2;
  store.save(data);
  await read('review/blocks/b3/originals', 404);
});

test('a rewrite links both saved folds to the same block', async t => {
  const { root, read } = await setup(t);
  const messages = Array.from({ length: 21 }, (_, i) => ({
    role: i % 2 ? 'assistant' as const : 'user' as const, content: 'x'.repeat(6000) + i,
  }));
  const body = { model: 'test', system: `cwd: ${root}`, messages };
  const store = openStore('rewrite', undefined, body, () => {}, root);
  const turn = createEngine().begin('rewrite', body, store);
  const summary = 'Completed the work and recorded the details in the report.';
  for (const [name, input] of [
    ['compress', { content: `m00002–m00002\n${summary} The report is ready for review.` }],
    ['decompress', { blockId: 'b1' }],
    ['compress', { content: `m00002–m00002\n${summary}` }],
  ] as const) {
    const results = turn.run([{ name, id: 'c', json: JSON.stringify(input) }]);
    assert.ok(results[0]!.ok, results[0]!.text);
    turn.feedback(results);
  }
  const detail = JSON.parse((await read('rewrite')).body) as { folds: { blocks: string[] }[]; blocks: { summary: string }[] };
  assert.deepEqual(detail.blocks.map(b => b.summary), [summary]);
  assert.deepEqual(detail.folds.map(f => f.blocks), [['b1'], ['b1']]);
});

test('only legacy folds infer blocks from timestamps, and missing IDs are omitted', async t => {
  const { read, data, store } = await setup(t);
  data.analysis.folds[0]!.at += 5;
  data.analysis.folds[1]!.blockIds = ['b1', 'gone'];
  store.save(data);
  const detail = JSON.parse((await read('review')).body) as { folds: { blocks: string[] }[] };
  assert.deepEqual(detail.folds.map(f => f.blocks), [['b1', 'b2'], ['b1']]);
});

test('polling sees changed limits, missing metadata and a fold left after compaction', async t => {
  const { root, read, store, data } = await setup(t);
  const folder = join(root, 'sessions', projectName(root), 'review');
  symlinkSync(join(folder, 'agents', 'worker'), join(folder, 'agents', 'alias'), 'junction');
  await read('review/alias', 404);
  const { version } = JSON.parse((await read('review')).body) as { version: string };
  writeFileSync(join(root, '.milion-context.json'), '{"maxContextPercent":75}');
  assert.match((await read(`review?version=${version}`)).body, /"maxContextPercent":75/);
  data.state.blocks = [];
  store.save(data);
  writeFileSync(join(folder, 'meta.json'), 'broken');
  const saved = JSON.parse((await read('review')).body) as { folds: { blocks: string[] }[]; error: string };
  assert.match(saved.error, /session information/);
  assert.deepEqual(saved.folds.map(f => f.blocks), [[], []]);
  await read('review/blocks/b1/originals', 404);
});

test('checksum damage leaves metadata readable without exposing or repairing the state', async t => {
  const { root, read } = await setup(t);
  const path = join(root, 'sessions', projectName(root), 'review', 'state.json');
  const damaged = readFileSync(path, 'utf8').replace('Combined', 'Tampered');
  writeFileSync(path, damaged);
  const { body } = await read('review');
  const detail = JSON.parse(body) as { label: string; error: string };
  assert.equal(detail.label, 'Review changes');
  assert.match(detail.error, /^[^\r\n]+\.$/);
  assert.doesNotMatch(body, /Tampered|Original first|state\.json/);
  assert.equal(readFileSync(path, 'utf8'), damaged);
});

test('detail queues one worker, skips abandoned reads and shares live ones after a crash', { timeout: 10000 }, async t => {
  const { root, url, read, server, resolve, headers } = await setup(t);
  const { Worker } = threads;
  const first = Promise.withResolvers<threads.Worker>();
  let started = 0, running = 0, peak = 0;
  // Hold the first worker until all HTTP requests are queued, then crash it on command.
  threads.Worker = class extends Worker {
    constructor(path: string | URL, options?: WorkerOptions) {
      if (++started === 1) {
        super(`require('node:worker_threads').parentPort.once('message', () => { throw Error('crash'); })`, { eval: true });
        first.resolve(this);
      } else super(path, options);
      peak = Math.max(peak, ++running);
      this.once('exit', () => running--);
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    threads.Worker = Worker;
    syncBuiltinESMExports();
  });
  const failed = read('review', 500);
  const worker = await first.promise;
  t.after(() => worker.terminate());
  // Queueing follows config resolution in the same turn. Observe the server end of each disconnect.
  let queued = Promise.withResolvers<void>();
  const lookup = resolve.forPage;
  resolve.forPage = async (...args) => {
    const settings = await lookup(...args);
    setImmediate(queued.resolve);
    return settings;
  };
  const abandoned = [];
  for (const id of ['b1', 'b2']) {
    queued = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    server.once('request', (_, res) => res.once('close', closed.resolve));
    const req = get(new URL(`/_mc/api/sessions/review/blocks/${id}/originals`, url), { headers });
    req.on('error', () => {});
    await queued.promise;
    abandoned.push({ req, closed });
  }
  const shared = [];
  for (let i = 0; i < 2; i++) {
    queued = Promise.withResolvers<void>();
    shared.push(read('review/blocks/b2/originals'));
    await queued.promise;
  }
  for (const { req, closed } of abandoned) {
    req.destroy();
    await closed.promise;
  }
  queued = Promise.withResolvers<void>();
  const agent = read('review/worker');
  await queued.promise;
  const folder = join(root, 'sessions', projectName(root), 'review');
  copyFileSync(join(folder, 'state.json'), join(folder, 'agents', 'worker', 'state.json'));
  worker.postMessage('release');
  const [, originals, updated] = await Promise.all([failed, Promise.all(shared), agent]);
  for (const original of originals) assert.equal(original.body, 'Original second');
  assert.match(updated.body, /Combined/);
  assert.equal(peak, 1);
  assert.equal(started, 3); // crash, shared b2, updated agent; neither b1 nor the stale agent
});

test('readers see a save during opening instead of a damage report', async t => {
  const { read, store, data } = await setup(t);
  const pending = Promise.all([read('review'), read('review')]);
  await wait(20);
  data.state.blocks[2]!.summary = 'Saved during opening';
  store.save(data);
  for (const { body } of await pending) assert.match(body, /Saved during opening/);
});

test('opening a 50 MB session does not stall a streaming reply', { timeout: 15_000 }, async t => {
  const { url, read, store, data } = await setup(t, createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    const timer = setInterval(() => res.write('data: tick\n\n'), 10);
    res.on('close', () => clearInterval(timer));
  }));
  // UTF-8 decoding and parsing alone should exceed the gap budget on the proxy thread.
  data.archive.blocks.b1!.full.text = 'é'.repeat(25_000_000);
  store.save(data);
  const [stream] = await once(get(new URL('/stream', url)), 'response') as [IncomingMessage];
  let last = performance.now(), gap = 0, chunks = 0;
  stream.on('data', () => {
    const now = performance.now();
    if (chunks) gap = Math.max(gap, now - last);
    last = now;
    chunks++;
  });
  await once(stream, 'data');
  const { body } = await read('review');
  // Include the first chunk after the read, even if the entire read blocked the event loop.
  await once(stream, 'data');
  stream.destroy();
  assert.match(body, /Combined/);
  assert.ok(body.length < 10_000 && chunks > 2);
  assert.ok(gap < 120, `Largest gap between chunks: ${gap.toFixed(1)} ms`);
});
