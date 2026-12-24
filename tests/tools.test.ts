import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createEngine, type Body, type Turn } from '../src/engine/host.ts';
import { writer } from '../src/store.ts';
import { tempRoot } from './temp.ts';
import { image } from './replay-cases.ts';

function history(size = 6000): Body {
  return { messages: [
    { role: 'user', content: 'start' }, { role: 'assistant', content: `needle ${'x'.repeat(size)}` },
    { role: 'user', content: 'keep the record' },
    ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'user' as const : 'assistant' as const, content: 'recent '.repeat(2500) })),
  ] };
}
const call = (turn: Turn, name: string, args: object = {}) => turn.run([{ id: 'c', name, json: JSON.stringify(args) }])[0]!;
function fold(turn: Turn) {
  const result = call(turn, 'compress', { content: 'm00002–m00003 Record\nThe assistant finished the inventory. The user asked to save the record.' });
  assert.ok(result.ok, result.text);
}

test('inline restore is a repeatable copy; original-only search, full and scoped status use the same block', () => {
  const engine = createEngine();
  fold(engine.begin('s', history()));
  const turn = engine.begin('s', history());
  const get = () => call(turn, 'decompress', { blockId: ' b1 ' }).text;
  const first = get();
  assert.match(first, /needle x+/);
  assert.match(first, /Re-fold: call compress\("m00002–m00003"/);
  assert.equal(get(), first);
  assert.match(call(turn, 'decompress', { blockId: 'b1', full: 'true' }).text, /2 item\(s\), full/);
  assert.equal(turn.blocks(), 1);
  assert.doesNotMatch(JSON.stringify(engine.begin('s', history()).body.messages), /needle/);
  assert.match(call(turn, 'search_context', { query: 'NeEdLe' }).text, /b1 \(original text, not in any summary\)/);
  assert.match(call(turn, 'search_context', { query: 'INVENTORY' }).text, /【inventory】/);
  assert.match(call(turn, 'search_context', { query: 'recent' }).text, /No blocks matched/);
  const status = call(turn, 'acp_status', { scope: 'compressed' });
  assert.match(status.text, /b1/);
  assert.doesNotMatch(status.text, /Nudge:/);
  assert.deepEqual(turn.feedback([status, status]).lines, [`\n📊 [ACP] acp_status result:\n[acp-status]\n${status.text.trim()}\n[/acp-status]\n`]);
  assert.equal(turn.feedback([status]).lines.length, 0);
});

test('status identifies our host and historical search advertises no bili command', () => {
  const engine = createEngine();
  fold(engine.begin('old', history()));
  const turn = engine.begin('current', history());
  const report = call(turn, 'acp_status').text;
  assert.match(report, /^ACTIVE SURFACE: pack=default \| host=milion-context\n/);
  assert.doesNotMatch(report, /STORAGE —|PCK SELF-STAMPING|billion-context/);
  const search = call(turn, 'search_context', { conversation_id: 'old', query: 'inventory' });
  assert.match(search.text, /Read-only search of historical session old/);
  assert.doesNotMatch(search.text, /bili export/);
});

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';

test('toFile supplies only a bounded basename; each export is new and never overwrites the target', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exportsDir = join(dir, 'exports');
  const turn = createEngine(writer(exportsDir)).begin('s', history());
  fold(turn);
  const save = (toFile: string) => call(turn, 'decompress', { blockId: 'b1', toFile });
  const file = join(dir, 'record.txt');
  writeFileSync(file, 'untouched');
  const paths = new Set<string>();
  for (const [target, name] of [
    [file, 'record.txt'], [file, 'record.txt'], [pathToFileURL(file).href, 'record.txt'],
    ['relative/folder/name.txt', 'name.txt'], ['../../outside', 'outside'], ['..', 'export'],
    [String.raw`\\server\share\a-b_c.txt`, 'a-b_c.txt'], ['C:relative.txt', 'relative.txt'],
    ['mixed\\a/b:stream', 'bstream'], ['local://folder/a b?.txt', 'ab.txt'],
    ['z'.repeat(300), 'z'.repeat(80)],
  ] as const) {
    const saved = save(target);
    assert.equal(readFileSync(file, 'utf8'), 'untouched');
    assert.ok(saved.ok, saved.text);
    const path = /written to: (.+)\n/.exec(saved.text)?.[1];
    assert.ok(path);
    assert.equal(dirname(path), exportsDir);
    t.after(() => rmSync(path, { force: true }));
    assert.match(basename(path), new RegExp(`^b1-${uuid}-[A-Za-z0-9._-]+$`));
    assert.equal(basename(path).slice(40), name);
    assert.ok(!paths.has(path));
    paths.add(path);
    assert.doesNotMatch(saved.text, /needle|Re-fold/);
    const body = readFileSync(path, 'utf8');
    assert.match(body, /needle/);
    assert.doesNotMatch(body, /Block b1 content|Re-fold/);
  }
});

test('automatic exports use readable text and image extensions in our directory', t => {
  const exportsDir = tempRoot(t);
  const write = writer(exportsDir);
  for (const [media, ext] of [
    [undefined, 'txt'], ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/jpg', 'jpg'],
    ['image/gif', 'gif'], ['image/webp', 'webp'], ['image/svg', 'svg'], ['image/unknown', 'img'],
  ] as const) {
    const [id, body] = media ? ['m00001', image] as const : ['b2', 'text'] as const;
    const result = write(id, body, undefined, media);
    assert.ok('path' in result);
    const { path } = result;
    t.after(() => rmSync(path, { force: true }));
    assert.equal(dirname(path), exportsDir);
    assert.match(basename(path), new RegExp(`^${id}-${uuid}\\.${ext}$`));
    assert.deepEqual(readFileSync(path), Buffer.from(body, media ? 'base64' : 'utf8'));
  }
});

