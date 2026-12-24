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

  return (original: Body, processed: readonly BiliMessage[], client: Map<string, unknown>, system = original.system) => {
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
      if (cacheControls.size < cap) cacheControls.set(id, control);
      else pinned.delete(id);
    }
    return { system, cacheControls };
  };
}

function endsInAssistant(messages: readonly Message[]) {
  return messages.findLast(message => message.role !== 'system')?.role === 'assistant';
}

function isDirective(message: Message | undefined) {
  return message?.role === 'system' && !message.content?.length
    && typeof message.output_config === 'object' && message.output_config !== null;
}

/** Later rounds without system notes only need this step. */
export function dedupeAdjacentOutputConfig(messages: Message[]) {
  return messages.filter((message, i) => !isDirective(message) || !isDirective(messages[i + 1]));
}

/** Pass the client history to distinguish an intentional assistant prefill from a folded-away user tail. */
export function finish(body: Body, clientMessages: readonly Message[] = []): Body {
  let messages = body.messages;
  if (endsInAssistant(messages) && !endsInAssistant(clientMessages)) {
    messages = insertBeforeTrailingSystemRun(messages, [
      { role: 'user', content: '[bili] Earlier context was compressed above. Continue the task.' },
    ]);
  }
  return { ...body, messages: healAnthropicSystemPositions(dedupeAdjacentOutputConfig(messages)) };
}
