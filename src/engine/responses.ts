import { defaultCountTokens, renderVisibleRefs, summaryMessageId, type CompressionState } from '#acp-kernel';
import {
  coreToResponses, responsesToCore, type BiliMessage, type ResponseContentPart as Part, type ResponseInputItem as Item,
  type ResponsesRequestBody as Body,
} from '#acp-kernel/wire';
import { responseWire } from './budget.ts';
import { historyResponses } from './adoption.ts';
import type { Format, SentParts } from './host.ts';
import { isOwnTool, ownTools, prompt } from './inject.ts';
import { resizeNotes } from './images.ts';
import { stripResponses } from './markers.ts';

function additionalTools(item: Item): unknown[] {
  return item.type === 'additional_tools' && Array.isArray(item.tools) ? item.tools : [];
}

function inject(body: Body, input: Item[], leading: number, storage: boolean, images: boolean) {
  const nameOf = (tool: unknown) => (tool as { name?: unknown } | null)?.name;
  const keep = (tools: unknown[]) => tools.filter(tool => !isOwnTool(nameOf(tool), storage, images));
  const head = input.slice(0, leading);
  const additional = head.find(item => item.type === 'additional_tools');
  const tools = keep(body.tools ?? []);
  const definitions = additional ? additionalTools(additional) : [];
  const own = ownTools([...tools, ...definitions].map(nameOf), storage, images).map(({ name, description, schema }) =>
    ({ type: 'function', name, description, parameters: schema, strict: false }));
  const developer = head.find(item => item.role === 'developer' && (typeof item.content === 'string' || Array.isArray(item.content)) && item.content.length);
  const source = input.map(item => {
    if (item.type === 'additional_tools') {
      const kept = keep(additionalTools(item));
      return { ...item, tools: item === additional ? [...kept, ...own] : kept };
    }
    if (item !== developer) return item;
    const content = typeof item.content === 'string' ? `${item.content}\n\n---\n\n${prompt}`
      : [...item.content as Part[], { type: 'input_text', text: prompt }];
    return { ...item, content };
  });
  const common = { ...body, ...(!additional ? { tools: [...tools, ...own] } : body.tools ? { tools } : {}) };
  return { source, common, developer };
}

type Group = { originals: BiliMessage[]; item: Item; index: number; slots?: Map<number, number> };
const parts = (value: unknown): Part[] => Array.isArray(value) ? value as Part[] : [];

// Ask the kernel for the exact prefix, including the frozen count and timestamp.
function tag(m: BiliMessage, original: BiliMessage, state: CompressionState) {
  if (original.text === m.text) return '';
  const ref = state.messageRefs.byRaw[m.id]!;
  const count = () => state.tokenSnapshot[ref] ?? defaultCountTokens(original.text ?? '');
  const prefix = renderVisibleRefs([{ ...m, text: '' }], state, count, 'text-only', true)[0]!.text!;
  return prefix + (original.text ?? '') === m.text ? prefix : undefined;
}

function media(m: BiliMessage) {
  const raw = m.rawResponsesItem as Item | undefined;
  if (m.rawResponseImagePart && parts(raw?.content).includes(m.rawResponseImagePart)) return [m.rawResponseImagePart];
  return parts(raw?.output ?? raw?.content).filter(p => p.type === 'input_image' || resizeNotes.has(p));
}

function partText(p: Part) {
  return (p.type === 'input_text' || p.type === 'output_text') && typeof p.text === 'string' ? p.text : '';
}

// Match only split cores. A skipped part cannot consume its neighbour's slot.
function splitSlots(item: Item, originals: BiliMessage[]) {
  const first = originals[0]!;
  if (first.role !== 'user' || (first.rawResponsesItem && !first.imagePart)) return;
  const slots = new Map<number, number>();
  for (const [i, p] of parts(item.content).entries()) {
    const m = originals[slots.size];
    if (p.type === 'input_image' && typeof p.image_url === 'string') {
      if (m?.rawResponseImagePart?.image_url !== p.image_url) return;
      // Projection keys copies by occurrence; the converter cloned this part.
      m.rawResponseImagePart = p as typeof m.rawResponseImagePart;
    } else if (partText(p)) {
      if (m?.imagePart || m?.text !== p.text) return;
    } else continue;
    slots.set(i, slots.size);
  }
  if (slots.size === originals.length) return slots;
}

