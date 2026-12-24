import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, type Body } from '../src/engine/host.ts';
import { createMarks, finish } from '../src/engine/marks.ts';

const ephemeral = { type: 'ephemeral' };
const marked = { type: 'text' as const, text: 'system', cache_control: ephemeral };
const original = { messages: [], system: 'prompt' };
const live = (...ids: string[]) => ids.map(id => ({ id, role: 'user' as const, contentType: 'text' as const }));
const controls = (...ids: string[]) => new Map(ids.map(id => [id, ephemeral]));

test('the first message gets a mark; three stable pins stay until folded, independent of later rounds', () => {
  const mark = createMarks();
  const first = mark(original, live('a'), controls(), 'injected');
  assert.deepEqual(first.system, [{ ...marked, text: 'injected' }]);
  assert.deepEqual(mark(original, live('a', 'b'), controls()).cacheControls, controls('a', 'b'));
  mark(original, live('a', 'b', 'c'), controls());
  assert.deepEqual(mark(original, live('a', 'b', 'c', 'd'), controls()).cacheControls, controls('a', 'b', 'c'));
  assert.deepEqual(mark(original, live('a', 'c', 'd'), controls()).cacheControls, controls('a', 'c', 'd'));
  assert.deepEqual(mark(original, [], controls()).cacheControls, controls());
  assert.deepEqual(first.cacheControls, controls('a'));
});

test('automatic pins retire newest first as system marks consume the four available slots', () => {
  const mark = createMarks();
  const pins = (n: number, ...ids: string[]) => mark(original, live(...ids), controls(), Array(n).fill(marked)).cacheControls;
  pins(1, 'a');
  pins(1, 'a', 'b');
  pins(1, 'a', 'b', 'c');
  assert.deepEqual(pins(2, 'a', 'b', 'c', 'd'), controls('a', 'b'));
  assert.deepEqual(pins(1, 'a', 'b', 'c', 'd'), controls('a', 'b', 'd'));
  assert.deepEqual(pins(4, 'a', 'b', 'c', 'd'), controls());
});

test('system marks alone do not suppress automatic message marks; tool marks do', () => {
  const mark = createMarks();
  const system = [marked, { type: 'text' as const, text: 'added' }];
  assert.deepEqual(mark({ ...original, system }, live('a'), controls()), { system, cacheControls: controls('a') });
  assert.deepEqual(mark({ ...original, tools: [marked] }, live('a'), controls()), {
    system: 'prompt', cacheControls: controls(),
  });
  const injected = [{ type: 'text' as const, text: 'system' }];
  assert.deepEqual(mark(original, [], controls(), injected).system, [marked]);
  assert.equal('cache_control' in injected[0]!, false);
});

test('moving client marks displace newest pins first, counting every system and tool mark', () => {
  const mark = createMarks();
  const messages = live('a', 'b', 'c', 'd', 'e');
  mark(original, messages, controls('a', 'b'));
  mark(original, messages, controls('c', 'd'));
  const result = mark({ ...original, system: [marked], tools: [marked] }, messages, controls('e'));
  assert.deepEqual(result, { system: [marked], cacheControls: controls('e', 'a') });
  assert.deepEqual(mark(original, messages, controls('d')).cacheControls, controls('d', 'a', 'e'));
  const full = { ...original, system: [marked, marked], tools: [marked, marked] };
  assert.deepEqual(mark(full, messages, controls('b', 'c')).cacheControls, controls('b', 'c'));
});

test('current values override but do not replace first-seen controls; folded pins retire', () => {
  const mark = createMarks();
  const hour = new Map([['a', { ...ephemeral, ttl: '1h' }]]);
  mark(original, live('a'), hour);
  assert.deepEqual(mark(original, live('a'), controls('a')).cacheControls, controls('a'));
  const tools = { ...original, tools: [marked] };
  assert.deepEqual(mark(tools, live('a'), controls()).cacheControls, hour);
  mark(tools, live('b'), controls());
  assert.deepEqual(mark(tools, live('a', 'b'), controls()).cacheControls, controls());
});

test('a re-added pin prefers the previous mark, falls back to the next, and retains its original value', () => {
  const engine = createEngine();
  const hour = { ...ephemeral, ttl: '1h' };
  const pin = { ...ephemeral, label: 'original' };
  const message = (cache_control?: object) => ({ role: 'user' as const, content: [{ type: 'text' as const, text: 'pin', cache_control }] });
  const tail = (cache_control: object) => ({ role: 'system' as const, content: [{ ...marked, cache_control }] });
  function emitted(body: Body) {
    return engine.begin('s', body).body.messages.flatMap(m => typeof m.content === 'string' ? [] :
      m.content.flatMap(b => 'cache_control' in b && b.cache_control ? [b.cache_control] : []));
  }
  emitted({ messages: [message(pin)] });
  const long = { ...pin, ttl: '1h' };
  assert.deepEqual(emitted({ messages: [message(), tail(hour)] }), [long, hour]);
  assert.deepEqual(emitted({ tools: [{ ...marked, cache_control: hour }], messages: [message(), tail(ephemeral)] }), [long, ephemeral]);
  const short = { ...ephemeral, ttl: '5m' };
  const raw = { role: 'user' as const, content: [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'AA==' }, cache_control: short }] };
  assert.deepEqual(emitted({ system: [{ ...marked, cache_control: hour }], messages: [raw, message()] }), [short, { ...pin, ttl: '5m' }]);
  assert.deepEqual(emitted({ messages: [message(), tail(ephemeral)] }), [pin, ephemeral]);
  assert.deepEqual(pin, { type: 'ephemeral', label: 'original' });
});

test('automatic message marks follow a client system TTL', () => {
  const hour = { ...ephemeral, ttl: '1h' };
  const { body } = createEngine().begin('auto', { system: [{ ...marked, cache_control: hour }], messages: [user] });
  const content = body.messages[0]!.content;
  assert.ok(Array.isArray(content));
  assert.ok(content[0]?.type === 'text');
  assert.deepEqual(content[0].cache_control, hour);
});

const user = { role: 'user' as const, content: 'question' };
const assistant = { role: 'assistant' as const, content: 'answer' };
const directive = { role: 'system' as const, content: [], output_config: { effort: 'high' } };

test('only a newly exposed assistant tail gets a continuation, before trailing system directives', () => {
  const body = { messages: [assistant, directive], safeguards: { enabled: true } };
  assert.deepEqual(finish(body, body.messages), body);
  assert.deepEqual(finish(body, [assistant, user, directive]), { ...body, messages: [
    assistant, { role: 'user', content: '[bili] Earlier context was compressed above. Continue the task.' }, directive,
  ] });
  const nudged = { messages: [assistant, user, directive] };
  assert.deepEqual(finish(nudged), nudged);
});

test('only adjacent empty directives collapse, last wins, then illegal system positions heal', () => {
  const early = { ...directive, content: '', output_config: { effort: 'low' } };
  const text = { ...directive, content: 'keep' };
  const messages = [user, early, early, directive, text, early, assistant, text, user];
  assert.deepEqual(finish({ messages }).messages, [
    user, directive, text, early, assistant, { role: 'user', content: 'keep' }, user,
  ]);
});
