import { ACP_CACHE_TOOL, defaultCountTokens, summaryMessageId, type CoreMessage } from '#acp-kernel';
import { anthropicToCore, coreToAnthropic, extractSystem, type AnthropicRequestBody, type AnthropicWireMessage, type BiliMessage } from '#acp-kernel/wire';
import { history } from './adoption.ts';
import type { Block, Format, SentParts } from './host.ts';
import { appendNudge, isOwnTool, ownTools, prompt } from './inject.ts';
import { strip } from './markers.ts';
import { finish, placeTools } from './marks.ts';
import type { Session } from './session.ts';

/** The kernel's converter cannot read a tool result without content, which the API allows. */
function withResultContent(messages: AnthropicWireMessage[]) {
  return messages.map(message => !Array.isArray(message.content) ? message : { ...message, content: message.content.map(block =>
    block.type === 'tool_result' && block.content === undefined ? { ...block, content: '' } : block) });
}

// The wire codec rebuilds known blocks from their standard fields. Keep extensions keyed by
// core id, not output position: folds remove blocks and the codec joins adjacent messages.
const fields = new Map([
  ['text', ['text']], ['tool_use', ['id', 'name', 'input']], ['tool_result', ['tool_use_id', 'content', 'is_error']],
  ['thinking', ['thinking', 'signature']],
]);

function extensions() {
  const extras = new Map<string, { block: object; message: object }>();
  function remember(source: AnthropicWireMessage[], core: CoreMessage[]) {
    let i = 0;
    for (const { role, content, ...message } of source) {
      if (role === 'system') { i++; continue; } // already carried verbatim
      for (const original of typeof content === 'string' ? [{ type: 'text', text: content }] : content) {
        const { id } = core[i++]!;
        const known = fields.get(original.type);
        const block = known ? { ...original } as Record<string, unknown> : {};
        for (const key of ['type', 'cache_control', ...known ?? []]) delete block[key];
        if (Object.keys(block).length || Object.keys(message).length) extras.set(id, { block, message });
      }
    }
  }
  const sentParts: SentParts = new WeakMap();
  function render(messages: BiliMessage[], marks: Map<string, unknown>, { blocks, messageRefs }: Session['state'], store?: Session['contentStore']) {
    if (!extras.size && !blocks.length && !store) return coreToAnthropic(messages, marks);
    const ids = new Map(blocks.map(b => [summaryMessageId(b.blockId), b]));
    const stored = new Map<string, string>();
    const owners = new Map<object, object>();
    const enriched = messages.map(m => {
      const extra = extras.get(m.id);
      const block = ids.get(m.id);
      if (store && m.contentType === 'tool-result' && m.toolCallId && !m.rawAnthropicBlock) {
        const ref = messageRefs.byRaw[m.id];
        if (ref && store.byRef[ref]?.rawId === m.id) stored.set(m.toolCallId, ref);
      }
      if (!extra && !block) return m;
      if (m.rawAnthropicBlock && typeof m.rawAnthropicBlock === 'object') {
        if (extra) owners.set(m.rawAnthropicBlock, extra.message);
        return m;
      }
      const content = coreToAnthropic([m], marks)[0]?.content;
      if (!Array.isArray(content) || !content.length) return m;
      const rawAnthropicBlock = { ...extra?.block, ...content[0] };
      if (extra) owners.set(rawAnthropicBlock, extra.message);
      if (block) sentParts.set(rawAnthropicBlock, { block: block.blockId, summary: block.summary });
      return { ...m, contentType: 'text' as const, rawAnthropicBlock };
    });
    const result = coreToAnthropic(enriched, marks);
    for (const message of result) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        const ref = block.type === 'tool_result' && stored.get(block.tool_use_id);
        if (ref) sentParts.set(block, { ref });
        const owner = owners.get(block);
        if (owner) Object.defineProperties(message, Object.getOwnPropertyDescriptors(owner));
      }
    }
    return result;
  }
  return { remember, render, sentParts };
}

