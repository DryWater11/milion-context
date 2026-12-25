import {
  coreToAnthropic, healAnthropicSystemPositions, insertBeforeTrailingSystemRun, type BiliMessage,
  type AnthropicRequestBody as Body, type AnthropicWireMessage as Message,
} from '#acp-kernel/wire';

// Ported from billion-context 0.1.219: loop/cache-control, server/prepare-anthropic and dedupe-adjacent-output-config.
function countMarks(entries: unknown) {
  if (!Array.isArray(entries)) return 0;
  return entries.filter((entry: unknown) => typeof entry === 'object' && entry !== null
    && 'cache_control' in entry && entry.cache_control !== undefined).length;
}

function stampSystem(system: Body['system']): Body['system'] {
  const cache_control = { type: 'ephemeral' };
  if (typeof system === 'string') return system ? [{ type: 'text', text: system, cache_control }] : system;
  if (!system?.length || system.some(block => block.cache_control)) return system;
  return system.map((block, i) => i === system.length - 1 ? { ...block, cache_control } : block);
}

/** Once per session. Choose marks after the first fold and reuse them for every round of this request. */
export function createMarks() {
  const pinned = new Map<string, unknown>();
  const ours = new Map<string, unknown>();

  function save() { return { pinned: [...pinned], ours: [...ours] }; }
  function restore(data: ReturnType<typeof save>) {
    for (const [id, mark] of data.pinned) pinned.set(id, mark);
    for (const [id, mark] of data.ours) ours.set(id, mark);
  }
  const mark = (original: Body, processed: readonly BiliMessage[], client: Map<string, unknown>, system = original.system) => {
    const tools = countMarks(original.tools);
    // Raw blocks bypass cacheControls. A system message contributes only its last
    // mark to the map, but the codec may keep all its blocks or collapse them to one.
    let raw = 0;
    for (const m of processed) {
      if (m.rawAnthropicMessage) {
        const marks = countMarks(coreToAnthropic([m], client)[0]?.content);
        raw += Math.max(0, marks - Number(client.has(m.id)));
      } else if (m.rawAnthropicBlock && !client.has(m.id)) {
        raw += countMarks([m.rawAnthropicBlock]);
      }
    }
    const managed = client.size > 0 || tools > 0 || raw > 0;
    const history = managed ? pinned : ours;
    const live = new Set(processed.map(message => message.id));
    for (const id of history.keys()) if (!live.has(id)) history.delete(id);

    if (!managed) {
      const stamped = stampSystem(system);
      const cap = Math.max(0, Math.min(3, 4 - countMarks(stamped)));
      for (const id of [...ours.keys()].slice(cap)) ours.delete(id);
      const tail = processed.at(-1)?.id;
      if (tail && ours.size < cap) ours.set(tail, { type: 'ephemeral' });
      return { system: stamped, cacheControls: new Map(ours) };
    }

    // Current marks win even over budget. Keep the oldest other pins to preserve the longest prefix.
    const cap = Math.max(0, 4 - tools - raw - countMarks(original.system));
    const cacheControls = new Map(client);
    for (const [id, control] of client) {
      if (id && live.has(id) && !pinned.has(id)) pinned.set(id, control);
    }
    for (const [id, control] of pinned) {
      if (client.has(id)) continue;
      if (cacheControls.size < cap) cacheControls.set(id, structuredClone(control));
      else pinned.delete(id);
    }
    return { system, cacheControls };
  };
  return Object.assign(mark, { save, restore });
}

function endsInAssistant(messages: readonly Message[]) {
  return messages.findLast(message => message.role !== 'system')?.role === 'assistant';
}

function isDirective(message: Message | undefined) {
  return message?.role === 'system' && !message.content?.length
    && typeof message.output_config === 'object' && message.output_config !== null;
}

function dedupeAdjacentOutputConfig(messages: Message[]) {
  return messages.filter((message, i) => !isDirective(message) || !isDirective(messages[i + 1]));
}

// Pins move or disappear on re-fold. Resolve TTL on the final wire order each
// round, including raw blocks that never entered the converter's control map.
function alignPins(body: Body, added: ReadonlySet<unknown>) {
  type Mark = { ttl?: unknown };
  type Marked = { cache_control: Mark };
  const marked: Marked[] = [];
  function collect(blocks: unknown) {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks as Marked[]) if (block?.cache_control) marked.push(block);
  }
  collect(body.tools);
  collect(body.system);
  for (const message of body.messages) collect(message.content);
  // A run of our pins before the first client mark inherits from the right.
  let neighbor = marked.find(block => !added.has(block.cache_control))?.cache_control ?? marked[1]?.cache_control;
  for (const block of marked) {
    const mark = block.cache_control;
    if (!added.has(mark)) { neighbor = mark; continue; }
    if (!neighbor || neighbor.ttl === mark.ttl) continue;
    const copy = { ...mark, ttl: neighbor.ttl };
    if (neighbor.ttl === undefined) delete copy.ttl;
    block.cache_control = copy;
  }
}

/**
 * The API takes a system message only after a user message and before a reply or the end. A fold can break that, and
 * the kernel then makes it a user message without its tool definitions. Move such a message to the next valid place.
 */
export function placeTools(messages: BiliMessage[]) {
  const isSystem = (m: BiliMessage | undefined) => m?.role === 'system' && !!m.rawAnthropicMessage;
  const declares = (m: BiliMessage) => {
    const content = (m.rawAnthropicMessage as Message | undefined)?.content;
    return isSystem(m) && Array.isArray(content)
      && content.some(({ type }: { type: string }) => type === 'tool_addition' || type === 'tool_removal');
  };
  const follows = (m: BiliMessage | undefined) => !m || m.role !== 'assistant'
    || !!(m.rawAnthropicBlock as { type?: string } | undefined)?.type?.endsWith('tool_result');
  if (!messages.some(declares)) return messages;
  const placed: BiliMessage[] = [];
  let waiting: BiliMessage[] = [];
  for (let i = 0; i < messages.length;) {
    // A run of system messages is judged by what stands before and after it.
    const run: BiliMessage[] = [];
    while (isSystem(messages[i])) run.push(messages[i++]!);
    const next = messages[i];
    if (follows(placed.at(-1)) && (!next || next.role === 'assistant')) {
      placed.push(...waiting, ...run);
      waiting = [];
    } else {
      waiting.push(...run.filter(declares));
      placed.push(...run.filter(m => !declares(m)));
    }
    if (next) { placed.push(next); i++; }
  }
  return [...placed, ...waiting];
}

/** Pass the client history to distinguish an intentional assistant prefill from a folded-away user tail. */
export function finish(body: Body, clientMessages: readonly Message[] = [], added?: ReadonlySet<unknown>): Body {
  let messages = body.messages;
  if (endsInAssistant(messages) && !endsInAssistant(clientMessages)) {
    messages = insertBeforeTrailingSystemRun(messages, [
      { role: 'user', content: '[bili] Earlier context was compressed above. Continue the task.' },
    ]);
  }
  const result = { ...body, messages: healAnthropicSystemPositions(dedupeAdjacentOutputConfig(messages)) };
  if (added?.size) alignPins(result, added);
  return result;
}