function originalForm({ item, slots }: Group, run: BiliMessage[], tags: string[]) {
  const m = run[0]!;
  const raw = m.rawResponsesItem as Item | undefined;
  if (slots) {
    const content = parts(item.content).flatMap((p, i) => {
      const slot = slots.get(i);
      if (slot === undefined) return [p];
      const core = run[slot]!;
      return core.imagePart ? media(core) : [{ ...p, text: core.text }];
    });
    return { ...item, content };
  }
  if (m.role === 'user' && (!raw || m.imagePart)) return item;
  if (m.contentType === 'tool-result' || parts(raw?.content).some(p => p.type === 'input_image')) return raw ?? item;
  const prefix = tags.at(-1)!;
  if (!prefix) return item;
  // messageContent joins every part, including empty strings for non-text parts.
  const content: Part[] = typeof item.content === 'string' ? [{ type: 'output_text', text: item.content }] : parts(item.content);
  const texts = content.map(partText);
  // Only a split thought can put the answer inside a part. Its core has already
  // matched the original exactly, so subtract the answer from the joined text.
  let offset = run.length > 1 ? texts.join('\n').length - (run.at(-1)!.text!.length - prefix.length) : 0;
  for (const [i, text] of texts.entries()) {
    if (text && offset < text.length) {
      const at = Math.max(0, offset), tagged = text.slice(0, at) + prefix + text.slice(at);
      return { ...item, content: typeof item.content === 'string' ? tagged : content.with(i, { ...content[i]!, text: tagged }) };
    }
    offset -= text.length + 1;
  }
  return item;
}

// Attach skipped parts to a surviving neighbour exactly once, even when a
// summary splits the survivors into separate runs. With none, follow the summary.
function skippedParts(groups: Group[], view: BiliMessage[]) {
  const before = new Map<string, Part[]>(), after = new Map<string, Part[]>(), alone = new Map<number, Item>();
  if (groups.length) {
    const visible = new Set(view.map(m => m.id));
    for (const { item, slots, originals, index } of groups) {
      let previous: string | undefined, pending: Part[] = [];
      for (const [i, part] of parts(item.content).entries()) {
        const slot = slots!.get(i);
        if (slot === undefined) {
          if (part.type === 'input_image') pending.push(part);
          continue;
        }
        const { id } = originals[slot]!;
        if (!visible.has(id)) {
          // A gap immediately before a fold stays on the near side of its summary.
          if (previous && pending.length && previous === originals[slot - 1]?.id) {
            after.set(previous, pending);
            pending = [];
          }
          continue;
        }
        if (pending.length) before.set(id, pending);
        previous = id;
        pending = [];
      }
      if (!pending.length) continue;
      if (previous) after.set(previous, [...after.get(previous) ?? [], ...pending]);
      else alone.set(index, { type: 'message', role: 'user', content: pending });
    }
  }
  return { before, after, alone };
}

function message(group: Group, run: BiliMessage[], state: CompressionState, skipped: ReturnType<typeof skippedParts>): Item {
  const { originals, item } = group;
  if (run.length === originals.length && run.every((m, i) => m.id === originals[i]!.id)) {
    const tags = run.map((m, i) => tag(m, originals[i]!, state));
    if (tags.every(t => t !== undefined)) return originalForm(group, run, tags);
  }
  const m = run[0]!, text = m.text ?? '', type = item.type;
  if (m.contentType === 'tool-result') {
    const images = media(m);
    return { type, call_id: m.toolCallId, output: images.length ? [{ type: 'input_text', text }, ...images] : text };
  }
  if (m.contentType === 'tool-call') return { type, call_id: m.toolCallId, name: m.toolName, [type === 'custom_tool_call' ? 'input' : 'arguments']: text };
  if (m.role === 'user') return { type: 'message', role: 'user', content: run.flatMap(p => [
    ...(skipped.before.get(p.id) ?? []), ...(p.imagePart ? [] : [{ type: 'input_text', text: p.text }]),
    ...media(p), ...(skipped.after.get(p.id) ?? []),
  ]) };
  const content = run.map(p => p.contentType === 'reasoning' ? `<think>\n${p.text}\n</think>` : p.text).join('\n');
  return { type: 'message', role: m.originalRole ?? m.role, content };
}

function paired(input: Item[]) {
  const partners = new Map([
    ['function_call', 'function_call_output'], ['function_call_output', 'function_call'],
    ['custom_tool_call', 'custom_tool_call_output'], ['custom_tool_call_output', 'custom_tool_call'],
  ]);
  const present = new Set(input.flatMap(item => typeof item.call_id === 'string' ? [`${item.type}:${item.call_id}`] : []));
  return input.filter(item => {
    const partner = partners.get(item.type);
    return !partner || typeof item.call_id !== 'string' || present.has(`${partner}:${item.call_id}`);
  });
}