test('the 51st automatic export does not reap the first', t => {
  const write = writer(tempRoot(t));
  const paths: string[] = [];
  t.after(() => { for (const path of paths) rmSync(path, { force: true }); });
  for (let i = 0; i < 51; i++) {
    const out = write('b1', `item ${i}`);
    assert.ok('path' in out);
    paths.push(out.path);
  }
  assert.equal(readFileSync(paths[0]!, 'utf8'), 'item 0');
});

test('automatic spill and image restore delegate writes, never mutate the active fold', () => {
  const writes: unknown[][] = [];
  const engine = createEngine((...args) => { writes.push(args); return { path: 'saved' }; });
  const turn = engine.begin('s', history(11000));
  fold(turn);
  assert.match(call(turn, 'decompress', { blockId: 'b1' }).text, /written to: saved/);
  assert.equal(writes[0]![2], undefined);
  assert.equal(turn.blocks(), 1);
  assert.match(call(turn, 'decompress', { imageRef: 'list' }).text, /No restorable images/);
  const pictures = engine.begin('img', { messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } },
  ] }] });
  assert.match(call(pictures, 'decompress', { imageRef: 'LIST' }).text, /m00001 \[png 3200x4/);
  assert.match(call(pictures, 'decompress', { imageRef: 'm00001', toFile: 'ignored' }).text, /Restored 1 image/);
  assert.deepEqual(writes[1], ['m00001', image, undefined, 'image/png']);
  assert.match(call(pictures, 'decompress', { imageRef: 123 }).text, /imageRef must be a string/);
  assert.match(call(pictures, 'decompress', { imageRef: 'm00002' }).text, /no restorable image/);
  assert.equal(call(pictures, 'decompress', { blockId: 'b1' }).text, '[Block b1 not found]');
});

test('session markers survive regrouping, missing whitespace and trimmed edge newlines; user quotes stay', () => {
  const engine = createEngine();
  const turn = engine.begin('s', { messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '  ' }, { role: 'user', content: 'go' }] });
  const lines = turn.feedback([call(turn, 'search_context', { query: 'x' }), call(turn, 'acp_status')]).lines;
  const first = lines[0]!, second = lines[1]!;
  const other = '\n📦 [ACP] never emitted\n';
  const texts = [first, `prefix${second}suffix`, first + second, first.slice(1), second.slice(0, -1), first.trim(), other];
  const next = engine.begin('s', { messages: [
    { role: 'user', content: 'hi' }, { role: 'assistant', content: texts.map(text => ({ type: 'text', text })) },
    { role: 'user', content: first }, { role: 'assistant', content: `quoted: ${first}` }, { role: 'user', content: 'go' },
  ] });
  const blocks = next.body.messages[1]!.content;
  assert.ok(Array.isArray(blocks));
  assert.deepEqual(blocks.map(b => b.type === 'text' && b.text.replace(/^<acp [^\n]+\n/, '')), [' ', 'prefixsuffix', ' ', ' ', ' ', ' ', other]);
  assert.ok(JSON.stringify(next.body.messages[2]).includes('[ACP]'));
  assert.doesNotMatch(JSON.stringify(next.body.messages[3]), /\[ACP\]/);
  const foreign = engine.begin('other', { messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: first }] });
  assert.match(JSON.stringify(foreign.body.messages), /\[ACP\]/);
});

test('hiding a consumed compress pair cannot leave a continuation ending in assistant prose', () => {
  const turn = createEngine().begin('s', history());
  const input = { content: 'm00002–m00003 Record\nThe assistant finished the inventory and saved the original details.' };
  const result = call(turn, 'compress', input);
  assert.ok(result.ok, result.text);
  // A larger fold consumes the first block before its continuation is built.
  const larger = turn.run([{ name: 'compress', id: 'larger', json: JSON.stringify({ content: 'm00002–m00005 Work\nInventory and subsequent work were checked and saved in the record.' }) }])[0]!;
  assert.ok(larger.ok, larger.text);
  const next = turn.next([{ type: 'text', text: 'before' }, { type: 'tool_use', id: 'c', name: 'compress', input }], [result]);
  assert.doesNotMatch(JSON.stringify(next.messages), /tool_use|tool_result/);
  assert.equal(next.messages.findLast(m => m.role !== 'system')?.role, 'user');
});

test('failed-only signatures ignore key order, break only if every call repeats, and keep tool frames', () => {
  const turn = createEngine().begin('s', { messages: [{ role: 'user', content: 'hi' }] });
  const one = call(turn, 'decompress', { full: true, imageRef: 1 });
  const two = call(turn, 'decompress', { imageRef: 2 });
  const first = turn.feedback([one]);
  assert.equal(first.stuck, false);
  const blocks = [{ type: 'text', text: 'before' }, { type: 'tool_use', id: 'c', name: 'decompress', input: { full: true, imageRef: 1 } }];
  const next = turn.next(blocks, [one]);
  assert.deepEqual(next.messages.at(-2)?.content, blocks);
  assert.deepEqual(next.messages.at(-1)?.content, [{ type: 'tool_result', tool_use_id: 'c', content: one.text }]);
  assert.equal(turn.feedback([one, two]).stuck, false);
  const reordered = call(turn, 'decompress', { imageRef: 1, full: true });
  assert.deepEqual(turn.feedback([reordered, two]), { lines: [], stuck: true });
});