// billion-context reasoning-drop.ts: plan against the original call/result pairs, before folding removes them.
function reasoningToDrop(msgs: ReturnType<typeof anthropicToCore>['msgs']) {
  const drop = new Set<string>();
  if (msgs.some(m => m.thinkingSignature || (m.rawAnthropicBlock as Block | undefined)?.type === 'redacted_thinking')) return drop;
  const results = new Map<string, number>();
  for (const [i, m] of msgs.entries()) {
    if (m.contentType === 'tool-result' && m.toolCallId && !results.has(m.toolCallId)) results.set(m.toolCallId, i);
  }
  for (const [i, m] of msgs.entries()) {
    if (m.contentType !== 'tool-call' || (m.toolName !== 'compress' && m.toolName !== 'mcp__bili__compress')) continue;
    const result = results.get(m.toolCallId ?? '');
    if (result === undefined || result <= i || result === msgs.length - 1) continue;
    let end = i;
    while (msgs[end - 1]?.role === 'assistant' && msgs[end - 1]?.contentType === 'text') end--;
    let start = end;
    while (msgs[start - 1]?.contentType === 'reasoning') start--;
    const run = msgs.slice(start, end);
    if (run.reduce((sum, part) => sum + (part.text?.length ?? 0), 0) > 2048) {
      for (const part of run) drop.add(part.id);
    }
  }
  return drop;
}

function withPrompt(system: AnthropicRequestBody['system']): AnthropicRequestBody['system'] {
  if (Array.isArray(system) && system.length) return [...system, { type: 'text', text: prompt }];
  return typeof system === 'string' && system ? `${system}\n\n---\n\n${prompt}` : prompt;
}

function inject(body: AnthropicRequestBody, storage: boolean, images: boolean): AnthropicRequestBody {
  const nameOf = (tool: unknown) => (tool as { name?: unknown } | null)?.name;
  const kept = (body.tools ?? []).filter(tool => !isOwnTool(nameOf(tool), storage, images));
  const own = ownTools(kept.map(nameOf), storage, images).map(({ name, description, schema }) => ({ name, description, input_schema: schema }));
  return { ...body, system: withPrompt(body.system), tools: [...kept, ...own] };
}

function overhead(body: AnthropicRequestBody, images: boolean) {
  // Reference overhead includes acp_cache and the 735-character serialized
  // acp_read_original_image schema plus its comma (736 ASCII chars = 184 tokens).
  const tools = defaultCountTokens(JSON.stringify([...(body.tools ?? []), ACP_CACHE_TOOL])) + (images ? 0 : 184);
  return defaultCountTokens(extractSystem(body.system) ?? '') + tools;
}

export const anthropic: Format<AnthropicRequestBody> = {
  history: body => history(body.messages),
  sent: (budget, body, loop) => budget.sent(body, loop),
  decode(original, emitted) {
    const inbound = { ...original, messages: withResultContent(strip(original.messages, emitted)) };
    const { msgs, cacheControls } = anthropicToCore(inbound);
    const wire = extensions();
    wire.remember(inbound.messages, msgs);
    const drop = reasoningToDrop(msgs);
    let nextRecord = 0;
    return {
      msgs, drop, sentParts: wire.sentParts,
      count: budget => budget.count(inbound, msgs),
      round(blocks, results) {
        // Only a signed attempt rules out unsigned thinking on the next round (billion-context loop/core.ts).
        const signed = blocks.some(b => b.type === 'thinking' && b.signature);
        const content = signed ? blocks.filter(b => b.type !== 'thinking' || b.signature) : blocks;
        const prose = content.filter(b => b.type !== 'tool_use' && (b.type !== 'text' || b.text !== ''));
        // Even failures need a user-role tool result: an assistant receipt is a rejected prefill.
        const source: AnthropicWireMessage[] = [];
        if (prose.length) source.push({ role: 'assistant', content: prose } as AnthropicWireMessage);
        for (const { call, text, image } of results) {
          const tool = content.find(b => b.type === 'tool_use' && b.id === call.id);
          if (!tool) throw new Error(`Missing tool call ${call.id}`);
          source.push({ role: 'assistant', content: [tool] } as AnthropicWireMessage,
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: text }, ...(image ? [image] : [])] });
        }
        const round = anthropicToCore({ messages: source }).msgs.map(message => ({ ...message, id: `mc_loop_${nextRecord++}` }));
        wire.remember(source, round);
        return round;
      },
      first(current, messages, { largeResults, images }, project, nudge) {
        const common = inject(original, largeResults, images);
        const { cacheControls: controls, system } = current.mark(original, messages, cacheControls, common.system);
        const added = new Set<unknown>();
        for (const [id, mark] of controls) if (!cacheControls.has(id)) added.add(mark);
        const render = (view: BiliMessage[]) => wire.render(placeTools(project ? project(view, current.state.messageRefs.byRaw) : view),
          controls, current.state, largeResults ? current.contentStore : undefined);
        const rendered = render(messages);
        const outbound = appendNudge(rendered, nudge('anthropic'));
        const body = finish({ ...common, system, messages: outbound }, original.messages, added);
        return {
          body, nudged: outbound !== rendered, overhead: () => overhead(body, images),
          next: view => finish({ ...body, messages: render(view) }, original.messages, added),
        };
      },
    };
  },
};