export const responses: Format<Body> = {
  history: body => historyResponses(responsesToCore(body).msgs),
  sent: (budget, body, loop) => budget.sent(body, loop),
  decode(original, emitted) {
    const input = stripResponses(typeof original.input === 'string' ? [{ type: 'message', role: 'user', content: original.input }] : original.input, emitted);
    const inbound = { ...original, input };
    const { msgs, systemParts, droppedReasoning } = responseWire(inbound);
    const leading = msgs[0]?.wireIndex ?? input.length;
    const byId = new Map<string, Group>(), untracked = new Map<number, Item>();
    const splitWithGaps: Group[] = [];
    let length = 0;
    function register(items: Item[], cores: BiliMessage[], dropped: number) {
      const groups = Map.groupBy(cores, m => m.wireIndex!);
      for (const [i, item] of items.entries()) {
        const originals = groups.get(i), index = length++;
        if (!originals) {
          if (!(dropped && item.type === 'reasoning')) untracked.set(index, item);
          continue;
        }
        const group = { originals, item, index, slots: splitSlots(item, originals) };
        if (group.slots && group.slots.size < parts(item.content).length) splitWithGaps.push(group);
        for (const m of originals) byId.set(m.id, group);
      }
    }
    register(input, msgs, droppedReasoning);
    // Only the first opening core is pinned. Keep the wire grouping in byId.
    const opening = msgs.find(m => m.role === 'user');
    if (opening) for (const m of byId.get(opening.id)!.originals.slice(1)) delete m.wireIndex;
    const sentParts: SentParts = new WeakMap();
    let serial = 0;
    return {
      msgs, drop: new Set(), sentParts,
      count: budget => budget.count(inbound, msgs),
      round(blocks, results) {
        const round: Item[] = [...blocks];
        for (const { call, text, image } of results) {
          if (!blocks.some(b => b.type === 'function_call' && b.call_id === call.id)) throw new Error('Missing Codex tool call');
          const source = image?.source as { media_type: string; data: string } | undefined;
          const output = source ? [{ type: 'input_text', text }, { type: 'input_image', image_url: `data:${source.media_type};base64,${source.data}` }] : text;
          round.push({ type: 'function_call_output', call_id: call.id, output });
        }
        const wire = responseWire({ input: round });
        const added = wire.msgs.map(m => ({ ...m, id: `mc_loop_${serial++}` }));
        register(round, added, wire.droppedReasoning);
        return added;
      },
      first(current, messages, { largeResults, images }, project, nudge) {
        const { common, source, developer } = inject(original, input, leading, largeResults, images);
        function render(view: BiliMessage[]) {
          const { blocks, messageRefs } = current.state;
          const summaries = new Map(blocks.map(b => [summaryMessageId(b.blockId), b]));
          const projected = project ? project(view, messageRefs.byRaw) : view;
          const skipped = skippedParts(splitWithGaps, projected);
          const out: Item[] = [];
          let cursor = 0;
          function through(end: number) {
            while (cursor < end) {
              const item = untracked.get(cursor);
              if (item) out.push(source[cursor] ?? item);
              const alone = skipped.alone.get(cursor);
              if (alone) out.push(alone);
              cursor++;
            }
          }
          through(leading);
          for (let i = 0; i < projected.length;) {
            const m = projected[i++]!, group = byId.get(m.id);
            if (group) {
              through(group.index);
              const run = [m];
              while (i < projected.length && byId.get(projected[i]!.id) === group) run.push(projected[i++]!);
              const item = message(group, run, current.state, skipped);
              const ref = messageRefs.byRaw[m.id];
              if (largeResults && m.contentType === 'tool-result' && ref && current.contentStore?.byRef[ref]?.rawId === m.id) sentParts.set(item, { ref });
              out.push(item);
            } else {
              const summary = summaries.get(m.id);
              // Updates inside a covered range follow its summary, in original order.
              if (summary) through(summary.effectiveMessageIds.reduce((at, id) => Math.min(at, byId.get(id)?.index ?? at), source.length));
              for (const item of coreToResponses([m])) {
                if (summary) sentParts.set(item, { block: summary.blockId, summary: summary.summary });
                out.push(item);
              }
            }
          }
          through(length);
          if (!developer) out.splice(out[0]?.type === 'additional_tools' ? 1 : 0, 0, { type: 'message', role: 'developer', content: prompt });
          return paired(out);
        }
        const outbound = render(messages);
        const text = nudge('responses');
        if (text) outbound.push({ type: 'message', role: 'user', content: text });
        const body = { ...common, input: outbound };
        const overhead = () => defaultCountTokens([...systemParts, prompt].join('\n\n')) + defaultCountTokens(JSON.stringify([
          ...body.tools ?? [], ...source.flatMap(additionalTools),
        ]));
        return { body, nudged: !!text, overhead, next: view => ({ ...common, input: render(view) }) };
      },
    };
  },
};
